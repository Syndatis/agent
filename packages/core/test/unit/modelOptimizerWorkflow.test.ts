import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { afterEach, describe, expect, it } from 'vitest';

import { type HumanInputHandler, StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory.js';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';
import type { ConnectionConfig } from '../../src/types/connection.js';
import type { StateGraphConfig } from '../../src/types/state-machine.js';

/**
 * The shipped model_optimizer, run end to end against a scripted model. Every
 * state starts on a cleared history, so what a state needs from earlier ones
 * has to reach it through workflow variables in its prompt: this checks that
 * each state's request carries only its own prompt, and that the values one
 * state submits appear in the prompts of the states that use them.
 */

const workflowPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../workflows/model_optimizer.json');
const BASE_URL = 'http://fake-model.local/v1';

type Call = { name: string; args?: Record<string, unknown> };
type Seen = { tools: string[]; prompt: string; history: string[] };

/** Arguments a test puts in place of the scripted ones, by the tool that ends a state. */
let overrides: Record<string, Record<string, unknown>> = {};
const args = (tool: string, scripted: Record<string, unknown>) => ({ ...scripted, ...(overrides[tool] ?? {}) });

/** What the scripted model does in each state, recognised by the tool that ends it. */
function respond(tools: string[], prompt: string): Call[] {
  const has = (name: string) => tools.includes(name);
  if (has('submit_runs')) {
    return [{ name: 'submit_runs', args: args('submit_runs', { runsOk: true, runReport: 'RUN-REPORT', artifactDir: '/art', scratchDir: '/scratch', campaignBranch: 'BRANCH', worktreeDir: '/worktree', protectedTrees: 'PROTECTED-TREES', baselineDeterministic: true, runEnv: 'RUN-ENV' }) }];
  }
  if (has('submit_tools')) return [{ name: 'submit_tools', args: { toolsOk: true, toolsReport: 'TOOLS-REPORT', missingTools: '', profilingOverhead: 'OVERHEAD-NOTE' } }];
  if (has('submit_profile')) return [{ name: 'submit_profile', args: { profileSummary: 'PROFILE-SUMMARY', layerTypes: ['moe'], e2eBaseline: 'E2E-BASELINE', gateAudit: 'GATE-AUDIT' } }];
  if (has('submit_reference')) return [{ name: 'submit_reference', args: { referenceOk: true, comparisonSummary: 'COMPARISON-SUMMARY', referenceRegimeGaps: 'REGIME-GAPS' } }];
  if (has('submit_recipes')) return [{ name: 'submit_recipes', args: { recipesSummary: 'RECIPES-SUMMARY' } }];
  if (has('submit_roofline')) return [{ name: 'submit_roofline', args: { rooflineSummary: 'ROOFLINE-SUMMARY' } }];
  if (has('submit_checks')) return [{ name: 'submit_checks', args: { checksReport: 'CHECKS-REPORT', unreliableCells: '' } }];
  if (has('submit_gaps')) {
    return [
      { name: 'memory_set', args: { key: 'gap_list', value: JSON.stringify([{ id: 'moe-decode', layerType: 'moe', stage: 'decode-deep', ourMs: 2, targetMs: 1 }]) } },
      { name: 'submit_gaps', args: { gapsSummary: 'GAPS-SUMMARY', gapCount: 1 } },
    ];
  }
  if (has('submit_lab')) {
    return [{ name: 'submit_lab', args: args('submit_lab', { labOk: true, labReport: 'LAB-REPORT', labBaselineMs: 10, modelMs: 10, labTargetMs: 5, noiseFloorPct: 1, stageDir: '/art/stages/0-moe-decode' }) }];
  }
  if (has('report')) return [{ name: 'report', args: { findings: 'IDEA-LIST' } }];
  if (has('submit_choice')) return [{ name: 'submit_choice', args: { exhausted: false, chosenOption: 'OPTION-A' } }];
  if (has('submit_change')) return [{ name: 'submit_change', args: { built: true, changeSummary: 'CHANGE-A' } }];
  if (has('submit_verification')) return [{ name: 'submit_verification', args: { verifyOk: true, verifyEvidence: 'VERIFIED' } }];
  if (has('submit_measurement')) return [{ name: 'submit_measurement', args: args('submit_measurement', { kept: true, newBestMs: 4, deltaPct: 60, measureEvidence: 'MEASURED' }) }];
  if (has('submit_final')) return [{ name: 'submit_final', args: { finalSummary: 'FINAL-SUMMARY' } }];
  if (has('submit_report')) return [{ name: 'submit_report', args: { report: 'CAMPAIGN-REPORT' } }];
  if (has('next') && prompt.includes('Find the MAIN CAUSE')) {
    return [{ name: 'memory_set', args: { key: 'cause_0', value: '{"id":"moe-decode","mainCause":"CAUSE-0"}' } }, { name: 'next' }];
  }
  if (has('next') && prompt.includes('All diagnoses are in')) {
    return [
      { name: 'memory_set', args: { key: 'stages', value: JSON.stringify(stageQueue) } },
      { name: 'memory_set', args: { key: 'findings_summary', value: 'FINDINGS-SUMMARY' } },
      ...(policyLockPct === undefined
        ? []
        : [
            { name: 'memory_set', args: { key: 'policy_lock_pct', value: policyLockPct } },
            { name: 'memory_set', args: { key: 'policy_lock_summary', value: 'POLICY-LOCK-SUMMARY' } },
          ]),
      { name: 'next' },
    ];
  }
  if (has('next') && prompt.includes('Close stage')) {
    return [
      { name: 'memory_set', args: { key: 'lab_lessons', value: 'LAB-LESSON' } },
      { name: 'memory_set', args: { key: 'stage_result_0', value: '{"id":"moe-decode"}' } },
      { name: 'next' },
    ];
  }
  throw new Error(`No scripted answer for a request offering: ${tools.join(', ')}`);
}

/** Answer every chat-completions request from `respond`, recording what each one carried. */
function stubModel(): Seen[] {
  const seen: Seen[] = [];
  let n = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content?: unknown }>;
      tools?: Array<{ function: { name: string } }>;
    };
    const tools = (body.tools ?? []).map((t) => t.function.name);
    const text = (c: unknown) => (typeof c === 'string' ? c : JSON.stringify(c ?? ''));
    const turn = body.messages.filter((m) => m.role !== 'system');
    const prompt = text(turn[turn.length - 1]?.content);
    seen.push({ tools, prompt, history: turn.map((m) => m.role) });
    const calls = respond(tools, prompt);
    n++;
    const message = {
      role: 'assistant',
      content: '',
      tool_calls: calls.map((c, i) => ({ id: `call_${n}_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })),
    };
    return new Response(JSON.stringify({
      id: `r${n}`, object: 'chat.completion', model: 'fake',
      choices: [{ index: 0, message, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return seen;
}

const inputs = {
  projectFolder: '/project',
  solution: 'llama.cpp (HRX backend)',
  model: 'MODEL',
  referenceImpl: 'REFERENCE-IMPL',
  hardware: 'HW',
};

const oneStage = [{ id: 'moe-decode', layerType: 'moe', stages: ['decode-deep'], ourMs: 2, targetMs: 1, fixIdeas: [] }];
let stageQueue: unknown[] = oneStage;
/** What the scripted consolidation reports as the share of the gap the policy locks away (unset: not reported). */
let policyLockPct: string | undefined;

async function runWorkflow(extra: Record<string, unknown>, humanInputHandler?: HumanInputHandler) {
  const seen = stubModel();
  const config = JSON.parse(fs.readFileSync(workflowPath, 'utf8')) as StateGraphConfig;
  const connection = { id: 'fake', name: 'fake', provider: 'openai-compatible', baseUrl: BASE_URL, apiKey: 'k', model: 'fake' } as unknown as ConnectionConfig;
  const executor = new OpenAILLMExecutor(BASE_URL, 'k');
  executor.setAutoPerformTool(true);
  const visited: string[] = [];
  const agent = new StateBasedAgentFactory().createAgent(config, {
    executor,
    initialParams: { ...inputs, ...extra },
    descriptiveMode: false,
    defaultConnection: connection,
    humanInputHandler,
    instrumentation: {
      emit(event) {
        const to = (event.data as { toState?: unknown } | undefined)?.toState;
        if (typeof to === 'string') visited.push(to);
      },
    },
  });
  await agent.execute({ ...inputs, ...extra });
  return { seen, visited, params: agent.getStateParameters() };
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  overrides = {};
  stageQueue = oneStage;
  policyLockPct = undefined;
});

describe('model_optimizer context', () => {
  it('starts every state on its own prompt and hands values on through variables', async () => {
    const { seen, visited, params } = await runWorkflow({ correctnessPolicy: 'Bit_Exact' });

    expect(params.get('report')).toBe('CAMPAIGN-REPORT');
    expect(params.get('correctnessPolicy')).toBe('bit-exact');
    expect(visited).not.toContain('ask_correctness');
    expect(visited).toEqual(expect.arrayContaining(['check_analysis', 'correctness_gate', 'propose_gate', 'build_gate', 'end']));

    // A cleared history: each request carries the state's prompt and nothing before it.
    for (const request of seen) expect(request.history).toEqual(['user']);
    for (const request of seen) {
      expect(request.prompt).not.toMatch(/\$\{|undefined|\[object Object\]/);
    }

    const prompt = (tool: string) => seen.find((s) => s.tools.includes(tool))!.prompt;
    expect(prompt('submit_reference')).toContain('OVERHEAD-NOTE');
    expect(prompt('submit_checks')).toEqual(expect.stringContaining('ROOFLINE-SUMMARY'));
    expect(prompt('submit_gaps')).toContain('CHECKS-REPORT');
    expect(prompt('submit_choice')).toContain('IDEA-LIST');
    expect(prompt('submit_change')).toContain('OPTION-A');
    expect(prompt('submit_verification')).toEqual(expect.stringContaining('CHANGE-A'));
    expect(prompt('submit_verification')).toContain('OPTION-A');
    expect(prompt('submit_measurement')).toContain('CHANGE-A');
    expect(prompt('submit_report')).toContain('CHECKS-REPORT');

    // The reference recipes, its regime differences and the gate audit reach the gap list; the runtime environment reaches every run.
    expect(visited).toContain('reference_recipes');
    expect(prompt('submit_recipes')).toContain('COMPARISON-SUMMARY');
    for (const value of ['RECIPES-SUMMARY', 'REGIME-GAPS', 'GATE-AUDIT']) expect(prompt('submit_gaps')).toContain(value);
    for (const tool of ['submit_profile', 'submit_lab', 'submit_verification', 'submit_measurement', 'submit_final']) {
      expect(prompt(tool)).toContain('RUN-ENV');
    }
    // The option choice sees the reference-port list next to the other two.
    expect(prompt('submit_choice')).toContain('--- reference port ---');

    // The campaign's own worktree and the trees it must leave alone reach every step that changes or measures code.
    for (const tool of ['submit_lab', 'submit_change', 'submit_verification', 'submit_measurement', 'submit_final']) {
      expect(prompt(tool)).toContain('PROTECTED-TREES');
    }
    expect(prompt('submit_change')).toContain('/worktree');
    expect(params.get('timingSource')).toBe('lab');
  });

  it('times candidates in the model when the lab does not reproduce the model time', async () => {
    // A replay lab three times slower than the model: the stage goes on, timed in the model, target scaled to it.
    overrides = { submit_lab: { labBaselineMs: 30, modelMs: 10, labTargetMs: 15 }, submit_measurement: { newBestMs: 4 } };
    const { seen, visited, params } = await runWorkflow({ correctnessPolicy: 'bit-exact' });

    expect(visited).toContain('stage_ideas');
    const measure = seen.find((s) => s.tools.includes('submit_measurement'))!.prompt;
    expect(measure).toContain('TIMING IN THE MODEL');
    expect(measure).toContain('best version so far (10 ms). Target: 5 ms.');
    expect(params.get('timingSource')).toBe('model');
  });

  it('closes a stage as failed only when nothing can check or time it', async () => {
    overrides = { submit_lab: { labOk: false } };
    const { visited } = await runWorkflow({ correctnessPolicy: 'bit-exact' });
    expect(visited).not.toContain('stage_ideas');
    expect(visited).toContain('stage_close');
  });

  it('does not close a stage as already at target while the stage queue still shows a gap', async () => {
    overrides = { submit_lab: { labBaselineMs: 4, modelMs: 4, labTargetMs: 5 } };
    const { visited } = await runWorkflow({ correctnessPolicy: 'bit-exact' });
    expect(visited).toContain('stage_ideas');
  });

  it('keeps a gain short of the target and reports it as a partial success', async () => {
    overrides = { submit_measurement: { kept: true, newBestMs: 8, deltaPct: 20 } };
    const { seen, visited } = await runWorkflow({ correctnessPolicy: 'bit-exact', maxStageIterations: 1 });

    expect(visited).toContain('stage_close');
    const measure = seen.find((s) => s.tools.includes('submit_measurement'))!.prompt;
    expect(measure).toContain('keep it even when it falls short of the target');
    const close = seen.find((s) => s.prompt.includes('Close stage'))!.prompt;
    expect(close).toContain('best 8 ms');
    expect(close).toContain('PARTIAL SUCCESS');
    expect(close).toContain('"partial"');
  });

  it('hands what one stage learned about labs to the next', async () => {
    stageQueue = [oneStage[0], { ...oneStage[0], id: 'moe-prefill' }];
    const { seen } = await runWorkflow({ correctnessPolicy: 'bit-exact' });
    const labs = seen.filter((s) => s.tools.includes('submit_lab')).map((s) => s.prompt);
    expect(labs).toHaveLength(2);
    expect(labs[0]).toContain('nothing yet');
    expect(labs[1]).toContain('LAB-LESSON');
  });

  it('skips the recipes when there is no reference', async () => {
    const { visited } = await runWorkflow({ correctnessPolicy: 'bit-exact', referenceImpl: '' });
    expect(visited).not.toContain('reference_recipes');
    expect(visited).toContain('find_gaps');
  });

  it('closes a deprioritized stage without building options', async () => {
    overrides = { submit_lab: { labOk: false, labReport: 'DEPRIORITIZED: gap now 0.5 ms' } };
    const { seen, visited } = await runWorkflow({ correctnessPolicy: 'bit-exact' });
    expect(visited).not.toContain('stage_ideas');
    expect(seen.find((s) => s.prompt.includes('Close stage'))!.prompt).toContain('Stop reason: deprioritized');
  });

  it('holds a stage to its own iteration budget', async () => {
    overrides = { submit_lab: { stageIterCap: 1 }, submit_measurement: { kept: true, newBestMs: 8, deltaPct: 20 } };
    const { seen } = await runWorkflow({ correctnessPolicy: 'bit-exact' });
    expect(seen.filter((s) => s.tools.includes('submit_choice'))).toHaveLength(1);
    expect(seen.find((s) => s.prompt.includes('Close stage'))!.prompt).toContain('Stop reason: iteration-cap');
  });

  it('asks before the loop when bit-exact locks away most of the gap, and keeps bit-exact if told to', async () => {
    policyLockPct = '62';
    const asked: string[] = [];
    const handler: HumanInputHandler = {
      requestInput: async (question) => {
        asked.push(question);
        return { option: 'keep_bit_exact', params: {} };
      },
    } as HumanInputHandler;

    const { visited, params } = await runWorkflow({ correctnessPolicy: 'bit-exact' }, handler);

    expect(visited).toContain('ask_policy_lock');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('POLICY-LOCK-SUMMARY');
    expect(asked[0]).toContain('62%');
    expect(params.get('correctnessPolicy')).toBe('bit-exact');
    expect(params.get('report')).toBe('CAMPAIGN-REPORT');
  });

  it('rebuilds the queue under a budget when the user allows one for a locked gap', async () => {
    policyLockPct = '62';
    const asked: string[] = [];
    const handler: HumanInputHandler = {
      requestInput: async (question) => {
        asked.push(question);
        return { option: 'budget', params: { pplMaxRelPct: 0.1, kldMax: 0.001 } };
      },
    } as HumanInputHandler;

    const { seen, params } = await runWorkflow({ correctnessPolicy: 'bit-exact' }, handler);

    expect(asked).toHaveLength(1);
    const consolidations = seen.filter((s) => s.prompt.includes('All diagnoses are in'));
    expect(consolidations).toHaveLength(2);
    expect(consolidations[1].prompt).toContain('rebuild the queue under the new policy');
    expect(params.get('correctnessPolicy')).toBe('budget');
    expect(seen.find((s) => s.tools.includes('submit_lab'))!.prompt).toContain('QUALITY BUDGET');
  });

  it('does not ask about a locked gap below the threshold', async () => {
    policyLockPct = '12';
    const { visited } = await runWorkflow({ correctnessPolicy: 'bit-exact' });
    expect(visited).not.toContain('ask_policy_lock');
  });

  it('asks the correctness question only when no policy was given', async () => {
    const asked: string[] = [];
    const handler: HumanInputHandler = {
      requestInput: async (question) => {
        asked.push(question);
        return { option: 'bit_exact', params: {} };
      },
    } as HumanInputHandler;

    const { visited, params } = await runWorkflow({}, handler);

    expect(visited).toContain('ask_correctness');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('FINDINGS-SUMMARY');
    expect(params.get('correctnessPolicy')).toBe('bit-exact');
    expect(params.get('report')).toBe('CAMPAIGN-REPORT');
  });
});
