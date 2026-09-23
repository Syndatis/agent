import { describe, expect, it } from 'vitest';

import { applyEvent, initialState, isGroupVisible, stepMeter, type ViewState } from '../../src/transcript.js';

/**
 * How the steps of a delegated workflow group when that workflow is not one
 * emitter. A ParallelSubagents state runs a worker graph per participant,
 * each named `<state>__<label>` and each transitioning `work → done` under
 * its own `source`. Seen live (a research council under Coder++): keying
 * steps by state name alone folded all three workers into ONE `work` box
 * with a "3" meter, their calls shuffled together in whichever iteration
 * opened last, with two stray `done` iterations and the workflow's own
 * `synthesize` floating beside them.
 */

let seq = 0;
function ev(type: string, data: Record<string, unknown>): any {
  return { type, data, emitter: 'chat', seq: ++seq, ts: new Date().toISOString() };
}

const run = { runId: 'r1', personaId: 'coder' };
const started = () => ev('subagent_started', { ...run, personaName: 'Coder++', instruction: 'Analyse it.' });
const transition = (source: string, to: string, from?: string) =>
  ev('subagent_transition', { ...run, source, from, to, name: from ? 'next' : 'start' });
const call = (source: string | undefined, id: string, name = 'fs_read') =>
  ev('subagent_tool_call', { ...run, source, id, name, arguments: {} });
const message = (source: string, state: string, content: string) =>
  ev('subagent_message', { ...run, source, state, content });

function replay(events: any[], state = initialState()): ViewState {
  for (const e of events) state = applyEvent(state, e);
  return state;
}

/** The drawn group path of the assistant entry holding tool call `id`. */
function pathOfCall(state: ViewState, id: string): string[] {
  const entry = entryOfCall(state, id);
  return (entry.path ?? []).filter((k: string) => isGroupVisible(state, k));
}

function entryOfCall(state: ViewState, id: string): any {
  const entry = state.entries.find(
    (e) => e.kind === 'assistant' && (e as any).tools.some((t: any) => t.id === id),
  );
  if (!entry) throw new Error(`no entry holds tool call ${id}`);
  return entry;
}

/** A council: the workflow enters `explore`, which fans out into three workers. */
const fanOut = () => [
  started(),
  transition('research-council', 'explore'),
  transition('explore__primary', 'work'),
  transition('explore__secondary', 'work'),
  transition('explore__tertiary', 'work'),
];

describe('parallel workers of a delegated workflow', () => {
  it('each get their own box inside the state that runs them', () => {
    const state = replay([
      ...fanOut(),
      call('explore__primary', 'p1'),
      call('explore__secondary', 's1'),
      call('explore__tertiary', 't1'),
    ]);

    expect(pathOfCall(state, 'p1')).toEqual(['coder', 'coder/explore', 'coder/explore__primary', 'coder/explore__primary/work']);
    expect(pathOfCall(state, 's1')).toEqual(['coder', 'coder/explore', 'coder/explore__secondary', 'coder/explore__secondary/work']);
    expect(pathOfCall(state, 't1')).toEqual(['coder', 'coder/explore', 'coder/explore__tertiary', 'coder/explore__tertiary/work']);
    // The worker's box is titled by its label, its step by the state.
    expect(state.groupLabels['coder/explore__primary']).toBe('primary');
    expect(state.groupLabels['coder/explore__primary/work']).toBe('work');
  });

  it('never share one metered step', () => {
    const state = replay(fanOut());
    expect(state.stepInfo['coder/work']).toBeUndefined();
    expect(stepMeter(state, 'coder/explore__primary/work')).toBeUndefined();
  });

  it('keep interleaved calls in one bubble per worker', () => {
    const state = replay([
      ...fanOut(),
      call('explore__primary', 'p1'),
      call('explore__secondary', 's1'),
      call('explore__primary', 'p2'),
      call('explore__tertiary', 't1'),
      call('explore__secondary', 's2'),
      call('explore__primary', 'p3'),
    ]);

    expect(entryOfCall(state, 'p1')).toBe(entryOfCall(state, 'p2'));
    expect(entryOfCall(state, 'p2')).toBe(entryOfCall(state, 'p3'));
    expect(entryOfCall(state, 's1')).toBe(entryOfCall(state, 's2'));
    expect(entryOfCall(state, 'p1')).not.toBe(entryOfCall(state, 's1'));
    expect(state.entries.filter((e) => e.kind === 'assistant')).toHaveLength(3);
  });

  it('fold a worker’s report into its own bubble, even after a sibling has finished', () => {
    const state = replay([
      ...fanOut(),
      call('explore__primary', 'p1'),
      call('explore__secondary', 's1'),
      message('explore__primary', 'work', 'Primary done.'),
      transition('explore__primary', 'done', 'work'),
      message('explore__secondary', 'work', 'Secondary done.'),
      transition('explore__secondary', 'done', 'work'),
    ]);

    const secondary = entryOfCall(state, 's1');
    expect(secondary.content).toBe('Secondary done.');
    expect(secondary.streaming).toBe(false);
    expect(entryOfCall(state, 'p1').content).toBe('Primary done.');
    expect(state.entries.filter((e) => e.kind === 'assistant')).toHaveLength(2);
  });

  it('do not disturb the workflow’s own later states, nor a role-labelled call in them', () => {
    const state = replay([
      ...fanOut(),
      transition('explore__primary', 'done', 'work'),
      transition('research-council', 'synthesize', 'explore'),
      // The executor is renamed to the state's role label, so the workflow's
      // own calls carry that, not the workflow's name.
      call('primary', 'c1', 'kb_record'),
      message('primary', 'synthesize', 'The analysis.'),
    ]);

    expect(pathOfCall(state, 'c1')).toEqual(['coder', 'coder/synthesize']);
    expect(state.groupLabels['coder/synthesize']).toBe('explore → synthesize');
    const report = state.entries.find((e) => e.kind === 'assistant' && (e as any).content === 'The analysis.') as any;
    expect(report.path.slice(0, 2)).toEqual(['coder', 'coder/synthesize']);
  });

  it('are forgotten with the run, so a later delegation starts clean', () => {
    const state = replay([
      ...fanOut(),
      ev('subagent_finished', { ...run, ok: true }),
      ev('subagent_started', { runId: 'r2', personaId: 'coder', personaName: 'Coder++' }),
      ev('subagent_transition', { runId: 'r2', personaId: 'coder', source: 'research-council', to: 'explore', name: 'start' }),
    ]);
    expect(state.workflowSources['coder']).toBeUndefined();
    expect(state.steps['coder~2']).toEqual(['coder~2', 'coder~2/explore', 'coder~2/explore#1']);
  });
});

describe('a sub-workflow spawned from a step', () => {
  it('nests inside the step that was running when it began', () => {
    const state = replay([
      started(),
      transition('coding-council', 'research'),
      transition('research-council', 'explore'),
      call('research-council', 'r1'),
      transition('research-council', 'end', 'explore'),
      transition('coding-council', 'plan', 'research'),
      call('coding-council', 'c1'),
    ]);

    expect(pathOfCall(state, 'r1')).toEqual(['coder', 'coder/research', 'coder/research-council', 'coder/research-council/explore']);
    expect(pathOfCall(state, 'c1')).toEqual(['coder', 'coder/plan']);
    expect(state.groupLabels['coder/research-council']).toBe('research-council');
  });
});

describe('a stream joined mid-fan-out', () => {
  it('does not mistake a worker for the workflow itself', () => {
    const state = replay([
      started(),
      transition('explore__primary', 'work'),
      call('explore__primary', 'p1'),
      transition('research-council', 'synthesize', 'explore'),
      call('research-council', 'c1'),
    ]);

    expect(pathOfCall(state, 'p1')).toEqual(['coder', 'coder/explore__primary', 'coder/explore__primary/work']);
    expect(pathOfCall(state, 'c1')).toEqual(['coder', 'coder/synthesize']);
  });
});

describe('a chat’s directly-run sub-workflow', () => {
  it('groups parallel workers the same way', () => {
    const wf = (type: string, data: Record<string, unknown>) => ev(`subworkflow_${type}`, data);
    const state = replay([
      wf('started', { workflowId: 'research-council' }),
      wf('transition', { source: 'research-council', toState: 'explore' }),
      wf('transition', { source: 'explore__primary', toState: 'work' }),
      wf('transition', { source: 'explore__secondary', toState: 'work' }),
      wf('tool_call', { source: 'explore__secondary', id: 's1', name: 'fs_read', arguments: {} }),
      wf('tool_call', { source: 'explore__primary', id: 'p1', name: 'fs_read', arguments: {} }),
      wf('tool_result', { source: 'explore__primary', id: 'p1', name: 'fs_read', result: 'ok' }),
    ]);

    expect(pathOfCall(state, 'p1')).toEqual([
      'subworkflow',
      'subworkflow/explore',
      'subworkflow/explore__primary',
      'subworkflow/explore__primary/work',
    ]);
    expect(pathOfCall(state, 's1')).toEqual([
      'subworkflow',
      'subworkflow/explore',
      'subworkflow/explore__secondary',
      'subworkflow/explore__secondary/work',
    ]);
    expect(entryOfCall(state, 'p1').tools[0].status).toBe('done');
  });
});

describe('a directly-run workflow', () => {
  const root = (type: string, data: Record<string, unknown>, emitter: string) => ({ ...ev(type, data), emitter });
  const wf = 'research-council';

  it('groups its parallel workers the same way, by emitter', () => {
    const state = replay([
      root('agent_start', { initialState: 'explore' }, wf),
      root('agent_start', { initialState: 'work' }, 'explore__primary'),
      root('agent_start', { initialState: 'work' }, 'explore__secondary'),
      root('tool_call_requested', { id: 's1', name: 'fs_read', arguments: {} }, 'explore__secondary'),
      root('tool_call_requested', { id: 'p1', name: 'fs_read', arguments: {} }, 'explore__primary'),
      root('tool_call_finished', { id: 'p1', name: 'fs_read', result: 'ok' }, 'explore__primary'),
      root('agent_progress', { fromState: 'work', toState: 'done' }, 'explore__primary'),
      root('agent_response', { output: 'findings' }, 'explore__primary'),
      root('agent_progress', { fromState: 'explore', toState: 'synthesize' }, wf),
      root('tool_call_requested', { id: 'c1', name: 'kb_record', arguments: {} }, wf),
    ]);

    expect(pathOfCall(state, 'p1')).toEqual(['workflow/explore', 'workflow/explore__primary', 'workflow/explore__primary/work']);
    expect(pathOfCall(state, 's1')).toEqual(['workflow/explore', 'workflow/explore__secondary', 'workflow/explore__secondary/work']);
    expect(entryOfCall(state, 'p1').tools[0].status).toBe('done');
    expect(pathOfCall(state, 'c1')).toEqual(['workflow/synthesize']);
    expect(state.currentState).toBe('synthesize');
    // A worker finishing is not the run finishing.
    expect(state.status).toBe('running');
    expect(state.entries.filter((e) => e.kind === 'transition')).toHaveLength(0);
  });

  it('puts the foreach meter on the looping state instead of drawing a marker per element', () => {
    const state = replay([
      root('agent_start', { initialState: 'gather' }, wf),
      root('agent_progress', { fromState: 'gather', toState: 'process' }, wf),
      root('agent_progress', { event: 'foreach_progress', state: 'process', completed: 1, total: 4 }, 'foreach:gather'),
    ]);
    expect(state.entries.filter((e) => e.kind === 'transition')).toHaveLength(0);
    expect(stepMeter(state, 'workflow/process')).toEqual({ completed: 1, total: 4 });
    expect(state.workflowSources['workflow']?.boxes['foreach:gather']).toBeUndefined();
  });
});

describe('parallel Foreach elements', () => {
  // A parallel Foreach runs its worker graph once per element, concurrently,
  // as `<graph>__foreach_<gateway>#<index>`. A state on its own connection
  // renames the element's executor to `<element>:<role>`.
  const el = (i: number) => `adversarial-review__foreach_reviewAngles#${i}`;

  it('gives each element its own box under the loop step, with its role-labelled calls inside', async () => {
    const state = replay([
      started(),
      transition('adversarial-review', 'planAngles'),
      transition('adversarial-review', 'reviewAngles', 'planAngles'),
      transition(el(0), 'angleReview'),
      transition(el(1), 'angleReview'),
      call(`${el(1)}:primary`, 'b1'),
      call(`${el(0)}:primary`, 'a1'),
      transition(el(0), 'skeptic', 'angleReview'),
      call(`${el(0)}:secondary`, 'a2'),
      call(`${el(1)}:primary`, 'b2'),
    ]);

    const box = (i: number) => `coder/${el(i)}`;
    expect(pathOfCall(state, 'a1')).toEqual(['coder', 'coder/reviewAngles', box(0), `${box(0)}/angleReview`]);
    expect(pathOfCall(state, 'b1')).toEqual(['coder', 'coder/reviewAngles', box(1), `${box(1)}/angleReview`]);
    expect(pathOfCall(state, 'a2')).toEqual(['coder', 'coder/reviewAngles', box(0), `${box(0)}/skeptic`]);
    // Element 1 kept its own current step although element 0 moved on.
    expect(pathOfCall(state, 'b2')).toEqual(['coder', 'coder/reviewAngles', box(1), `${box(1)}/angleReview`]);
    expect(entryOfCall(state, 'b1')).toBe(entryOfCall(state, 'b2'));
    expect(state.groupLabels[box(0)]).toBe('reviewAngles #1');
    expect(state.groupLabels[box(1)]).toBe('reviewAngles #2');
  });

  it('labels a role-labelled call by its element and role', () => {
    const state = replay([
      started(),
      transition('adversarial-review', 'reviewAngles'),
      transition(el(2), 'prove'),
      call(`${el(2)}:primary`, 'p1'),
    ]);
    expect(entryOfCall(state, 'p1').source).toBe('coder › reviewAngles #3 · primary');
  });

  it('does the same in a directly-run workflow', () => {
    const root = (type: string, data: Record<string, unknown>, emitter: string) => ({ ...ev(type, data), emitter });
    const state = replay([
      root('agent_start', { initialState: 'planAngles' }, 'adversarial-review'),
      root('agent_progress', { fromState: 'planAngles', toState: 'reviewAngles' }, 'adversarial-review'),
      root('agent_start', { initialState: 'angleReview' }, el(0)),
      root('agent_start', { initialState: 'angleReview' }, el(1)),
      root('tool_call_requested', { id: 'x0', name: 'fs_read', arguments: {} }, `${el(0)}:primary`),
      root('tool_call_requested', { id: 'x1', name: 'fs_read', arguments: {} }, `${el(1)}:primary`),
    ]);
    expect(pathOfCall(state, 'x0')).toEqual(['workflow/reviewAngles', `workflow/${el(0)}`, `workflow/${el(0)}/angleReview`]);
    expect(pathOfCall(state, 'x1')).toEqual(['workflow/reviewAngles', `workflow/${el(1)}`, `workflow/${el(1)}/angleReview`]);
    expect(state.currentState).toBe('reviewAngles');
  });
});
