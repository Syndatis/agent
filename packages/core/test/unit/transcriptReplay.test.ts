/**
 * Transcript replay.
 *
 * A hand-written, credible session transcript is replayed against a stub
 * provider: a persona subagent runs a workflow, whose Subagent state runs a
 * sub-workflow, whose Subagent state runs a sub-sub-workflow; back at the
 * top the persona spawns a nested persona subagent, then reports. Every
 * nesting shape the runtime offers — persona → workflow (spawned on the
 * persona's executor), workflow → workflow (Subagent state, shared
 * executor), persona → persona (subagents plugin, own executor) — appears
 * once, plus a self-looping state and a refused transition.
 *
 * At EVERY request the model makes, the harness records what it was
 * offered (the exact tool set, i.e. which transitions and abilities exist),
 * what it was asked (a fresh state prompt or a follow-up to tool results),
 * and where every live state machine stands. The whole observed transcript
 * is then compared with the expected one in a single assertion, so a
 * regression shows up as a diff at the exact request where the runtime
 * diverged.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { runPersonaSubagent } from '../../src/agents/persona-subagent.js';
import StateMachineAgent from '../../src/agents/StateMachineAgent.js';
import type { Tool } from '../../src/classes/LLMExecutor.js';
import type { SubagentEvent } from '../../src/lib/subagent-host.js';
import { createSubagentsPlugin } from '../../src/plugins/builtin/subagents/index.js';

// ---- registry stand-ins ----------------------------------------------------

const personas = new Map<string, Record<string, unknown>>();
const prompts = new Map<string, string>();
const workflows = new Map<string, unknown>();
const nativeTools = new Map<string, Tool[]>();

vi.mock('../../src/services/PersonaService.js', () => ({
  PersonaService: {
    getPersona: async (id: string) => personas.get(id) ?? null,
    listPersonas: async () => [...personas.values()],
    getPersonaSystemPrompt: async (id: string) => prompts.get(id) ?? null,
  },
}));

// Every executor is a REAL OpenAI-compatible executor pointed at the stub
// endpoint below, so the replay exercises the provider tool loop, the
// turn-ending, the auto-tool rounds — everything a live run goes through.
vi.mock('../../src/services/ConnectionService.js', async () => {
  const { default: OpenAILLMExecutor } = await import('../../src/classes/OpenAILLMExecutor.js');
  return {
    ConnectionService: {
      getDefaultExecutorConnectionId: () => 'stub',
      getConnection: async (id: string) => ({ id, name: id, provider: 'openai-compatible' }),
      canRun: async () => true,
      createExecutor: async () => new OpenAILLMExecutor('http://stub.local/v1', 'stub-key'),
    },
  };
});

vi.mock('../../src/classes/MCPClientWrapper.js', () => ({
  MCPClientWrapper: class {
    async initializeClients(): Promise<void> {}
    getToolsForServer(): Tool[] {
      return [];
    }
    async close(): Promise<void> {}
  },
}));

vi.mock('../../src/plugins/NativePluginLoader.js', () => ({
  getNativePluginLoader: async () => ({
    getToolsForPlugin: (name: string) => nativeTools.get(name) ?? [],
  }),
}));

vi.mock('../../src/services/WorkflowService.js', () => ({
  WorkflowService: {
    getWorkflow: async (id: string) => workflows.get(id) ?? null,
  },
}));

// ---- the stub provider -----------------------------------------------------

type Call = { name: string; args?: Record<string, unknown> };
type Reply = string | Call[];

/** One request of the transcript: what must be true of it, and what the model answers. */
type Step = {
  who: string;
  /** Exact tool set offered, sorted — transitions and abilities alike. */
  tools: string[];
  /** A fresh prompt (new turn / new state) rather than a follow-up to tool results. */
  fresh: boolean;
  /** How the last user message starts (a fresh state prompt, or the turn's original prompt). */
  prompt: string;
  /** For a follow-up: how the most recent tool result starts. */
  lastResult: string;
  /** Every state machine alive at this moment, by workflow name. */
  states: Record<string, string>;
  reply: Reply;
};
type Observed = Omit<Step, 'reply'>;

const live = new Map<string, StateMachineAgent>();

function snapshotStates(): Record<string, string> {
  return Object.fromEntries(
    [...live].map(([name, agent]) => [name, agent.getCurrentState()]).sort(([a], [b]) => a.localeCompare(b)),
  );
}

function completion(reply: Reply, stream: boolean, i: number): Response {
  const toolCalls = typeof reply === 'string'
    ? undefined
    : reply.map((c, k) => ({
        id: `call_${i}_${k}`,
        type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
      }));
  const finish = toolCalls ? 'tool_calls' : 'stop';
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (!stream) {
    const message = toolCalls
      ? { role: 'assistant', content: '', tool_calls: toolCalls }
      : { role: 'assistant', content: reply };
    return new Response(
      JSON.stringify({ id: `r${i}`, object: 'chat.completion', model: 'stub', choices: [{ index: 0, message, finish_reason: finish }], usage }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  const chunk = (delta: unknown, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ id: `r${i}`, object: 'chat.completion.chunk', model: 'stub', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const parts = [chunk({ role: 'assistant', content: typeof reply === 'string' ? reply : '' })];
  if (toolCalls) parts.push(chunk({ tool_calls: toolCalls.map((tc, index) => ({ index, ...tc })) }));
  parts.push(chunk({}, finish), 'data: [DONE]\n\n');
  return new Response(parts.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** Serve `script` request by request, recording what each request looked like. */
function installStub(script: Step[]): Observed[] {
  const observed: Observed[] = [];
  let n = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const i = n++;
    const step = script[i];
    const body = JSON.parse(String(init?.body)) as {
      stream?: boolean;
      tools?: Array<{ function: { name: string } }>;
      messages: Array<{ role: string; content?: string }>;
    };
    const last = body.messages[body.messages.length - 1];
    const lastUser = [...body.messages].reverse().find((m) => m.role === 'user');
    const squash = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ');
    const prompt = squash(lastUser?.content);
    const lastResult = last.role === 'tool' ? squash(last.content) : '';
    observed.push({
      who: step?.who ?? `unexpected request #${i + 1}`,
      tools: (body.tools ?? []).map((t) => t.function.name).sort(),
      fresh: last.role === 'user',
      // Keep the expected prefix when it matches, else the real text: the
      // diff then shows exactly what was sent instead.
      prompt: step && prompt.startsWith(step.prompt) ? step.prompt : prompt.slice(0, 80),
      lastResult: step && lastResult.startsWith(step.lastResult) ? step.lastResult : lastResult.slice(0, 80),
      states: snapshotStates(),
    });
    if (!step) {
      // Past the end of the transcript: refuse (a 400 is not retried), so a
      // runtime that keeps asking fails fast with the extra requests on
      // record instead of spinning until some far-off cap.
      return new Response(JSON.stringify({ error: { message: `transcript exhausted at request #${i + 1}` } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    return completion(step.reply, body.stream === true, i);
  }) as typeof globalThis.fetch;
  return observed;
}

// ---- the world: three workflows, two personas ------------------------------

const MEMORY = ['memory:write'];

const leaf = {
  name: 'leaf',
  description: 'Sanity-check one claim against the code.',
  version: '1.0.0',
  initialState: 'check',
  defaultHistoryMode: 'clear',
  maxIterations: 10,
  inputParameters: [{ name: 'claim', type: 'string', description: 'The claim to check.', required: true }],
  outputParameters: [{ name: 'verdict', type: 'string', description: 'holds / does not hold' }],
  states: [
    {
      name: 'check',
      type: 'SimpleTask',
      description: 'Check the claim.',
      prompt: 'Check this claim against the code: ${claim}\n\nTake `done` with `verdict` set to "holds" or "does not hold".',
      abilities: MEMORY,
      transitions: [{ name: 'done', target: 'end', description: 'Verdict reached.', parameterMappings: { verdict: "params.get('verdict')" } }],
    },
    { name: 'end', type: 'End', description: 'Terminal.', outputParams: ['verdict'], successMessage: 'Claim checked.' },
  ],
};

const deepDive = {
  name: 'deep-dive',
  description: 'Inspect a topic, then have the key finding sanity-checked.',
  version: '1.0.0',
  initialState: 'inspect',
  defaultHistoryMode: 'clear',
  maxIterations: 10,
  inputParameters: [{ name: 'topic', type: 'string', description: 'What to inspect.', required: true }],
  outputParameters: [
    { name: 'findings', type: 'string', description: 'What was found.' },
    { name: 'verdict', type: 'string', description: 'Whether the key finding holds.' },
  ],
  states: [
    {
      name: 'inspect',
      type: 'SimpleTask',
      description: 'Inspect the code paths.',
      prompt: 'Inspect the code paths behind: ${topic}\n\nStore what you found with memory_set(\'findings\', ...), then take `next` with `findings` set to the one claim worth checking.',
      abilities: MEMORY,
      transitions: [{ name: 'next', target: 'verify', description: 'Findings recorded.', parameterMappings: { findings: "params.get('findings')" } }],
    },
    {
      name: 'verify',
      type: 'Subagent',
      description: 'Sanity-check the key finding.',
      workflowId: 'leaf',
      inputMappings: { claim: "params.get('findings')" },
      returnParams: ['verdict'],
      targetState: 'end',
    },
    { name: 'end', type: 'End', description: 'Terminal.', outputParams: ['findings', 'verdict'], successMessage: 'Deep dive done.' },
  ],
};

const reviewFlow = {
  name: 'review-flow',
  description: 'Gather, triage, analyse (via deep-dive), then iterate to a summary.',
  version: '1.0.0',
  initialState: 'gather',
  defaultHistoryMode: 'clear',
  maxIterations: 20,
  inputParameters: [{ name: 'topic', type: 'string', description: 'What to review.', required: true }],
  outputParameters: [{ name: 'summary', type: 'string', description: 'The review summary.' }],
  states: [
    {
      name: 'gather',
      type: 'SimpleTask',
      description: 'Gather context.',
      prompt: 'Gather context on: ${topic}\n\nStore your notes with memory_set(\'notes\', ...), then take `next`.',
      abilities: MEMORY,
      transitions: [{ name: 'next', target: 'triage', description: 'Notes stored.' }],
    },
    {
      name: 'triage',
      type: 'SimpleTask',
      description: 'Triage the notes.',
      prompt: 'Triage the notes:\n$memory("notes")\n\nTake `next` when the analysis can start.',
      abilities: MEMORY,
      transitions: [{ name: 'next', target: 'analyze', description: 'Ready to analyse.' }],
    },
    {
      name: 'analyze',
      type: 'Subagent',
      description: 'Run the deep dive.',
      workflowId: 'deep-dive',
      inputMappings: { topic: "params.get('topic')" },
      returnParams: ['findings', 'verdict'],
      targetState: 'loop',
    },
    {
      name: 'loop',
      type: 'SimpleTask',
      description: 'Iterate to a summary.',
      prompt: 'Notes so far:\n$memory("notes")\nFindings: ${findings} (${verdict})\n\nTake `again` for another pass, or `finish` with `summary`.',
      abilities: MEMORY,
      transitions: [
        { name: 'again', target: 'loop', description: 'Another pass.' },
        { name: 'finish', target: 'end', description: 'Summary ready.', parameterMappings: { summary: "params.get('summary')" } },
      ],
    },
    { name: 'end', type: 'End', description: 'Terminal.', outputParams: ['summary'], successMessage: 'Review done.' },
  ],
};

const INSTRUCTION =
  'Review the tensor-split allocation path in ggml-alloc.c: run your review-flow on it, ' +
  'then have the worker double-check the summary before you report.';

// Every persona subagent also carries the user's rule tools (list always, set when it may write),
// when it may run commands, its turn on the GPU, the deliverable tools (publish when it may write) and
// the artifact tools (create and write when it may write).
const RULE_TOOLS = ['artifact_create', 'artifact_display', 'artifact_list', 'artifact_read', 'artifact_write', 'deliverable_list', 'deliverable_publish', 'global_rule_set', 'global_rules_list', 'hardware_queue', 'project_rule_set', 'project_rules_list'];
const ORCHESTRATOR_TOOLS = ['finalize', 'give_up', ...RULE_TOOLS, 'list_coding_models', 'list_subagents', 'run_adhoc_workflow', 'run_coding_agent', 'run_review_flow', 'run_subagent', 'run_subagents'].sort();

const ms = (key: string, value: string): Call => ({ name: 'memory_set', args: { key, value, wfDescription: `Store ${key}` } });
const go = (name: string, args: Record<string, unknown> = {}): Call => ({ name, args: { wfDescription: `Take ${name}`, ...args } });

/** The transcript: one entry per request the stub provider will see, in order. */
const transcript: Step[] = [
  {
    who: 'orchestrator: first turn',
    tools: ORCHESTRATOR_TOOLS,
    fresh: true,
    prompt: 'Review the tensor-split allocation path',
    lastResult: '',
    states: {},
    reply: [{ name: 'run_review_flow', args: { topic: 'tensor-split allocation in ggml-alloc.c', wfDescription: 'Run the review flow on the allocator path' } }],
  },
  {
    who: 'review-flow/gather: the model tries to move on before writing its notes',
    tools: ['memory_set', 'next'],
    fresh: true,
    prompt: 'Gather context on: tensor-split allocation in ggml-alloc.c',
    lastResult: '',
    states: { 'review-flow': 'gather' },
    reply: [go('next')],
  },
  {
    who: 'review-flow/gather: refused, so it writes the notes and retries',
    tools: ['memory_set', 'next'],
    fresh: false,
    prompt: 'Gather context on: tensor-split allocation in ggml-alloc.c',
    lastResult: "[TRANSITION_REFUSED] 'next' was NOT taken; you are still in state 'gather'.",
    states: { 'review-flow': 'gather' },
    reply: [ms('notes', 'alloc_tensor_range splits a device allocation into max_size chunks; the meta backend assumes one buffer per device.'), go('next')],
  },
  {
    who: 'review-flow/triage',
    tools: ['memory_set', 'next'],
    fresh: true,
    prompt: 'Triage the notes: alloc_tensor_range splits a device allocation',
    lastResult: '',
    states: { 'review-flow': 'triage' },
    reply: [go('next')],
  },
  {
    who: 'deep-dive/inspect (sub-workflow, inside review-flow/analyze)',
    tools: ['memory_set', 'next'],
    fresh: true,
    prompt: 'Inspect the code paths behind: tensor-split allocation in ggml-alloc.c',
    lastResult: '',
    states: { 'deep-dive': 'inspect', 'review-flow': 'analyze' },
    reply: [ms('findings', 'the chunk loop drops the tail allocation when size % max_size == 0'), go('next', { findings: 'the chunk loop drops the tail allocation' })],
  },
  {
    who: 'leaf/check (sub-sub-workflow, inside deep-dive/verify)',
    tools: ['done', 'memory_set'],
    fresh: true,
    prompt: 'Check this claim against the code: the chunk loop drops the tail allocation',
    lastResult: '',
    states: { 'deep-dive': 'verify', leaf: 'check', 'review-flow': 'analyze' },
    reply: [go('done', { verdict: 'holds' })],
  },
  {
    who: 'review-flow/loop, pass 1 (both sub-workflows gone)',
    tools: ['again', 'finish', 'memory_set'],
    fresh: true,
    prompt: 'Notes so far: alloc_tensor_range splits a device allocation into max_size chunks; the meta backend assumes one buffer per device. Findings: the chunk loop drops the tail allocation (holds)',
    lastResult: '',
    states: { 'review-flow': 'loop' },
    reply: [go('again')],
  },
  {
    who: 'review-flow/loop, pass 2 (self-loop re-entered with a fresh prompt)',
    tools: ['again', 'finish', 'memory_set'],
    fresh: true,
    prompt: 'Notes so far:',
    lastResult: '',
    states: { 'review-flow': 'loop' },
    reply: [go('finish', { summary: 'The tail chunk is dropped when the size is an exact multiple of max_size; fix the loop bound.' })],
  },
  {
    who: 'orchestrator: back from the workflow, delegates the double-check',
    tools: ORCHESTRATOR_TOOLS,
    fresh: false,
    prompt: 'Review the tensor-split allocation path',
    lastResult: '{"ok":true',
    states: {},
    reply: [{ name: 'run_subagent', args: { persona: 'worker', instruction: 'Double-check this summary against ggml-alloc.c: the tail chunk is dropped when the size is an exact multiple of max_size.', wfDescription: 'Have the worker double-check' } }],
  },
  {
    who: 'worker (nested persona subagent): first turn',
    // Every persona subagent also carries the ad-hoc workflow runner.
    tools: ['finalize', 'give_up', ...RULE_TOOLS, 'run_adhoc_workflow'].sort(),
    fresh: true,
    prompt: 'Double-check this summary against ggml-alloc.c',
    lastResult: '',
    states: {},
    reply: [{ name: 'finalize', args: { report: 'Confirmed: the loop bound is `<` where `<=` is needed; the tail chunk is lost.', wfDescription: 'Report the check' } }],
  },
  {
    who: 'orchestrator: back from the worker, reports',
    tools: ORCHESTRATOR_TOOLS,
    fresh: false,
    prompt: 'Review the tensor-split allocation path',
    lastResult: '{"ok":true',
    states: {},
    reply: [{ name: 'finalize', args: { report: 'Final: the tail chunk is dropped on exact multiples of max_size (confirmed by the worker); fix the loop bound.', wfDescription: 'Report' } }],
  },
];

// ---- fixture ----------------------------------------------------------------

const originalFetch = globalThis.fetch;
let originalExecute: StateMachineAgent['execute'];

beforeEach(() => {
  personas.clear();
  prompts.clear();
  workflows.clear();
  nativeTools.clear();
  live.clear();
  originalExecute = StateMachineAgent.prototype.execute;
  // Every state machine registers itself while it runs, so each request can
  // be checked against the live nesting rather than against events after
  // the fact.
  StateMachineAgent.prototype.execute = async function (this: StateMachineAgent, ...args: Parameters<StateMachineAgent['execute']>) {
    const name = (this as unknown as { name: string }).name;
    live.set(name, this);
    try {
      return await originalExecute.apply(this, args);
    } finally {
      live.delete(name);
    }
  };
});

afterEach(() => {
  StateMachineAgent.prototype.execute = originalExecute;
  globalThis.fetch = originalFetch;
});

function defineWorld(): void {
  workflows.set('leaf', leaf);
  workflows.set('deep-dive', deepDive);
  workflows.set('review-flow', reviewFlow);
  nativeTools.set('subagents', createSubagentsPlugin().tools);
  personas.set('orchestrator', {
    id: 'orchestrator',
    name: 'Orchestrator',
    description: 'Runs the review flow and delegates checks.',
    connectionId: 'stub',
    nativePlugins: ['subagents'],
    allowedSubagents: ['worker'],
    workflows: [{ workflowId: 'review-flow' }],
  });
  prompts.set('orchestrator', 'You orchestrate reviews.');
  personas.set('worker', { id: 'worker', name: 'Worker', description: 'Double-checks claims.', connectionId: 'stub' });
  prompts.set('worker', 'You double-check claims against code.');
}

// ---- the test ---------------------------------------------------------------

describe('transcript replay across every nesting shape', () => {
  test('every request sees the right tools, the right prompt and the right live states', async () => {
    defineWorld();
    const observed = installStub(transcript);
    const events: SubagentEvent[] = [];

    const result = await runPersonaSubagent({
      personaId: 'orchestrator',
      instruction: INSTRUCTION,
      host: { emit: (event) => events.push(event) },
    });

    // The one assertion that matters: the observed transcript IS the expected one.
    expect(observed).toEqual(transcript.map(({ reply: _reply, ...expected }) => expected));

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error);
    expect(result.report).toContain('confirmed by the worker');

    // The nesting is visible from the outside too: the nested persona was
    // announced and finished, and every workflow level reported its
    // transitions in run order, auto transitions included.
    expect(events).toContainEqual(expect.objectContaining({ kind: 'started', personaId: 'worker' }));
    expect(events).toContainEqual(expect.objectContaining({ kind: 'finished', personaId: 'worker', ok: true }));
    // ...each workflow level announcing its first state too, so the
    // transcript can box it like every later one.
    const transitions = events
      .filter((e): e is Extract<SubagentEvent, { kind: 'transition' }> => e.kind === 'transition')
      .map((e) => `${e.source}: ${e.from || 'start'} -> ${e.to}`);
    expect(transitions).toEqual([
      'review-flow: start -> gather',
      'review-flow: gather -> triage',
      'review-flow: triage -> analyze',
      'deep-dive: start -> inspect',
      'deep-dive: inspect -> verify',
      'leaf: start -> check',
      'leaf: check -> end',
      'deep-dive: verify -> end',
      'review-flow: analyze -> loop',
      'review-flow: loop -> loop',
      'review-flow: loop -> end',
    ]);
  });
});
