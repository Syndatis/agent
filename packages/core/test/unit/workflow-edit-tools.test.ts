import { describe, expect, test } from 'vitest';

import { buildWorkflowEditorSystemPrompt, danglingFixPrompt, formatAbilityCatalogue, runWithAutoValidation } from '../../src/services/WorkflowEditorPrompt';
import {
  VIEW_FUNCTIONS,
  addState,
  addTransition,
  buildGraphDot,
  buildGraphOutline,
  deleteState,
  findDanglingStates,
  getOutgoingEdges,
  normalizeStateGraphConfig,
  updateState,
  setErrorTransition,
  setInputParameters,
  setOutputParameters,
  setWorkflowMetadata,
  updateTransition,
} from '../../src/services/WorkflowEditTools';
import type { StateGraphConfig } from '../../src/types/state-machine';

const baseConfig = (): StateGraphConfig => ({
  name: 'test',
  description: 'd',
  version: '1.0.0',
  initialState: 'start',
  states: [
    {
      type: 'SimpleTask',
      name: 'start',
      description: '',
      prompt: 'hi',
      abilities: [],
      transitions: [{ name: 'go', target: 'middle', description: '' }],
    } as any,
    {
      type: 'SimpleTask',
      name: 'middle',
      description: '',
      prompt: 'mid',
      abilities: [],
      transitions: [{ name: 'finish', target: 'theEnd', description: '' }],
    } as any,
    {
      type: 'End',
      name: 'theEnd',
      description: '',
    } as any,
  ],
});

describe('findDanglingStates', () => {
  test('all states reachable → empty', () => {
    expect(findDanglingStates(baseConfig())).toEqual([]);
  });

  test('orphan state appears in result', () => {
    const c = baseConfig();
    c.states.push({
      type: 'SimpleTask',
      name: 'orphan',
      description: '',
      prompt: 'lonely',
      abilities: [],
      transitions: [],
    } as any);
    expect(findDanglingStates(c)).toEqual(['orphan']);
  });

  test('chain of orphans all reported', () => {
    const c = baseConfig();
    c.states.push(
      {
        type: 'SimpleTask',
        name: 'orphan1',
        description: '',
        prompt: 'a',
        abilities: [],
        transitions: [{ name: 'go', target: 'orphan2', description: '' }],
      } as any,
      {
        type: 'SimpleTask',
        name: 'orphan2',
        description: '',
        prompt: 'b',
        abilities: [],
        transitions: [],
      } as any,
    );
    expect(findDanglingStates(c).sort()).toEqual(['orphan1', 'orphan2']);
  });

  test('foreach repeat/finish targets count as edges', () => {
    const c: StateGraphConfig = {
      name: 't',
      description: '',
      version: '1.0.0',
      initialState: 'loop',
      states: [
        {
          type: 'Foreach',
          name: 'loop',
          description: '',
          collectionProvider: { type: 'expression', expression: '[]' },
          iteratorParam: 'item',
          repeatTransition: 'body',
          finishTransition: 'theEnd',
        } as any,
        {
          type: 'SimpleTask',
          name: 'body',
          description: '',
          prompt: 'work',
          abilities: [],
          transitions: [{ name: 'back', target: 'loop', description: '' }],
        } as any,
        { type: 'End', name: 'theEnd', description: '' } as any,
      ],
    };
    expect(findDanglingStates(c)).toEqual([]);
  });

  test('HumanInTheLoop options count as edges', () => {
    const c: StateGraphConfig = {
      name: 't',
      description: '',
      version: '1.0.0',
      initialState: 'ask',
      states: [
        {
          type: 'HumanInTheLoop',
          name: 'ask',
          description: '',
          prompt: 'pick',
          options: [
            { name: 'yes', label: 'Yes', transition: 'theEnd' },
            { name: 'no', label: 'No', transition: 'rejected' },
          ],
        } as any,
        { type: 'End', name: 'theEnd', description: '' } as any,
        { type: 'End', name: 'rejected', description: '' } as any,
      ],
    };
    expect(findDanglingStates(c)).toEqual([]);
  });

  test('Operation/Subagent targetState counts as edge', () => {
    const c: StateGraphConfig = {
      name: 't',
      description: '',
      version: '1.0.0',
      initialState: 'op',
      states: [
        {
          type: 'Operation',
          name: 'op',
          description: '',
          prompt: 'run',
          requiredTransition: 'done',
          requiredParams: [],
          targetState: 'theEnd',
        } as any,
        { type: 'End', name: 'theEnd', description: '' } as any,
      ],
    };
    expect(findDanglingStates(c)).toEqual([]);
  });

  test('a ParallelSubagents state exits through its targetState — renamed and deleted with it', () => {
    // Missing from every hand-written list, it read as a dead end: the ad-hoc
    // validator refused any definition using it.
    const c: StateGraphConfig = {
      name: 't',
      description: '',
      version: '1.0.0',
      initialState: 'explore',
      states: [
        {
          type: 'ParallelSubagents',
          name: 'explore',
          description: '',
          agents: [{ label: 'a', prompt: 'look', outputKey: 'found' }],
          targetState: 'theEnd',
        },
        { type: 'End', name: 'theEnd', description: '' } as any,
      ],
    };
    expect(findDanglingStates(c)).toEqual([]);
    expect(getOutgoingEdges(c.states[0])).toEqual([{ target: 'theEnd', label: 'complete', source: 'targetState' }]);
    const renamed = updateState(c, { name: 'theEnd', updates: { name: 'finish' } }).config;
    expect((renamed.states[0] as { targetState: string }).targetState).toBe('finish');
    const deleted = deleteState(c, { name: 'theEnd' }).config;
    expect((deleted.states[0] as { targetState: string }).targetState).toBe('');
    deleted.states.push({ type: 'End', name: 'again', description: '' } as any);
    const added = addTransition(deleted, { fromState: 'explore', transition: { name: 'complete', target: 'again' } as never });
    expect(added.success).toBe(true);
    expect((added.config.states[0] as { targetState: string }).targetState).toBe('again');
  });

  test('a numeric version is read as the string it means', () => {
    expect(normalizeStateGraphConfig({ ...baseConfig(), version: 1 as unknown as string }).version).toBe('1');
  });

  test('errorTransition counts as edge', () => {
    const c = baseConfig();
    c.states.push({
      type: 'SimpleTask',
      name: 'recovery',
      description: '',
      prompt: 'r',
      abilities: [],
      transitions: [],
    } as any);
    (c.states[0] as any).errorTransition = 'recovery';
    expect(findDanglingStates(c)).toEqual([]);
  });
});

describe('buildGraphOutline', () => {
  test('produces compact name/type/edge view', () => {
    const out = buildGraphOutline(baseConfig());
    expect(out.name).toBe('test');
    expect(out.initialState).toBe('start');
    expect(out.states).toEqual([
      { name: 'start', type: 'SimpleTask', isInitial: true, isTerminal: false },
      { name: 'middle', type: 'SimpleTask', isInitial: false, isTerminal: false },
      { name: 'theEnd', type: 'End', isInitial: false, isTerminal: true },
    ]);
    expect(out.edges).toEqual([
      { from: 'start', to: 'middle', label: 'go' },
      { from: 'middle', to: 'theEnd', label: 'finish' },
    ]);
  });
});

describe('setInputParameters / setOutputParameters', () => {
  test('sets a valid input parameter list', () => {
    const result = setInputParameters(baseConfig(), {
      parameters: [
        { name: 'projectFolder', type: 'string', description: 'Path to project', required: true },
        { name: 'budget', type: 'number', defaultValue: 100 },
      ] as any,
    });
    expect(result.success).toBe(true);
    expect(result.config.inputParameters).toEqual([
      { name: 'projectFolder', type: 'string', description: 'Path to project', required: true },
      { name: 'budget', type: 'number', defaultValue: 100 },
    ]);
  });

  test('rejects missing name', () => {
    const result = setInputParameters(baseConfig(), {
      parameters: [{ type: 'string' }] as any,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/name is required/);
  });

  test('rejects unknown type', () => {
    const result = setInputParameters(baseConfig(), {
      parameters: [{ name: 'x', type: 'datetime' }] as any,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/type must be/);
  });

  test('rejects duplicate names', () => {
    const result = setInputParameters(baseConfig(), {
      parameters: [
        { name: 'x', type: 'string' },
        { name: 'x', type: 'number' },
      ] as any,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Duplicate/);
  });

  test('empty array clears declarations', () => {
    const seeded = setInputParameters(baseConfig(), {
      parameters: [{ name: 'a', type: 'string' }] as any,
    }).config;
    const cleared = setInputParameters(seeded, { parameters: [] });
    expect(cleared.success).toBe(true);
    expect(cleared.config.inputParameters).toEqual([]);
  });

  test('setOutputParameters mirrors the input variant', () => {
    const result = setOutputParameters(baseConfig(), {
      parameters: [{ name: 'summary', type: 'string', multiline: true }] as any,
    });
    expect(result.success).toBe(true);
    expect(result.config.outputParameters).toEqual([
      { name: 'summary', type: 'string', multiline: true },
    ]);
  });

  test('setWorkflowMetadata accepts the same fields', () => {
    const result = setWorkflowMetadata(baseConfig(), {
      inputParameters: [{ name: 'x', type: 'string' }],
      outputParameters: [{ name: 'y', type: 'number' }],
    } as any);
    expect(result.success).toBe(true);
    expect(result.config.inputParameters).toEqual([{ name: 'x', type: 'string' }]);
    expect(result.config.outputParameters).toEqual([{ name: 'y', type: 'number' }]);
  });
});

describe('buildGraphDot', () => {
  test('emits a valid digraph with nodes and edges', () => {
    const dot = buildGraphDot(baseConfig());
    expect(dot.startsWith('digraph ')).toBe(true);
    expect(dot).toContain('"start"');
    expect(dot).toContain('"middle"');
    expect(dot).toContain('"theEnd"');
    expect(dot).toContain('"start" -> "middle" [label="go"');
    expect(dot).toContain('"middle" -> "theEnd" [label="finish"');
    expect(dot.trimEnd().endsWith('}')).toBe(true);
  });

  test('marks the initial state with bold border (penwidth=3)', () => {
    const dot = buildGraphDot(baseConfig());
    const initialLine = dot.split('\n').find((l) => l.startsWith('  "start"')) ?? '';
    expect(initialLine).toContain('penwidth=3');
    const otherLine = dot.split('\n').find((l) => l.startsWith('  "middle"')) ?? '';
    expect(otherLine).toContain('penwidth=1');
  });

  test('error transitions render as dashed red edges', () => {
    const c = baseConfig();
    c.states.push({
      type: 'SimpleTask',
      name: 'recovery',
      description: '',
      prompt: 'r',
      abilities: [],
      transitions: [],
    } as any);
    (c.states[0] as any).errorTransition = 'recovery';
    const dot = buildGraphDot(c);
    expect(dot).toMatch(/"start" -> "recovery" \[label="error", style=dashed, color="#e53e3e"\]/);
  });
});

describe('VIEW_FUNCTIONS', () => {
  test('view_graph_outline returns JSON', () => {
    const json = VIEW_FUNCTIONS.view_graph_outline(baseConfig(), {});
    const parsed = JSON.parse(json);
    expect(parsed.name).toBe('test');
    expect(parsed.edges).toHaveLength(2);
  });

  test('view_state returns full state JSON', () => {
    const json = VIEW_FUNCTIONS.view_state(baseConfig(), { name: 'middle' });
    const parsed = JSON.parse(json);
    expect(parsed.name).toBe('middle');
    expect(parsed.transitions).toHaveLength(1);
  });

  test('view_state on missing returns error', () => {
    const json = VIEW_FUNCTIONS.view_state(baseConfig(), { name: 'nope' });
    expect(JSON.parse(json)).toMatchObject({ error: expect.stringContaining('not found') });
  });

  test('view_transition returns single transition', () => {
    const json = VIEW_FUNCTIONS.view_transition(baseConfig(), {
      fromState: 'start',
      transitionName: 'go',
    });
    const parsed = JSON.parse(json);
    expect(parsed).toMatchObject({ name: 'go', target: 'middle' });
  });

  test('view_transition on missing returns error', () => {
    const json = VIEW_FUNCTIONS.view_transition(baseConfig(), {
      fromState: 'start',
      transitionName: 'nope',
    });
    expect(JSON.parse(json)).toMatchObject({ error: expect.stringContaining('not found') });
  });
});

describe('setErrorTransition', () => {
  test('sets errorTransition on a state when target exists', () => {
    const r = setErrorTransition(baseConfig(), { fromState: 'start', target: 'theEnd' });
    expect(r.success).toBe(true);
    const start = r.config.states.find((s) => s.name === 'start') as any;
    expect(start.errorTransition).toBe('theEnd');
  });

  test('rejects a non-existent target', () => {
    const r = setErrorTransition(baseConfig(), { fromState: 'start', target: 'ghost' });
    expect(r.success).toBe(false);
    expect(r.error).toContain('does not exist');
  });

  test('empty target clears the errorTransition', () => {
    const withErr = setErrorTransition(baseConfig(), { fromState: 'start', target: 'theEnd' }).config;
    const cleared = setErrorTransition(withErr, { fromState: 'start', target: '' });
    expect(cleared.success).toBe(true);
    const start = cleared.config.states.find((s) => s.name === 'start') as any;
    expect(start.errorTransition).toBeUndefined();
  });

  test('rejects an unknown source state', () => {
    const r = setErrorTransition(baseConfig(), { fromState: 'nope', target: 'theEnd' });
    expect(r.success).toBe(false);
    expect(r.error).toContain('not found');
  });
});

describe('addTransition record field', () => {
  test('persists the record field (previously dropped)', () => {
    const r = addTransition(baseConfig(), {
      fromState: 'middle',
      transition: {
        name: 'capture',
        target: 'theEnd',
        record: { conversationId: 'goals', role: 'user' },
      } as any,
    });
    expect(r.success).toBe(true);
    const middle = r.config.states.find((s) => s.name === 'middle') as any;
    const t = middle.transitions.find((tt: any) => tt.name === 'capture');
    expect(t.record).toEqual({ conversationId: 'goals', role: 'user' });
  });
});

describe('setWorkflowMetadata delegates', () => {
  test('accepts and stores the delegates whitelist', () => {
    const r = setWorkflowMetadata(baseConfig(), { delegates: ['file-researcher', 'summariser'] } as any);
    expect(r.success).toBe(true);
    expect(r.config.delegates).toEqual(['file-researcher', 'summariser']);
  });
});

describe('buildWorkflowEditorSystemPrompt', () => {
  test('renders with no leftover {{PLACEHOLDER}} tokens and includes the ability catalogue', () => {
    const prompt = buildWorkflowEditorSystemPrompt({
      draft: baseConfig(),
      validation: { isValid: true, issues: [] },
      harnessCatalogue: '(none)',
      abilityCatalogue: formatAbilityCatalogue(),
      reachabilityNote: '(ok)',
    });
    expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
    // Curated built-in abilities the editor model must know about.
    expect(prompt).toContain('file:edit');
    expect(prompt).toContain('shell:exec');
    expect(prompt).toContain('set_error_transition');
    // The corrected trusted-expression guidance must be present.
    expect(prompt).toContain('WITHOUT trusted');
  });
});

describe('parameter types', () => {
  test('a projectDirectory input is accepted, as the schema and the shipped workflows declare it', () => {
    const r = setInputParameters(baseConfig(), {
      parameters: [{ name: 'projectFolder', type: 'projectDirectory', required: true }],
    });
    expect(r.success).toBe(true);
    expect(r.config.inputParameters).toEqual([{ name: 'projectFolder', type: 'projectDirectory', required: true }]);
  });

  test('an enum is kept, and a bad one refused', () => {
    const r = setInputParameters(baseConfig(), {
      parameters: [{ name: 'level', type: 'string', enum: ['low', 'high'] } as any],
    });
    expect(r.success).toBe(true);
    expect(r.config.inputParameters?.[0].enum).toEqual(['low', 'high']);
    expect(setInputParameters(baseConfig(), { parameters: [{ name: 'x', type: 'string', enum: [{}] } as any] }).success).toBe(false);
  });
});

describe('setWorkflowMetadata takes only workflow-level fields', () => {
  test('states and initialState are refused, and the draft stays editable', () => {
    const r = setWorkflowMetadata(baseConfig(), { states: 'oops', initialState: 'nowhere' } as any);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/cannot set "states", "initialState"/);
    expect(r.config.states).toHaveLength(3);
    expect(addState(r.config, { state: { type: 'End', name: 'other', description: '' } as any }).success).toBe(true);
  });

  test('parameter arrays go through the same validation as set_input_parameters', () => {
    const r = setWorkflowMetadata(baseConfig(), { inputParameters: [{ name: 'x', type: 'bogus' }] } as any);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/inputParameters: .*type must be one of/);
  });

  test('iterative workflow fields can be set', () => {
    const r = setWorkflowMetadata(baseConfig(), { iterative: true, persistentMemory: { scope: 'workflow' } } as any);
    expect(r.success).toBe(true);
    expect(r.config.iterative).toBe(true);
  });
});

describe('blank names and targets', () => {
  test('a state cannot be renamed to a blank name', () => {
    const r = updateState(baseConfig(), { name: 'middle', updates: { name: '  ' } as any });
    expect(r.success).toBe(false);
    expect(r.config.states.find((s) => s.name === 'middle')).toBeDefined();
  });

  test('update_transition refuses a blank target and a name another transition has', () => {
    const c = baseConfig();
    (c.states[0] as any).transitions.push({ name: 'skip', target: 'theEnd' });
    const blank = updateTransition(c, { fromState: 'start', transitionName: 'go', updates: { target: '' } });
    expect(blank.success).toBe(false);
    expect(blank.error).toMatch(/cannot be blank/);
    const dup = updateTransition(c, { fromState: 'start', transitionName: 'go', updates: { name: 'skip' } });
    expect(dup.success).toBe(false);
    expect(dup.error).toMatch(/already exists/);
  });

  test('add_transition on a HumanInTheLoop state takes the option target as `transition`', () => {
    const c = baseConfig();
    c.states.push({ type: 'HumanInTheLoop', name: 'ask', description: '', prompt: 'Go on?', options: [] } as any);
    const r = addTransition(c, {
      fromState: 'ask',
      transition: { name: 'yes', label: 'Yes', transition: 'theEnd' } as any,
    });
    expect(r.success).toBe(true);
    const ask = r.config.states.find((s) => s.name === 'ask') as any;
    expect(ask.options).toEqual([expect.objectContaining({ name: 'yes', label: 'Yes', transition: 'theEnd' })]);
  });
});

describe('editor prompt placeholders', () => {
  test('a draft containing $$, $\' and a placeholder is shown as written', () => {
    const c = baseConfig();
    (c.states[0] as any).prompt = "kill $$ ; echo $' tail $& {{VALIDATION_ISSUES}}";
    const prompt = buildWorkflowEditorSystemPrompt({
      draft: c,
      validation: { isValid: false, issues: ['one issue'] },
      harnessCatalogue: '(none)',
      reachabilityNote: 'ok',
      abilityCatalogue: '- file:read',
    });
    expect(prompt).toContain(JSON.stringify("kill $$ ; echo $' tail $& {{VALIDATION_ISSUES}}"));
    expect(prompt.match(/- one issue/g)).toHaveLength(1);
  });
});

describe('update_state merges like the registry updates', () => {
  test('a field set to null is removed, a field left out is kept', () => {
    const c = baseConfig();
    Object.assign(c.states[1], { errorTransition: 'theEnd', historyMode: 'retain' });
    const r = updateState(c, { name: 'middle', updates: { errorTransition: null, prompt: 'changed' } as never });
    expect(r.success).toBe(true);
    const middle = r.config.states.find((s) => s.name === 'middle') as unknown as Record<string, unknown>;
    expect(middle).not.toHaveProperty('errorTransition');
    expect(middle).toMatchObject({ prompt: 'changed', historyMode: 'retain', transitions: [{ name: 'finish', target: 'theEnd' }] });
  });

  test('name and type cannot be removed', () => {
    for (const key of ['name', 'type']) {
      const r = updateState(baseConfig(), { name: 'middle', updates: { [key]: null } as never });
      expect(r.success).toBe(false);
      expect(r.error).toContain(`Cannot remove '${key}'`);
    }
  });
});

describe('runWithAutoValidation', () => {
  const orphaned = (): StateGraphConfig => {
    const c = baseConfig();
    c.states.push({ type: 'SimpleTask', name: 'orphan', description: '', prompt: 'x', abilities: [], transitions: [{ name: 'f', target: 'theEnd' }] } as never);
    return c;
  };

  test('sends a correction while states stay unreachable, and stops once they are wired', async () => {
    let draft = orphaned();
    const prompts: string[] = [];
    const events: Array<{ dangling: string[]; stopping: boolean }> = [];
    await runWithAutoValidation('build it', {
      runTurn: async (prompt, round) => {
        prompts.push(prompt);
        // The first turn changes nothing useful; the second wires the orphan.
        if (round === 0) draft = { ...draft, states: [...draft.states, { type: 'End', name: 'other', description: '' } as never] };
        if (round === 1) draft = baseConfig();
      },
      getDraft: () => draft,
      onDangling: (e) => events.push({ dangling: e.dangling, stopping: e.stopping }),
    });
    expect(prompts[0]).toBe('build it');
    expect(prompts[1]).toBe(danglingFixPrompt('start', ['orphan', 'other']));
    expect(prompts).toHaveLength(2);
    expect(events).toEqual([{ dangling: ['orphan', 'other'], stopping: false }]);
  });

  test('stops when a turn leaves the same states unreachable', async () => {
    const draft = orphaned();
    let turns = 0;
    const events: boolean[] = [];
    await runWithAutoValidation('x', { runTurn: async () => { turns++; }, getDraft: () => draft, onDangling: (e) => events.push(e.stopping) });
    expect(turns).toBe(2);
    expect(events).toEqual([false, true]);
  });
});
