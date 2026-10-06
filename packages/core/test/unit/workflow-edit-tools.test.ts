import { describe, expect, test } from 'vitest';

import { buildWorkflowEditorSystemPrompt, formatAbilityCatalogue } from '../../src/services/WorkflowEditorPrompt';
import {
  VIEW_FUNCTIONS,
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
