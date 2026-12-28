import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, test, vi } from 'vitest';

import { runWithSubagentHost, type SubagentHost } from '../../src/lib/subagent-host.js';
import { runWithToolPermissionGate } from '../../src/lib/tool-permissions.js';
import { addGuideline } from '../../src/plugins/builtin/knowledge-base/guidelines.js';
import { resetKnowledgeIndexCache } from '../../src/plugins/builtin/knowledge-base/index.js';
import {
  ADHOC_WORKFLOW_EXAMPLE,
  ADHOC_WORKFLOW_PERSONA_ID,
  buildAdhocWorkflowDocs,
  buildValidatorInstruction,
  containsHumanInTheLoop,
  extractDefinitionFromReport,
  validateAdhocWorkflowDefinition,
  validateTermination,
} from '../../src/services/AdhocWorkflowService.js';
import { ConnectionService } from '../../src/services/ConnectionService.js';
import {
  closeKnowledgeBase,
  configureKnowledgeBase,
  openKnowledgeBase,
  resolveKnowledgeConfig,
  setKnowledgeStoreForTests,
} from '../../src/services/knowledge/index.js';
import { WorkflowService } from '../../src/services/WorkflowService.js';
import type { StateGraphConfig } from '../../src/types/state-machine.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

// Mock the spawn helper and the persona runner (both hoisted above imports)
// so the tool's pipeline can be asserted without a model or a workflow run.
vi.mock('../../src/agents/workflow-spawn.js', () => ({
  spawnWorkflowOnExecutor: vi.fn().mockResolvedValue({ ok: true, output: { __result: 'the report' } }),
}));
vi.mock('../../src/agents/persona-subagent.js', () => ({
  runPersonaSubagent: vi.fn(),
}));

const { spawnWorkflowOnExecutor } = await import('../../src/agents/workflow-spawn.js');
const { runPersonaSubagent } = await import('../../src/agents/persona-subagent.js');
const { createAdhocWorkflowTool, runReport, singleCommandRefusal, validatorSubject } = await import('../../src/agents/adhoc-workflow-tool.js');

const spawnMock = spawnWorkflowOnExecutor as unknown as ReturnType<typeof vi.fn>;
const personaMock = runPersonaSubagent as unknown as ReturnType<typeof vi.fn>;

/** A minimal valid graph: one SimpleTask → End. */
function valid(): StateGraphConfig {
  return {
    name: 'demo',
    version: '1.0.0',
    initialState: 'work',
    states: [
      {
        type: 'SimpleTask',
        name: 'work',
        description: 'do the thing',
        prompt: 'Do the thing.',
        abilities: ['file:read'],
        transitions: [{ name: 'done', target: 'end' }],
      },
      { type: 'End', name: 'end', description: 'finished' },
    ],
  };
}

describe('singleCommandRefusal', () => {
  const shell = { getTool: (name: string) => (name === 'shell_exec' ? { name } : undefined) } as never;
  const oneState = (over: Record<string, unknown>): StateGraphConfig => {
    const config = valid();
    Object.assign(config.states[0], over);
    return config;
  };

  test('refuses one state that runs commands when the caller has a shell', () => {
    expect(singleCommandRefusal(oneState({ abilities: ['shell:exec', 'file:read'] }), shell)).toMatch(/shell_exec yourself/);
    expect(singleCommandRefusal(oneState({
      type: 'Decision', mode: 'auto', decisionProvider: { type: 'harness', tool: 'run_and_report', args: { command: 'ls' } },
    }), shell)).toMatch(/shell_exec yourself/);
  });

  test('lets through a caller without a shell, a state on another connection, and real workflows', () => {
    expect(singleCommandRefusal(oneState({ abilities: ['shell:exec'] }), undefined)).toBeNull();
    expect(singleCommandRefusal(oneState({ abilities: ['shell:exec'], connectionId: 'other' }), shell)).toBeNull();
    expect(singleCommandRefusal(oneState({ abilities: ['file:read'] }), shell)).toBeNull();
    const two = oneState({ abilities: ['shell:exec'] });
    two.states.push({ ...two.states[0], name: 'second' } as never);
    expect(singleCommandRefusal(two, shell)).toBeNull();
  });
});

describe('validateTermination', () => {
  test('accepts a graph whose every path reaches an End', () => {
    expect(validateTermination(valid())).toEqual([]);
  });

  test('flags a non-End state with no outgoing edges as a dead end', () => {
    const config = valid();
    (config.states[0] as { transitions: unknown }).transitions = [];
    const issues = validateTermination(config);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/dead-ends there/);
  });

  test('flags a cycle with no path to an End', () => {
    const config: StateGraphConfig = {
      name: 'loop',
      version: '1.0.0',
      initialState: 'a',
      states: [
        {
          type: 'SimpleTask',
          name: 'a',
          description: '',
          prompt: '',
          abilities: [],
          transitions: [{ name: 'again', target: 'b' }],
        },
        {
          type: 'SimpleTask',
          name: 'b',
          description: '',
          prompt: '',
          abilities: [],
          transitions: [{ name: 'back', target: 'a' }],
        },
        { type: 'End', name: 'end', description: '' },
      ],
    };
    const issues = validateTermination(config);
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatch(/cannot terminate through it/);
    expect(issues[1]).toMatch(/cannot terminate through it/);
  });

  test('flags a workflow with no End state at all', () => {
    const config = valid();
    config.states = config.states.filter((s) => s.type !== 'End');
    const issues = validateTermination(config);
    expect(issues.some((i) => /no End state/.test(i))).toBe(true);
  });

  test('an errorTransition alone is no way out: on success the run stops in that state', () => {
    const config = valid();
    (config.states[0] as { transitions: unknown }).transitions = [];
    (config.states[0] as { errorTransition?: string }).errorTransition = 'end';
    const issues = validateTermination(config);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/no outgoing transitions besides its errorTransition.*dead-ends there/);
  });

  test('a recovery state reached only through an errorTransition is fine when it leads to the End', () => {
    const config = valid();
    (config.states[0] as { errorTransition?: string }).errorTransition = 'recover';
    config.states.push({
      type: 'SimpleTask',
      name: 'recover',
      description: 'report the failure',
      prompt: 'Report ${__error}.',
      abilities: [],
      transitions: [{ name: 'done', target: 'end' }],
    } as never);
    expect(validateTermination(config)).toEqual([]);
  });
});

describe('validateAdhocWorkflowDefinition', () => {
  test('rejects a non-object', () => {
    const r = validateAdhocWorkflowDefinition('nope');
    expect(r.ok).toBe(false);
    expect(r.issues[0]).toMatch(/must be a JSON object/);
  });

  test('rejects a missing states array', () => {
    const r = validateAdhocWorkflowDefinition({ name: 'x', version: '1', initialState: 'a' });
    expect(r.ok).toBe(false);
    expect(r.issues[0]).toMatch(/must have a "states" array/);
  });

  test('backfills a missing state description and accepts', () => {
    const config = valid();
    delete (config.states[0] as { description?: string }).description;
    const r = validateAdhocWorkflowDefinition(config);
    expect(r.ok).toBe(true);
    expect(r.config?.states[0].description).toBe('');
  });

  test('reports an unreachable state', () => {
    const config = valid();
    config.states.push({
      type: 'SimpleTask',
      name: 'orphan',
      description: '',
      prompt: '',
      abilities: [],
      transitions: [{ name: 'x', target: 'end' }],
    });
    const r = validateAdhocWorkflowDefinition(config);
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => /unreachable from the initial state/.test(i))).toBe(true);
  });

  test('reports a dangling transition target', () => {
    const config = valid();
    (config.states[0] as { transitions: unknown }).transitions = [{ name: 'done', target: 'nowhere' }];
    const r = validateAdhocWorkflowDefinition(config);
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => /nowhere/.test(i))).toBe(true);
  });

  test('reports two transitions of one state with the same name', () => {
    const config = valid();
    (config.states[0] as { transitions: unknown }).transitions = [{ name: 'done', target: 'end' }, { name: 'done', target: 'end' }];
    const r = validateAdhocWorkflowDefinition(config);
    expect(r.ok).toBe(false);
    expect(r.issues).toContain("State 'work' has two transitions named 'done'");
  });

  test('warns on an auto Decision whose every transition has a condition', () => {
    const config = valid();
    config.states.unshift({
      type: 'Decision', name: 'route', description: '', mode: 'auto',
      decisionProvider: { type: 'expression', expression: "'x'" },
      transitions: [{ name: 'a', target: 'work', condition: "result === 'a'" }],
    } as never);
    config.initialState = 'route';
    const r = validateAdhocWorkflowDefinition(config);
    expect(r.ok).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/'route' \(auto Decision\) gives every transition a condition/);
    (config.states[0] as { transitions: unknown[] }).transitions.push({ name: 'b', target: 'work' });
    expect(validateAdhocWorkflowDefinition(config).warnings.join(' ')).not.toMatch(/gives every transition/);
  });

  test('warns (does not fail) on a HumanInTheLoop state', () => {
    const config = valid();
    config.states.unshift({
      type: 'HumanInTheLoop',
      name: 'ask',
      description: '',
      prompt: 'Which?',
      options: [{ name: 'yes', label: 'Yes', transition: 'work' }],
    } as never);
    config.initialState = 'ask';
    const r = validateAdhocWorkflowDefinition(config);
    expect(r.ok).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/HumanInTheLoop/);
    expect(containsHumanInTheLoop(config)).toBe(true);
  });
});

describe('extractDefinitionFromReport', () => {
  test('takes the last json fenced block', () => {
    const report = [
      'Here is my analysis.',
      '```json',
      '{"name":"first","states":[]}',
      '```',
      'And the final version:',
      '```json',
      '{"name":"final","states":[]}',
      '```',
    ].join('\n');
    expect(extractDefinitionFromReport(report)?.name).toBe('final');
  });

  test('skips non-json blocks and unparseable json', () => {
    const report = '```ts\nconst x = 1;\n```\n```json\n{not json\n```\n```json\n{"name":"ok","states":[]}\n```';
    expect(extractDefinitionFromReport(report)?.name).toBe('ok');
  });

  test('returns null when there is no definition block', () => {
    expect(extractDefinitionFromReport('I could not fix it.')).toBeNull();
    expect(extractDefinitionFromReport('')).toBeNull();
    expect(extractDefinitionFromReport('Agents are {label, prompt}. {"unclosed": ')).toBeNull();
  });

  test('takes an unfenced definition, the way StepFun wrote it on three runs in a row', () => {
    const definition = { name: 'live', version: '1.0.0', states: [{ name: 'a', prompt: 'say } and { and \\" quoted' }] };
    const report = [
      'Validated "live" ({label, prompt} agents are fine). CHANGED: version.',
      '',
      'FINAL DEFINITION:',
      JSON.stringify(definition, null, 2),
    ].join('\n');
    expect(extractDefinitionFromReport(report)).toEqual(definition);
  });

  test('a fenced definition still wins over a bare one', () => {
    const report = '```json\n{"name":"fenced","states":[]}\n```\nand also {"name":"bare","states":[]}';
    expect(extractDefinitionFromReport(report)?.name).toBe('fenced');
  });
});

describe('buildValidatorInstruction', () => {
  test('embeds the definition and the output contract', () => {
    const config = valid();
    const instruction = buildValidatorInstruction(config, { ok: true, issues: [], warnings: [] }, '/proj');
    expect(instruction).toContain('"name": "demo"');
    expect(instruction).toContain('/proj');
    expect(instruction).toContain('```json');
    expect(instruction).toContain('OUTPUT CONTRACT');
  });

  test('the reference comes first and the output contract last', () => {
    // After the contract, ~25K chars of reference had a live persona write a
    // long review with no json block, and the run was refused.
    const instruction = buildValidatorInstruction(valid(), { ok: true, issues: [], warnings: [] }, '/proj', 'REFERENCE TEXT');
    expect(instruction.indexOf('REFERENCE TEXT')).toBeLessThan(instruction.indexOf('The candidate definition:'));
    expect(instruction.indexOf('The candidate definition:')).toBeLessThan(instruction.indexOf('OUTPUT CONTRACT'));
    expect(instruction.trimEnd().endsWith('No headings, no lists of checks.')).toBe(true);
  });
});

describe('createAdhocWorkflowTool', () => {
  test('is named run_adhoc_workflow', () => {
    expect(createAdhocWorkflowTool().name).toBe('run_adhoc_workflow');
  });

  test('a statically invalid definition never reaches the persona', async () => {
    personaMock.mockClear();
    const tool = createAdhocWorkflowTool({ executor: {} as never });
    const out = JSON.parse(
      (await tool.executor({ definition: { name: 'x', version: '1', initialState: 'a', states: [] } })) as string,
    );
    expect(out.ok).toBe(false);
    expect(out.stage).toBe('static-validation');
    expect(out.issues.join(' ')).toMatch(/End state/);
    expect(personaMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  test('a JSON-string definition is parsed', async () => {
    personaMock.mockResolvedValue({
      ok: true,
      persona: ADHOC_WORKFLOW_PERSONA_ID,
      report: 'Verified.\n```json\n' + JSON.stringify(valid()) + '\n```',
      turns: 1,
    });
    spawnMock.mockClear();
    const tool = createAdhocWorkflowTool({ executor: {} as never });
    const out = JSON.parse((await tool.executor({ definition: JSON.stringify(valid()) })) as string);
    expect(out.ok).toBe(true);
    expect(out.output.validatedBy).toBe(ADHOC_WORKFLOW_PERSONA_ID);
    expect(out.output.__result).toBe('the report');
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  test('a malformed JSON string fails at the parse stage', async () => {
    const tool = createAdhocWorkflowTool({ executor: {} as never });
    const out = JSON.parse((await tool.executor({ definition: '{not json' })) as string);
    expect(out.ok).toBe(false);
    expect(out.stage).toBe('parse');
  });

  test('a HumanInTheLoop definition is refused before the persona runs', async () => {
    personaMock.mockClear();
    const config = valid();
    config.states.unshift({
      type: 'HumanInTheLoop',
      name: 'ask',
      description: '',
      prompt: 'Which?',
      options: [{ name: 'yes', label: 'Yes', transition: 'work' }],
    } as never);
    config.initialState = 'ask';
    const tool = createAdhocWorkflowTool({ executor: {} as never });
    const out = JSON.parse((await tool.executor({ definition: config })) as string);
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/HumanInTheLoop/);
    expect(personaMock).not.toHaveBeenCalled();
  });

  test('a review without a definition means no repairs: it runs as submitted, the review attached', async () => {
    // StepFun, live: "byte-identical apart from the version", and no block.
    // Refusing that refused a definition the validator had called sound.
    personaMock.mockResolvedValue({
      ok: true,
      persona: ADHOC_WORKFLOW_PERSONA_ID,
      report: 'Verified states, edges and abilities. Nothing to change.',
      turns: 1,
    });
    spawnMock.mockClear();
    const tool = createAdhocWorkflowTool({ executor: {} as never });
    const out = JSON.parse((await tool.executor({ definition: valid() })) as string);
    expect(out.ok).toBe(true);
    expect(out.output.validatedBy).toBe(ADHOC_WORKFLOW_PERSONA_ID);
    expect(out.output.validatorNote).toBe(
      'The validator returned no revised definition, so the definition ran as submitted. Its review: ' +
        'Verified states, edges and abilities. Nothing to change.',
    );
    expect(spawnMock.mock.calls[0][1]).toEqual(validateAdhocWorkflowDefinition(valid()).config);
  });

  test('a review opening with REFUSE stops the run', async () => {
    personaMock.mockResolvedValue({
      ok: true,
      persona: ADHOC_WORKFLOW_PERSONA_ID,
      report: '**REFUSE:** the prompt runs `rocm-smi`, which is not installed here.',
      turns: 1,
    });
    spawnMock.mockClear();
    const tool = createAdhocWorkflowTool({ executor: {} as never });
    const out = JSON.parse((await tool.executor({ definition: valid() })) as string);
    expect(out).toMatchObject({ ok: false, stage: 'persona-validation' });
    expect(out.error).toMatch(/refused to run this definition:\n\*\*REFUSE:\*\* the prompt runs `rocm-smi`/);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  test('a persona-returned definition that still fails validation is rejected', async () => {
    const broken = valid();
    (broken.states[0] as { transitions: unknown }).transitions = [];
    personaMock.mockResolvedValue({
      ok: true,
      persona: ADHOC_WORKFLOW_PERSONA_ID,
      report: 'Fixed it.\n```json\n' + JSON.stringify(broken) + '\n```',
      turns: 1,
    });
    const tool = createAdhocWorkflowTool({ executor: {} as never });
    const out = JSON.parse((await tool.executor({ definition: valid() })) as string);
    expect(out.ok).toBe(false);
    expect(out.stage).toBe('persona-validation');
    expect(out.issues.join(' ')).toMatch(/dead-ends/);
  });

  test('when the persona is unavailable the run proceeds on static validation, and says so', async () => {
    personaMock.mockResolvedValue({
      ok: false,
      persona: ADHOC_WORKFLOW_PERSONA_ID,
      error: 'No persona with id',
      turns: 0,
    });
    spawnMock.mockClear();
    const tool = createAdhocWorkflowTool({ executor: {} as never });
    const out = JSON.parse((await tool.executor({ definition: valid() })) as string);
    expect(out.ok).toBe(true);
    expect(out.output.validatedBy).toBe('static-checks');
    expect(out.output.validatorNote).toMatch(/did not complete a review \(No persona with id\)/);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    // The review is bounded by turns and the repeat guard, not by a round cap:
    // a cap at 40 cut off reviews that were still making progress.
    const validatorCall = personaMock.mock.calls.at(-1)![0];
    expect(validatorCall).toMatchObject({ maxTurns: 3 });
    expect(validatorCall).not.toHaveProperty('maxToolRounds');
  });

  test("the run reports to the caller's relay as it is when the tool runs, not when it was built", async () => {
    // A chat builds its tools, then installs its relay: the one taken at build
    // time forwarded nowhere, and a whole workflow run never reached the chat.
    personaMock.mockResolvedValue({ ok: false, persona: ADHOC_WORKFLOW_PERSONA_ID, error: 'unavailable', turns: 0 });
    spawnMock.mockClear();
    let current: { emit(): void } | undefined;
    const tool = createAdhocWorkflowTool({ executor: {} as never, instrumentation: () => current });
    const relay = { emit: () => {} };
    current = relay;
    await tool.executor({ definition: valid() });
    expect(spawnMock.mock.calls[0][3].instrumentation).toBe(relay);
  });

  test('a failed workflow run comes back as {ok:false, stage:"run"}', async () => {
    personaMock.mockResolvedValue({
      ok: true,
      persona: ADHOC_WORKFLOW_PERSONA_ID,
      report: 'Verified.\n```json\n' + JSON.stringify(valid()) + '\n```',
      turns: 1,
    });
    spawnMock.mockResolvedValueOnce({ ok: false, error: 'state blew up' });
    const tool = createAdhocWorkflowTool({ executor: {} as never });
    const out = JSON.parse((await tool.executor({ definition: valid() })) as string);
    expect(out.ok).toBe(false);
    expect(out.stage).toBe('run');
    expect(out.error).toBe('state blew up');
  });
});

describe('a definition that runs code on the host', () => {
  /** valid(), with an auto Decision in front whose provider runs a command. */
  function withCommand(): StateGraphConfig {
    const config = valid();
    config.initialState = 'probe';
    config.states.unshift({
      type: 'Decision', name: 'probe', description: 'check the tree', mode: 'auto',
      decisionProvider: { type: 'executable', command: 'git', args: ['status'] },
      transitions: [{ name: 'go', target: 'work' }],
    } as never);
    return config;
  }
  const shellTool = { name: 'shell_exec', parameters: [], executor: async () => '' };
  const callerWithShell = { getTool: (name: string) => (name === 'shell_exec' ? shellTool : undefined) };
  const noRepairs = { ok: true, persona: ADHOC_WORKFLOW_PERSONA_ID, report: 'Looks fine.', turns: 1 };
  const run = async (definition: StateGraphConfig, executor: unknown) =>
    JSON.parse((await createAdhocWorkflowTool({ executor: executor as never }).executor({ definition })) as string);

  test('is refused for a caller that cannot run shell commands', async () => {
    spawnMock.mockClear();
    personaMock.mockClear();
    const out = await run(withCommand(), {});
    expect(out.ok).toBe(false);
    expect(out.stage).toBe('static-validation');
    expect(out.error).toMatch(/git status.*cannot run shell commands/);
    expect(personaMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  test('cannot turn on trusted expressions for such a caller', async () => {
    spawnMock.mockClear();
    const out = await run({ ...valid(), allowTrustedExpressions: true }, {});
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/trusted JavaScript expressions/);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  test('runs for a caller whose shell the permission settings allow', async () => {
    spawnMock.mockClear();
    personaMock.mockResolvedValue(noRepairs);
    const seen: string[] = [];
    const out = await runWithToolPermissionGate(async (call) => {
      seen.push(String(call.arguments.command));
      return { allowed: true };
    }, () => run(withCommand(), callerWithShell));
    expect(out.ok).toBe(true);
    expect(seen).toEqual(['git status']);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  test('is refused when the permission settings deny the command', async () => {
    spawnMock.mockClear();
    const out = await runWithToolPermissionGate(
      async () => ({ allowed: false, reason: 'This pack blocks shell execution.' }),
      () => run(withCommand(), callerWithShell),
    );
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/refuse .*git status.*blocks shell execution/);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  test('is refused when the validator\'s repair adds it', async () => {
    spawnMock.mockClear();
    personaMock.mockResolvedValue({ ...noRepairs, report: 'Fixed.\n```json\n' + JSON.stringify(withCommand()) + '\n```' });
    const out = await run(valid(), {});
    expect(out.ok).toBe(false);
    expect(out.stage).toBe('persona-validation');
    expect(out.error).toMatch(/repaired definition cannot run/);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe('the validator is briefed like any persona run', () => {
  function benchmarkWorkflow(): StateGraphConfig {
    const config = valid();
    config.name = 'bench';
    (config.states[0] as { prompt: string }).prompt = 'Run llama-bench on the model and write the benchmark table.';
    return config;
  }
  const verified = { ok: true, persona: ADHOC_WORKFLOW_PERSONA_ID, report: 'Verified.', turns: 1 };

  test('names what each state is told to do, not the format reference', () => {
    const subject = validatorSubject(benchmarkWorkflow());
    expect(subject).toBe(
      'Review and repair an ad-hoc workflow definition before it runs: "bench".\n' +
        '- work (SimpleTask): do the thing Run llama-bench on the model and write the benchmark table.\n' +
        '- end (End): finished',
    );
  });

  test('gets the guidelines that fit the workflow, ahead of its output contract', async () => {
    // From the test environment, never `{}`: an empty one falls back to the real engine and database.
    configureKnowledgeBase(resolveKnowledgeConfig({}, process.env));
    setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
    resetKnowledgeIndexCache();
    try {
      const { kb } = await openKnowledgeBase();
      await addGuideline(kb!, {
        title: 'Standard benchmark matrix',
        guideline: 'Run llama-bench with the standard matrix and report every deviation.',
        appliesTo: ['llama-bench', 'benchmark', 'workflow'],
        scope: 'global',
      });
      personaMock.mockReset();
      personaMock.mockResolvedValue(verified);
      const host: SubagentHost = {
        emit: () => {},
        askModel: vi.fn(async (system: string) => (system.includes('search keywords') ? 'llama-bench, benchmark, workflow' : '1')),
      };
      const tool = createAdhocWorkflowTool({ executor: {} as never });
      await runWithSubagentHost(host, () => tool.executor({ definition: benchmarkWorkflow() }));
      const options = personaMock.mock.calls.at(-1)![0];
      expect(options.instruction).toContain('## Guidelines for this assignment');
      expect(options.instruction).toContain('Standard benchmark matrix');
      expect(options.instruction.indexOf('Standard benchmark matrix')).toBeLessThan(options.instruction.indexOf('OUTPUT CONTRACT'));
      expect(options.instruction.trimEnd().endsWith('No headings, no lists of checks.')).toBe(true);
      expect(options.guidelinesNote).toMatchObject({ message: expect.stringMatching(/^Added 1 guideline from the knowledge base/) });
      // Chosen from the workflow's own words: the model was shown the subject, not the reference.
      const asked = (host.askModel as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(asked).toBe(validatorSubject(benchmarkWorkflow()));
    } finally {
      await closeKnowledgeBase();
      setKnowledgeStoreForTests(null);
    }
  });

  test('a base that cannot be opened leaves the instruction as it was', async () => {
    configureKnowledgeBase(resolveKnowledgeConfig({}, { ...process.env, SYNDATIS_KB_DISABLED: '1' }));
    try {
      personaMock.mockReset();
      personaMock.mockResolvedValue(verified);
      const tool = createAdhocWorkflowTool({ executor: {} as never });
      await tool.executor({ definition: benchmarkWorkflow() });
      const options = personaMock.mock.calls.at(-1)![0];
      expect(options.instruction).not.toContain('## Guidelines for this assignment');
      expect(options.instruction).not.toContain('## Relevant knowledge');
      expect(options).not.toHaveProperty('guidelinesNote');
      expect(options.instruction.trimEnd().endsWith('No headings, no lists of checks.')).toBe(true);
    } finally {
      configureKnowledgeBase(resolveKnowledgeConfig({}, process.env));
    }
  });
});

/**
 * A definition a chat once sent ("Decode
 * Optimization and Profiling Plan"), prompts cut. It got back a bare
 * "does not match StateGraphConfig schema" plus a dead end that was the
 * validator's own bug, and never learned what it had written wrong.
 */
function chatAttempt(): Record<string, unknown> {
  return {
    name: 'decode-opt-wave1',
    version: 1,
    initialState: 'wave1',
    inputParameters: [],
    states: [
      {
        name: 'wave1',
        type: 'ParallelSubagents',
        description: 'Build master while researching decode paths',
        agents: [
          { persona: 'simplecoder', instruction: 'BUILD-ONLY TASK.' },
          { persona: 'researcher', instruction: 'READ-ONLY RESEARCH.' },
        ],
        targetState: 'done',
      },
      { name: 'done', type: 'End', outputParams: { build: 'wave1.build', vllm: 'wave1.vllm' } },
    ],
  };
}

describe('what a model gets wrong, named', () => {
  test("the chat's own attempt: each mistake by name, and no dead end that is not one", () => {
    const text = validateAdhocWorkflowDefinition(chatAttempt()).issues.join('\n');
    expect(text).toMatch(/agents #1, #2 name a persona and an instruction.*call run_subagents/);
    expect(text).toMatch(/"outputParams" is a list of parameter names such as \["report"\], not a map\./);
    expect(text).not.toMatch(/does not match StateGraphConfig schema/);
    expect(text).not.toMatch(/unreachable|dead-ends|no path/);
  });

  test('a typeless state with a prompt and transitions runs as a SimpleTask, and says so (two chats took the crash for SimpleTask being broken)', async () => {
    // Verbatim the probe the PHP audit chat ran twice before recording "SimpleTask fails".
    const probe = {
      initialState: 'a', name: 'probe-simpletask', version: '1.0.0',
      states: [
        { description: 'Trivial SimpleTask with a transitions array', name: 'a', prompt: "Say the single word OK, then take the transition named 'go'.",
          transitions: [{ description: 'move on', name: 'go', target: 'end' }] },
        { description: 'done', name: 'end', type: 'End' },
      ],
    };
    const note = "State 'a' had no \"type\"; it has a prompt and transitions, so it ran as a SimpleTask.";
    const checked = validateAdhocWorkflowDefinition(probe);
    expect(checked.issues).toEqual([]);
    expect(checked.config?.states[0].type).toBe('SimpleTask');
    expect(checked.warnings).toEqual([note]);

    personaMock.mockResolvedValue({ ok: true, persona: ADHOC_WORKFLOW_PERSONA_ID, report: 'Looks sound.', turns: 1 });
    const out = JSON.parse((await createAdhocWorkflowTool({ executor: {} as never }).executor({ definition: probe })) as string);
    expect(out.ok).toBe(true);
    expect(out.output.warnings).toEqual([note]);
  });

  test("the run's box is titled with what the workflow does: its description, else the call's, else its name", async () => {
    const { runWithCallDescription } = await import('../../src/lib/call-description.js');
    personaMock.mockResolvedValue({ ok: true, persona: ADHOC_WORKFLOW_PERSONA_ID, report: 'Looks sound.', turns: 1 });
    const tool = createAdhocWorkflowTool({ executor: {} as never });
    const titleOf = async (definition: StateGraphConfig, callDescription?: string) => {
      personaMock.mockClear();
      await runWithCallDescription(callDescription, () => tool.executor({ definition }));
      return personaMock.mock.calls[0][0].description;
    };
    expect(await titleOf({ ...valid(), description: 'Fetch the remote branch and diff it' }, 'Inspect the writeback')).toBe('Fetch the remote branch and diff it');
    expect(await titleOf(valid(), 'Inspect the writeback')).toBe('Inspect the writeback');
    expect(await titleOf(valid())).toBe('Workflow "demo"');
  });

  test('a typeless state that could be another type is refused by name, not as an internal error', async () => {
    const def = valid();
    const work = def.states[0] as unknown as Record<string, unknown>;
    delete work.type;
    work.targetState = 'end';
    const out = JSON.parse((await createAdhocWorkflowTool({ executor: {} as never }).executor({ definition: def })) as string);
    expect(out.stage).toBe('static-validation');
    expect(out.issues).toEqual([
      "State 'work' has no \"type\": it is one of SimpleTask, Foreach, Decision, HumanInTheLoop, Operation, Subagent, ParallelSubagents, End; one with a prompt and transitions is \"SimpleTask\"",
    ]);
  });

  test('a state that is not an object is named by its index', () => {
    expect(validateAdhocWorkflowDefinition({ ...valid(), states: [null, ...valid().states] }).issues).toEqual([
      'states[0] must be a state object, not null.',
    ]);
  });

  test('a ParallelSubagents state exits through its targetState', () => {
    expect(validateAdhocWorkflowDefinition(ADHOC_WORKFLOW_EXAMPLE).issues).toEqual([]);
  });

  test('every shipped run-once workflow passes the ad-hoc checks', () => {
    const dir = new URL('../../workflows/', import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const config = JSON.parse(readFileSync(new URL(file, dir), 'utf8'));
      // An iterative workflow is one pass per chat message, with no End.
      if (config.iterative) continue;
      expect({ file, issues: validateAdhocWorkflowDefinition(config).issues }).toEqual({ file, issues: [] });
    }
  });

  test('a numeric version is accepted; elsewhere the field is named', () => {
    expect(validateAdhocWorkflowDefinition({ ...valid(), version: 1 }).issues).toEqual([]);
    expect(WorkflowService.validate({ ...valid(), version: 1 as unknown as string }).issues).toEqual([
      'Workflow "version" must be a string such as "1.0.0", not the number 1',
    ]);
  });

  test('a transition with its target under another name is no edge, and says why', () => {
    const def = valid();
    (def.states[0] as unknown as { transitions: unknown[] }).transitions = [{ to: 'end' }];
    const issues = validateAdhocWorkflowDefinition(def).issues;
    expect(issues).toContain(
      "State 'work' (SimpleTask) transition #1 has no \"target\" (it says \"to\": \"end\" — the field is \"target\"). A transition is {name, target, description?, condition?}.",
    );
    expect(issues.join('\n')).toMatch(/transition #1 has no "name"/);
  });

  test('tool names given as abilities are flagged', () => {
    const def = valid();
    (def.states[0] as unknown as { abilities: string[] }).abilities = ['fs_read', 'file:search'];
    expect(validateAdhocWorkflowDefinition(def).issues.join('\n')).toMatch(/lists "fs_read" as abilities; those look like tool names/);
  });

  test('a field normalisation would backfill is named, not run as a no-op', () => {
    const def = {
      name: 'loop',
      version: '1.0.0',
      initialState: 'each',
      states: [
        { type: 'Foreach', name: 'each', description: '', repeatTransition: 'work', finishTransition: 'end' },
        { ...valid().states[0], transitions: [{ name: 'next', target: 'each' }] },
        { type: 'End', name: 'end', description: '' },
      ],
    };
    const text = validateAdhocWorkflowDefinition(def).issues.join('\n');
    expect(text).toMatch(/State 'each' \(Foreach\) has no "collectionProvider"/);
    expect(text).toMatch(/State 'each' \(Foreach\) has no "iteratorParam"/);
  });

  test('two agents writing one outputKey', () => {
    const def = structuredClone(ADHOC_WORKFLOW_EXAMPLE) as unknown as { states: Array<{ agents?: Array<{ outputKey: string }> }> };
    def.states[0].agents![1].outputKey = 'codeFindings';
    expect(validateAdhocWorkflowDefinition(def).issues.join('\n')).toMatch(/agent #2 writes outputKey "codeFindings" like agent #1/);
  });
});

describe('the showWorkflowDocs action', () => {
  test('returns the documentation and runs nothing', async () => {
    personaMock.mockClear();
    spawnMock.mockClear();
    vi.spyOn(ConnectionService, 'listConnections').mockResolvedValueOnce([
      { id: 'glm', name: 'GLM 5.3', provider: 'openai-compatible', model: 'glm-5.3', apiKey: 'secret' } as never,
    ]);
    vi.spyOn(WorkflowService, 'listWorkflows').mockResolvedValueOnce([
      { id: 'research-council', config: { ...valid(), description: 'A read-only research council. More text.' } },
    ]);
    const docs = (await createAdhocWorkflowTool().executor({ action: 'showWorkflowDocs' })) as string;
    expect(docs).toMatch(/^# Writing a workflow for run_adhoc_workflow/);
    expect(docs).toContain('- glm — GLM 5.3 (openai-compatible glm-5.3)');
    expect(docs).not.toContain('secret');
    expect(docs).toContain('- research-council — A read-only research council.');
    expect(docs).toContain('- ParallelSubagents — run several agents AT ONCE');
    expect(docs).toContain('== ABILITIES ==');
    expect(docs).toContain('**file:read**');
    expect(personaMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  test('its worked example is the one that validates', () => {
    const docs = buildAdhocWorkflowDocs();
    const example = JSON.parse(/```json\n([\s\S]+?)\n```/.exec(docs)![1]);
    expect(example).toEqual(ADHOC_WORKFLOW_EXAMPLE);
  });

  test('a refusal points at it, and so does a missing definition', async () => {
    const tool = createAdhocWorkflowTool({ executor: {} as never });
    const refused = JSON.parse((await tool.executor({ definition: chatAttempt() })) as string);
    expect(refused.error).toMatch(/action "showWorkflowDocs"/);
    const missing = JSON.parse((await tool.executor({})) as string);
    expect(missing).toMatchObject({ ok: false, stage: 'parse' });
    expect(missing.error).toMatch(/`definition` is required.*showWorkflowDocs/);
    const unknown = JSON.parse((await tool.executor({ action: 'docs' })) as string);
    expect(unknown.error).toMatch(/Unknown action 'docs'/);
  });

  test('the validator persona gets the same reference', async () => {
    personaMock.mockReset();
    personaMock.mockResolvedValue({ ok: false, persona: ADHOC_WORKFLOW_PERSONA_ID, error: 'unavailable', turns: 0 });
    await createAdhocWorkflowTool({ executor: {} as never }).executor({ definition: valid() });
    const instruction = personaMock.mock.calls[0][0].instruction as string;
    expect(instruction).toContain('The workflow format reference');
    expect(instruction).toContain('== STATE TYPES ==');
  });
});

describe('what a run hands back', () => {
  test("the End state's outputParams, one section each", () => {
    const params = {
      prompt: 'internal',
      codeFindings: 'in src/a.ts',
      __output: { report: 'The report.', codeFindings: 'in src/a.ts', counts: { files: 2 } },
      __successMessage: 'Surveyed.',
    };
    expect(runReport({ __result: JSON.stringify(params) })).toBe(
      'Surveyed.\n\n## report\n\nThe report.\n\n## codeFindings\n\nin src/a.ts\n\n## counts\n\n{\n  "files": 2\n}',
    );
  });

  test('without outputParams, every parameter as before', () => {
    expect(runReport({ __result: '{"a":1}' })).toBe('{"a":1}');
    expect(runReport({ __result: 'plain text' })).toBe('plain text');
    expect(runReport({ x: 1 })).toBe('{\n  "x": 1\n}');
  });
});
