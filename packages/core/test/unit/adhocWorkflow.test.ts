import { describe, expect, test, vi } from 'vitest';

import {
  ADHOC_WORKFLOW_PERSONA_ID,
  buildValidatorInstruction,
  containsHumanInTheLoop,
  extractDefinitionFromReport,
  validateAdhocWorkflowDefinition,
  validateTermination,
} from '../../src/services/AdhocWorkflowService.js';
import type { StateGraphConfig } from '../../src/types/state-machine.js';

// Mock the spawn helper and the persona runner (both hoisted above imports)
// so the tool's pipeline can be asserted without a model or a workflow run.
vi.mock('../../src/agents/workflow-spawn.js', () => ({
  spawnWorkflowOnExecutor: vi.fn().mockResolvedValue({ ok: true, output: { __result: 'the report' } }),
}));
vi.mock('../../src/agents/persona-subagent.js', () => ({
  runPersonaSubagent: vi.fn(),
  workflowCanWrite: vi.fn(() => false),
}));

const { spawnWorkflowOnExecutor } = await import('../../src/agents/workflow-spawn.js');
const { runPersonaSubagent } = await import('../../src/agents/persona-subagent.js');
const { createAdhocWorkflowTool } = await import('../../src/agents/adhoc-workflow-tool.js');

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

  test('an errorTransition counts as a path to the End', () => {
    const config = valid();
    (config.states[0] as { transitions: unknown }).transitions = [];
    (config.states[0] as { errorTransition?: string }).errorTransition = 'end';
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

  test('a persona report without a definition block fails at persona-validation', async () => {
    personaMock.mockResolvedValue({
      ok: true,
      persona: ADHOC_WORKFLOW_PERSONA_ID,
      report: 'I could not validate this.',
      turns: 1,
    });
    const tool = createAdhocWorkflowTool({ executor: {} as never });
    const out = JSON.parse((await tool.executor({ definition: valid() })) as string);
    expect(out.ok).toBe(false);
    expect(out.stage).toBe('persona-validation');
    expect(out.error).toMatch(/did not return a final definition/);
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
    expect(out.output.validatorNote).toMatch(/unavailable/);
    expect(spawnMock).toHaveBeenCalledTimes(1);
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
