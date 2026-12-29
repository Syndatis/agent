
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { query, type Options } from '@anthropic-ai/claude-agent-sdk';
import { withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import { RulesStore, setRulesStore } from '@syndatis-agent/core/services';

import { CodingInput, runCodingAgent } from '../../../../src/services/coding/runner.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({ ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn() }));

function stream(messages: unknown[]) {
  return Object.assign((async function* () { for (const message of messages) yield message; })(), { close: vi.fn() });
}
beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllEnvs());

test('Codex overrides leave Claude Code process arguments byte-identical', async () => {
  const args = ['--print', '--output-format', 'stream-json', '--resume', 'earlier'];
  const expected = withParentDeathSignal('claude', args);
  for (const skipGitRepoCheck of [undefined, false, true]) {
    vi.stubEnv('SYNDATIS_CODEX_SKIP_GIT_CHECK', skipGitRepoCheck ? '1' : '');
    vi.mocked(query).mockReturnValue(stream([{ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1 }]) as never);
    const emit = vi.fn();
    await runCodingAgent({ provider: 'claude-code', projectDirectory: process.cwd(), prompt: 'Review', skipGitRepoCheck }, emit, async () => false, new AbortController().signal);
    const options = vi.mocked(query).mock.calls.at(-1)![0].options!;
    options.spawnClaudeCodeProcess!({ command: 'claude', args, cwd: process.cwd(), env: {}, signal: new AbortController().signal });
    expect(vi.mocked(spawn).mock.calls.at(-1)!.slice(0, 2)).toEqual([expected.command, expected.args]);
    expect(emit.mock.calls.some(([event]) => event.type === 'notice')).toBe(false);
  }
});

test('uses the SDK, records the provider session, forwards tool activity, and closes the query', async () => {
  const source = stream([
    { type: 'system', session_id: 'claude-session' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Read', input: { file_path: 'README.md' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'readme' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Review complete.' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'Review complete.', total_cost_usd: 0.01, num_turns: 1 },
  ]);
  vi.mocked(query).mockReturnValue(source as never);
  const emit = vi.fn();
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Review', access: 'read-only', providerSessionId: 'earlier', model: 'chosen-model', effort: 'xhigh' }, emit, async () => false, new AbortController().signal);
  const options = vi.mocked(query).mock.calls[0][0].options!;
  expect(options).toMatchObject({ cwd: '/tmp', resume: 'earlier', model: 'chosen-model', effort: 'xhigh', permissionMode: 'auto', tools: ['Read', 'Glob', 'Grep'], settingSources: [] });
  expect(options.mcpServers?.syndatis_knowledge).toMatchObject({ type: 'http', url: expect.stringContaining('/api/mcp/knowledge'), headers: { Authorization: expect.stringMatching(/^Bearer [A-Za-z0-9_-]{43}$/) } });
  // coding_agent_wait blocks up to 10 minutes: the server's calls get 11.
  expect(options.mcpServers?.syndatis_knowledge).toMatchObject({ timeout: 660_000 });
  // The protocol reaches Claude Code once, here: the knowledge server declares
  // no MCP instructions, and run_coding_agent no longer prefaces the assignment.
  const append = (options.systemPrompt as { append: string }).append;
  expect(append.split('## Knowledge base').length - 1).toBe(1);
  expect(append).toContain('This run is filed under project "general", task "general:default"');
  expect(options.allowedTools).toContain('mcp__syndatis_knowledge__*');
  const allowed = await options.canUseTool!('mcp__syndatis_knowledge__kb_add', { content: 'Verified' }, { signal: new AbortController().signal, toolUseID: 'kb', requestId: 'kb-request' });
  expect(allowed?.behavior).toBe('allow');
  expect(emit).toHaveBeenCalledWith({ type: 'provider_session', data: { id: 'claude-session' } });
  expect(emit).toHaveBeenCalledWith({ type: 'tool_result', data: { id: 't', result: 'readme' } });
  expect(source.close).toHaveBeenCalled();
});

test("the user's rules go into Claude Code's system prompt, ahead of the knowledge instructions", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-rules-'));
  const store = new RulesStore(join(dir, 'rules.json'));
  store.set({ scope: 'global' }, { id: 'tmp', text: 'No scripts in /tmp.' });
  setRulesStore(store);
  try {
    vi.mocked(query).mockReturnValue(stream([{ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1 }]) as never);
    await runCodingAgent({ provider: 'claude-code', projectDirectory: dir, prompt: 'Go', access: 'read-only' }, vi.fn(), async () => false, new AbortController().signal);
    const append = (vi.mocked(query).mock.calls[0][0].options!.systemPrompt as { append: string }).append;
    expect(append).toContain('- [tmp] No scripts in /tmp.');
    expect(append.indexOf('</user-rules>')).toBeLessThan(append.indexOf('## Knowledge base'));
  } finally {
    setRulesStore(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a chat on research areas has them in its prompt and may write in their folders, unless it is read-only', async () => {
  const researchAreas = [{ id: 'k', name: 'Kernels', description: '', topics: ['tiles'], projects: [], sessions: [], directories: ['/work/a'], related: [] }];
  for (const access of ['workspace-write', 'read-only'] as const) {
    vi.mocked(query).mockReturnValue(stream([{ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1 }]) as never);
    await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Go', access, researchAreas, grantedDirectories: ['/work/a', '/work/b'] }, vi.fn(), async () => false, new AbortController().signal);
    const options = vi.mocked(query).mock.calls.at(-1)![0].options!;
    expect((options.systemPrompt as { append: string }).append).toContain('<area id="k" name="Kernels">');
    expect(options.additionalDirectories).toEqual(access === 'workspace-write' ? ['/work/a', '/work/b'] : undefined);
  }
});

test('uses auto mode for new workspace tasks and retains the callback for escalations', async () => {
  const source = stream([{ type: 'result', subtype: 'error_during_execution', errors: ['Authentication required'] }]);
  vi.mocked(query).mockReturnValue(source as never);
  const permission = vi.fn().mockResolvedValue(false);
  await expect(runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Edit', access: 'workspace-write' }, () => {}, permission, new AbortController().signal)).rejects.toThrow('Authentication required');
  const options = vi.mocked(query).mock.calls[0][0].options!;
  expect(options).toMatchObject({ permissionMode: 'auto', model: 'opus', settingSources: ['user', 'project', 'local'] });
  expect(options.allowDangerouslySkipPermissions).toBeUndefined();
  const canUse = options.canUseTool!;
  const result = await canUse('Bash', { command: 'test' }, { signal: new AbortController().signal, toolUseID: 't', requestId: 'request-t' });
  expect(permission).toHaveBeenCalledWith('Bash', { command: 'test' });
  expect(result?.behavior).toBe('deny');
  expect(source.close).toHaveBeenCalled();
});

test('a truncated SDK stream is an error, even when it produced text', async () => {
  vi.mocked(query).mockReturnValue(stream([{ type: 'assistant', message: { content: [{ type: 'text', text: 'Partial' }] } }]) as never);
  await expect(runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Review' }, () => {}, async () => false, new AbortController().signal)).rejects.toThrow('without a result');
});

const done = () => stream([{ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, num_turns: 1 }]);
const ctx = { signal: new AbortController().signal, toolUseID: 't', requestId: 'r' };

test('relays AskUserQuestion through canUseTool and returns the chosen answers', async () => {
  vi.mocked(query).mockReturnValue(done() as never);
  const askQuestion = vi.fn().mockResolvedValue('o1');
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Ask', access: 'workspace-write' }, () => {}, async () => false, new AbortController().signal, askQuestion);
  const options = vi.mocked(query).mock.calls[0][0].options! as {
    canUseTool: (n: string, i: unknown, c: unknown) => Promise<unknown>;
    hooks?: { PreToolUse?: unknown };
  };
  // The tool is forced into canUseTool via a PreToolUse hook rather than auto-approved.
  expect(options.hooks?.PreToolUse).toBeTruthy();
  const questions = [{ question: 'Which lib?', header: 'Library', options: [{ label: 'date-fns', description: 'a' }, { label: 'luxon', description: 'b' }], multiSelect: false }];
  const result = await options.canUseTool('AskUserQuestion', { questions }, ctx);
  expect(askQuestion).toHaveBeenCalledWith('Library: Which lib?', [
    { name: 'o0', label: 'date-fns', description: 'a' },
    { name: 'o1', label: 'luxon', description: 'b' },
  ]);
  expect(result).toEqual({
    behavior: 'allow',
    updatedInput: { questions, answers: { 'Which lib?': 'luxon' } },
  });
});

test('a multiSelect AskUserQuestion is asked for several options and answered with their labels joined', async () => {
  vi.mocked(query).mockReturnValue(done() as never);
  const choose = vi.fn().mockResolvedValue(['o0', 'o2']);
  const askQuestion = Object.assign(vi.fn().mockResolvedValue('o1'), { choose });
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Ask', access: 'workspace-write' }, () => {}, async () => false, new AbortController().signal, askQuestion);
  const options = vi.mocked(query).mock.calls[0][0].options! as { canUseTool: (n: string, i: unknown, c: unknown) => Promise<unknown> };
  const questions = [
    { question: 'Which checks?', header: 'Checks', multiSelect: true, options: [{ label: 'lint', description: 'a' }, { label: 'types', description: 'b' }, { label: 'tests', description: 'c' }] },
    { question: 'Which lib?', header: 'Library', multiSelect: false, options: [{ label: 'date-fns', description: 'a' }, { label: 'luxon', description: 'b' }] },
  ];
  const result = await options.canUseTool('AskUserQuestion', { questions }, ctx);
  expect(choose).toHaveBeenCalledWith('Checks: Which checks?', [
    { name: 'o0', label: 'lint', description: 'a' },
    { name: 'o1', label: 'types', description: 'b' },
    { name: 'o2', label: 'tests', description: 'c' },
  ]);
  // The single-select question after it still goes through the one-answer path.
  expect(askQuestion).toHaveBeenCalledTimes(1);
  expect(result).toEqual({
    behavior: 'allow',
    updatedInput: { questions, answers: { 'Which checks?': 'lint, tests', 'Which lib?': 'luxon' } },
  });
});

test('a multiSelect question falls back to one choice when the session cannot ask for several', async () => {
  vi.mocked(query).mockReturnValue(done() as never);
  const askQuestion = vi.fn().mockResolvedValue('o1');
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Ask', access: 'workspace-write' }, () => {}, async () => false, new AbortController().signal, askQuestion);
  const options = vi.mocked(query).mock.calls[0][0].options! as { canUseTool: (n: string, i: unknown, c: unknown) => Promise<unknown> };
  const questions = [{ question: 'Which checks?', multiSelect: true, options: [{ label: 'lint' }, { label: 'types' }] }];
  expect(await options.canUseTool('AskUserQuestion', { questions }, ctx)).toEqual({
    behavior: 'allow',
    updatedInput: { questions, answers: { 'Which checks?': 'types' } },
  });
});

test('a dismissed multiSelect AskUserQuestion denies the tool call', async () => {
  vi.mocked(query).mockReturnValue(done() as never);
  const askQuestion = Object.assign(vi.fn(), { choose: vi.fn().mockResolvedValue(null) });
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Ask', access: 'workspace-write' }, () => {}, async () => false, new AbortController().signal, askQuestion);
  const options = vi.mocked(query).mock.calls[0][0].options! as { canUseTool: (n: string, i: unknown, c: unknown) => Promise<{ behavior: string }> };
  const result = await options.canUseTool('AskUserQuestion', { questions: [{ question: 'Which?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }] }, ctx);
  expect(result.behavior).toBe('deny');
});

test('a dismissed AskUserQuestion denies the tool call', async () => {
  vi.mocked(query).mockReturnValue(done() as never);
  const askQuestion = vi.fn().mockResolvedValue(null);
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Ask', access: 'workspace-write' }, () => {}, async () => false, new AbortController().signal, askQuestion);
  const options = vi.mocked(query).mock.calls[0][0].options! as { canUseTool: (n: string, i: unknown, c: unknown) => Promise<{ behavior: string }> };
  const result = await options.canUseTool('AskUserQuestion', { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] }, ctx);
  expect(result.behavior).toBe('deny');
});

test('the PreToolUse hook forces AskUserQuestion to ask and lets other tools through', async () => {
  vi.mocked(query).mockReturnValue(done() as never);
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Ask', access: 'workspace-write' }, () => {}, async () => false, new AbortController().signal, vi.fn());
  const options = vi.mocked(query).mock.calls[0][0].options! as { hooks: { PreToolUse: Array<{ hooks: Array<(i: unknown) => Promise<unknown>> }> } };
  const hook = options.hooks.PreToolUse[0].hooks[0];
  expect(await hook({ tool_name: 'AskUserQuestion' })).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } });
  expect(await hook({ tool_name: 'Bash' })).toEqual({ continue: true });
});

test('without an askQuestion callback the AskUserQuestion routing is left unwired', async () => {
  vi.mocked(query).mockReturnValue(done() as never);
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Ask', access: 'workspace-write' }, () => {}, async () => false, new AbortController().signal);
  const options = vi.mocked(query).mock.calls[0][0].options! as { hooks?: { PreToolUse?: Array<{ matcher?: string }> } };
  // Only the subagent briefing, which answers Agent calls alone, and the
  // repository-skill gate, which answers Skill calls alone.
  expect((options.hooks?.PreToolUse ?? []).map((m) => m.matcher)).toEqual(['Agent|Task', 'Skill']);
});

/**
 * A scripted SDK stream: each step is a message to yield, or a function run
 * when the runner asks for the next message (so it sees the runner's state
 * after the previous one). It reads the runner's input as the CLI would.
 */
type StepCtx = { options: Options; input: AsyncIterator<unknown>; stream: { stopTask: ReturnType<typeof vi.fn> } };
type Step = Record<string, unknown> | ((ctx: StepCtx) => unknown);
function scripted(steps: Step[]) {
  vi.mocked(query).mockImplementation(({ prompt, options }) => {
    const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
    const controls = { close: vi.fn(), stopTask: vi.fn().mockResolvedValue(undefined) };
    return Object.assign((async function* () {
      for (const step of steps) {
        if (typeof step === 'function') await step({ options: options!, input, stream: controls });
        else yield step;
      }
    })(), controls) as never;
  });
}
const stop = (tasks: Array<{ id: string; description: string; type?: string }>, crons: Array<Record<string, unknown>> = []) =>
  async ({ options }: { options: Options }) => {
    const hook = (options.hooks!.Stop![0].hooks[0]);
    await hook({ hook_event_name: 'Stop', background_tasks: tasks, session_crons: crons } as never, undefined, { signal: new AbortController().signal });
  };
/** A one-shot wakeup's cron fields for `minutes` from now, as ScheduleWakeup encodes it. */
/** A Monitor call and its result as Claude Code relays them; the Stop hook later reports the task as type `shell`. */
const monitorStarted = (taskId: string) => [
  { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: `call-${taskId}`, name: 'Monitor', input: { command: 'tail -f log', persistent: true } }] } },
  { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: `call-${taskId}`, content: `Monitor started (task ${taskId}, persistent — runs until TaskStop or session end).` }] } },
];
const wakeupIn = (minutes: number) => {
  const at = new Date(Date.now() + minutes * 60_000);
  return `${at.getMinutes()} ${at.getHours()} ${at.getDate()} ${at.getMonth() + 1} *`;
};
const ok = { type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, num_turns: 1 };
const agentCall = (input: Record<string, unknown>) => ({ type: 'assistant', parent_tool_use_id: null, message: { content: [
  { type: 'tool_use', id: 'agent-1', name: 'Agent', input: { description: 'Review the PR', subagent_type: 'general-purpose', prompt: 'Review it.', ...input } },
] } });

test('a background subagent keeps the run open until it reports, and its work is filed under it', async () => {
  const input = new CodingInput();
  input.push('Launch a reviewer');
  const emit = vi.fn();
  scripted([
    async ({ input: cli }) => expect((await cli.next()).value).toMatchObject({ message: { content: 'Launch a reviewer' } }),
    agentCall({ run_in_background: true }),
    { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Async agent launched' }] } },
    { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Launched.' }] } },
    stop([{ id: 'task-1', description: 'Review the PR' }]),
    ok,
    // The turn is over; the reviewer is still working.
    () => {
      expect(input.isClosed).toBe(false);
      expect(emit).toHaveBeenCalledWith({ type: 'coding_turn_end', data: { background: ['Review the PR'] } });
    },
    { type: 'assistant', parent_tool_use_id: 'agent-1', message: { content: [
      { type: 'text', text: 'Reading the diff.' },
      { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'a.cpp' } },
    ] } },
    { type: 'user', parent_tool_use_id: 'agent-1', message: { content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'int main' }] } },
    { type: 'system', subtype: 'task_notification', task_id: 'task-1', tool_use_id: 'agent-1', status: 'completed', summary: 'done' },
    // The notification wakes the main agent with a turn of its own.
    { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'The review is in.' }] } },
    stop([]),
    ok,
    async ({ input: cli }) => expect((await cli.next()).done).toBe(true),
  ]);
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Launch a reviewer', input }, emit, async () => false, new AbortController().signal);

  const events = emit.mock.calls.map(([e]) => e);
  const run = { runId: 'agent-1', personaId: 'general-purpose' };
  expect(events).toContainEqual({ type: 'subagent_started', data: { ...run, personaName: 'Review the PR', instruction: 'Review it.' } });
  expect(events).toContainEqual({ type: 'subagent_message', data: { ...run, content: 'Reading the diff.' } });
  expect(events).toContainEqual({ type: 'subagent_tool_call', data: { ...run, id: 'r1', name: 'Read', arguments: { file_path: 'a.cpp' } } });
  expect(events).toContainEqual({ type: 'subagent_tool_result', data: { ...run, id: 'r1', result: 'int main' } });
  expect(events).toContainEqual({ type: 'subagent_finished', data: { ...run, ok: true } });
  // None of the reviewer's steps are reported as the main agent's.
  expect(events.filter((e) => e.type === 'tool_call').map((e) => e.data.name)).toEqual(['Agent']);
  expect(events.filter((e) => e.type === 'message_assistant').map((e) => e.data.content)).toEqual(['Launched.', 'The review is in.']);
  expect(events.filter((e) => e.type === 'coding_turn_start')).toHaveLength(1);
  expect(input.isClosed).toBe(true);
});

test('with nothing left in the background the input closes after the result', async () => {
  const input = new CodingInput();
  input.push('Quick question');
  scripted([
    { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Answer.' }] } },
    stop([]),
    ok,
    () => expect(input.isClosed).toBe(true),
  ]);
  const emit = vi.fn();
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Quick question', input }, emit, async () => false, new AbortController().signal);
  expect(emit.mock.calls.some(([e]) => e.type === 'coding_turn_end')).toBe(false);
});

test('a foreground subagent ends with its tool result', async () => {
  const emit = vi.fn();
  scripted([
    agentCall({}),
    { type: 'assistant', parent_tool_use_id: 'agent-1', message: { content: [{ type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: 'x' } }] } },
    { type: 'user', parent_tool_use_id: 'agent-1', message: { content: [{ type: 'tool_result', tool_use_id: 'g1', content: 'hit' }] } },
    { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'report' }] } },
    stop([]),
    ok,
  ]);
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Look' }, emit, async () => false, new AbortController().signal);
  const events = emit.mock.calls.map(([e]) => e);
  const finished = events.findIndex((e) => e.type === 'subagent_finished');
  expect(events[finished].data).toMatchObject({ runId: 'agent-1', ok: true });
  expect(finished).toBeGreaterThan(events.findIndex((e) => e.type === 'tool_result' && e.data.id === 'agent-1'));
});

test('if every awaited task reported but no turn follows, the run ends after a grace period', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const input = new CodingInput();
    input.push('Go');
    scripted([
      agentCall({ run_in_background: true }),
      stop([{ id: 'task-1', description: 'Review the PR' }]),
      ok,
      { type: 'system', subtype: 'task_notification', task_id: 'task-1', tool_use_id: 'agent-1', status: 'completed', summary: 'done' },
      () => {
        expect(input.isClosed).toBe(false);
        vi.advanceTimersByTime(60_000);
        expect(input.isClosed).toBe(true);
      },
    ]);
    await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Go', input }, () => {}, async () => false, new AbortController().signal);
  } finally {
    vi.useRealTimers();
  }
});

test('a due wakeup is set off with a tick, so Claude Code fires its own copy, once', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const input = new CodingInput();
    input.push('Watch the bench');
    const emit = vi.fn();
    const tickAck = { type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0, num_turns: 0 };
    scripted([
      async ({ input: cli }) => expect((await cli.next()).value).toMatchObject({ message: { content: 'Watch the bench' } }),
      { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Checking again in a few minutes.' }] } },
      stop([], [{ id: 'w1', schedule: wakeupIn(2), recurring: false, prompt: 'Check the bench log for ALL DONE.' }]),
      ok,
      async ({ input: cli }) => {
        expect(input.isClosed).toBe(false);
        expect(emit).toHaveBeenCalledWith({ type: 'coding_turn_end', data: { background: [expect.stringMatching(/^scheduled wakeup at /)] } });
        vi.advanceTimersByTime(3 * 60_000);
        // Not the prompt: a message that starts no turn, on receipt of which the CLI fires its due wakeup.
        expect((await cli.next()).value).toMatchObject({ shouldQuery: false, message: { content: '[A scheduled wakeup is due.]' } });
      },
      tickAck, // the tick's own answer, which is not a turn
      () => expect(input.isClosed).toBe(false),
      { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Bench done.' }] } },
      stop([], []),
      ok,
      () => expect(input.isClosed).toBe(true),
    ]);
    await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Watch the bench', input }, emit, async () => false, new AbortController().signal);
    expect(emit).toHaveBeenCalledWith({ type: 'notice', data: { level: 'info', message: 'Scheduled wakeup: Check the bench log for ALL DONE.' } });
    expect(emit.mock.calls.filter(([e]) => e.type === 'coding_turn_start')).toHaveLength(1);
    expect(emit.mock.calls.filter(([e]) => e.type === 'coding_result').map(([e]) => e.data.text)).toEqual(['ok', 'ok']);
  } finally {
    vi.useRealTimers();
  }
});

test('a recurring wakeup is set off once per slot: the turn it starts does not arm the same slot again', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(new Date(2026, 0, 5, 11, 59, 30));
  try {
    const input = new CodingInput();
    input.push('Watch the queue');
    const emit = vi.fn();
    const every5 = [{ id: 'c1', schedule: '*/5 * * * *', recurring: true, prompt: 'Check the queue.' }];
    const lastTurnEnd = () => emit.mock.calls.filter(([e]) => e.type === 'coding_turn_end').at(-1)![0].data.background;
    scripted([
      async ({ input: cli }) => { await cli.next(); },
      stop([], every5),
      ok,
      async ({ input: cli }) => {
        expect(lastTurnEnd()).toEqual(['scheduled wakeup at 12:00']);
        vi.advanceTimersByTime(32_000); // 12:00:02: the 12:00 slot is set off
        expect((await cli.next()).value).toMatchObject({ shouldQuery: false });
      },
      { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Queue checked.' }] } },
      () => { vi.advanceTimersByTime(38_000); }, // the wakeup's turn ends at 12:00:40
      stop([], every5),
      ok,
      () => {
        // Searched from a minute back, 12:00 would match again and be set off a second time.
        expect(lastTurnEnd()).toEqual(['scheduled wakeup at 12:05']);
        input.close();
      },
    ]);
    await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Watch the queue', input }, emit, async () => false, new AbortController().signal);
  } finally {
    vi.useRealTimers();
  }
});

test('if no turn follows the ticks, the wakeup\'s prompt is sent', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const input = new CodingInput();
    input.push('Go');
    scripted([
      async ({ input: cli }) => { await cli.next(); },
      stop([], [{ id: 'w1', schedule: wakeupIn(1), recurring: false, prompt: 'Check now.' }]),
      ok,
      async ({ input: cli }) => {
        vi.advanceTimersByTime(2 * 60_000 + 5_000);
        for (let i = 0; i < 3; i++) {
          expect((await cli.next()).value).toMatchObject({ shouldQuery: false });
          vi.advanceTimersByTime(15_000);
        }
        expect((await cli.next()).value).toMatchObject({ message: { content: 'Check now.' } });
      },
      { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Checked.' }] } },
      stop([], []),
      ok,
      () => expect(input.isClosed).toBe(true),
    ]);
    await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Go', input }, () => {}, async () => false, new AbortController().signal);
  } finally {
    vi.useRealTimers();
  }
});

test('an unattended run waiting only on a Monitor, with no wakeup, ends after the idle limit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const input = new CodingInput();
    input.push('Watch the log');
    const emit = vi.fn();
    scripted([
      ...monitorStarted('m1'),
      stop([{ id: 'm1', type: 'shell', description: 'Watch fn_iq3xxs progress' }]),
      ok,
      ({ stream }) => {
        expect(input.isClosed).toBe(false);
        vi.advanceTimersByTime(20 * 60_000);
        expect(stream.stopTask).toHaveBeenCalledWith('m1');
        expect(input.isClosed).toBe(true);
      },
    ]);
    await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Watch the log', input, idleEndMs: 20 * 60_000 }, emit, async () => false, new AbortController().signal);
    expect(emit).toHaveBeenCalledWith({ type: 'notice', data: { level: 'info', message: expect.stringContaining('only Watch fn_iq3xxs progress still running') } });
  } finally {
    vi.useRealTimers();
  }
});

test('the idle limit waits for real background work, and for a scheduled wakeup', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    for (const [tasks, crons] of [
      // A real background job (no Monitor call behind it) is work the agent waits on.
      [[{ id: 'm1', type: 'shell', description: 'Watch' }, { id: 's1', type: 'shell', description: 'make bench' }], []],
      [[{ id: 'm1', type: 'shell', description: 'Watch' }], [{ id: 'w1', schedule: wakeupIn(30), recurring: false, prompt: 'Check.' }]],
    ] as const) {
      const input = new CodingInput();
      input.push('Go');
      scripted([
        ...monitorStarted('m1'),
        stop([...tasks], [...crons]),
        ok,
        ({ stream }) => {
          vi.advanceTimersByTime(25 * 60_000);
          expect(stream.stopTask).not.toHaveBeenCalled();
          expect(input.isClosed).toBe(false);
          input.close();
        },
      ]);
      await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Go', input, idleEndMs: 20 * 60_000 }, () => {}, async () => false, new AbortController().signal);
    }
  } finally {
    vi.useRealTimers();
  }
});

test('changes model and effort on the held-open SDK query without restarting it', async () => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const source = Object.assign((async function* () {
    await hold;
    yield { type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 1 };
  })(), { close: vi.fn(), setModel: vi.fn(async () => {}), applyFlagSettings: vi.fn(async () => {}) });
  vi.mocked(query).mockReturnValue(source as never);
  const input = new CodingInput();
  const running = runCodingAgent({ provider: 'claude-code', projectDirectory: process.cwd(), prompt: 'Review', input }, vi.fn(), async () => false, new AbortController().signal);
  await vi.waitFor(() => expect(query).toHaveBeenCalled());
  await input.updateSettings({ model: 'next-model', effort: 'high' });
  expect(source.setModel).not.toHaveBeenCalled();
  expect(source.close).not.toHaveBeenCalled();
  release(); await running;
  expect(source.setModel).toHaveBeenCalledWith('next-model');
  expect(source.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'high' });
  expect(query).toHaveBeenCalledOnce();
  expect(source.close).toHaveBeenCalledOnce();
});

test('a live change the CLI refuses leaves the turn result in place and is reported as a notice; null goes back to the defaults', async () => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const source = Object.assign((async function* () {
    await hold;
    yield { type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 1 };
  })(), { close: vi.fn(), setModel: vi.fn(async () => { throw new Error('unknown model'); }), applyFlagSettings: vi.fn(async () => {}) });
  vi.mocked(query).mockReturnValue(source as never);
  const input = new CodingInput();
  const emit = vi.fn();
  const running = runCodingAgent({ provider: 'claude-code', projectDirectory: process.cwd(), prompt: 'Review', input }, emit, async () => false, new AbortController().signal);
  await vi.waitFor(() => expect(query).toHaveBeenCalled());
  await input.updateSettings({ model: null, effort: null });
  release(); await running;
  // No model chosen is the model a new run starts on; no effort is the model's own.
  expect(source.setModel).toHaveBeenCalledWith('opus');
  expect(source.applyFlagSettings).not.toHaveBeenCalled();
  const types = emit.mock.calls.map(([event]) => event.type);
  expect(types).toContain('coding_result');
  expect(emit.mock.calls.find(([event]) => event.type === 'notice' && /did not take the new model or effort \(unknown model\)/.test(event.data.message))).toBeTruthy();
});

test('an effort set back to the default reaches the SDK as null', async () => {
  const source = Object.assign((async function* () {
    yield { type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 1 };
  })(), { close: vi.fn(), setModel: vi.fn(async () => {}), applyFlagSettings: vi.fn(async () => {}) });
  vi.mocked(query).mockReturnValue(source as never);
  const input = new CodingInput();
  await input.updateSettings({ effort: null });
  await runCodingAgent({ provider: 'claude-code', projectDirectory: process.cwd(), prompt: 'Review', input }, vi.fn(), async () => false, new AbortController().signal);
  expect(source.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: null });
  expect(source.setModel).not.toHaveBeenCalled();
});
