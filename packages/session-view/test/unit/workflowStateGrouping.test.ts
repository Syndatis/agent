import { describe, expect, it } from 'vitest';

import { applyEvent, initialState, isGroupVisible, visitedStates, type ViewState } from '../../src/transcript.js';

let seq = 0;
function ev(type: string, data: Record<string, unknown>, emitter = 'Workflow'): any {
  return { type, data, emitter, seq: ++seq, ts: new Date().toISOString() };
}

function replay(events: any[]): ViewState {
  let state = initialState();
  for (const e of events) state = applyEvent(state, e);
  return state;
}

/** The group path a renderer actually draws, invisible containers dropped. */
function drawn(state: ViewState, path: string[] | undefined): string[] {
  return (path ?? []).filter((k) => isGroupVisible(state, k));
}

describe('main-workflow state grouping', () => {
  it('gives each state its own box, like a sub-workflow', () => {
    const state = replay([
      ev('agent_start', { type: 'StateMachine', initialState: 'first' }),
      ev('agent_message', { content: 'in first' }),
      ev('agent_progress', { fromState: 'first', toState: 'second', transition: 'next' }),
      ev('agent_message', { content: 'in second' }),
    ]);

    const paths = state.entries.map((e) => drawn(state, (e as any).path).join(' > '));
    expect(paths).toEqual(['workflow/first', 'workflow/second']);
  });

  it('nests repeat visits as iteration boxes inside the state box', () => {
    const state = replay([
      ev('agent_start', { type: 'StateMachine', initialState: 'loop' }),
      ev('agent_message', { content: 'pass 1' }),
      ev('agent_progress', { fromState: 'loop', toState: 'loop', transition: 'again' }),
      ev('agent_message', { content: 'pass 2' }),
      ev('agent_progress', { fromState: 'loop', toState: 'loop', transition: 'again' }),
      ev('agent_message', { content: 'pass 3' }),
    ]);

    expect(state.entries.map((e) => drawn(state, (e as any).path).join(' > '))).toEqual([
      'workflow/loop > workflow/loop#1',
      'workflow/loop > workflow/loop#2',
      'workflow/loop > workflow/loop#3',
    ]);
  });

  it('flattens the iteration wrapper for a state visited once', () => {
    // A lone iteration is chrome with nothing to distinguish it.
    const state = replay([
      ev('agent_start', { type: 'StateMachine', initialState: 'only' }),
      ev('agent_message', { content: 'x' }),
    ]);
    expect(isGroupVisible(state, 'workflow/only')).toBe(true);
    expect(isGroupVisible(state, 'workflow/only#1')).toBe(false);
  });

  it("lists the states the run itself went through, not its workers' or a sub-workflow's", () => {
    const state = replay([
      ev('agent_progress', { fromState: 'plan', toState: 'explore' }),
      ev('agent_progress', { fromState: 'start', toState: 'work' }, 'explore__alpha'),
      ev('agent_progress', { fromState: 'work', toState: 'done' }, 'explore__alpha'),
      ev('agent_progress', { fromState: 'explore', toState: 'report' }),
    ]);
    expect([...visitedStates(state)]).toEqual(['explore', 'report']);
    expect([...visitedStates(initialState())]).toEqual([]);
  });

  it('does not draw a box for the root container itself', () => {
    // The states are the top-level boxes; one more around all of them says
    // nothing.
    const state = replay([ev('agent_start', { type: 'StateMachine', initialState: 'a' })]);
    expect(isGroupVisible(state, 'workflow')).toBe(false);
  });

  it('keeps tool calls attached to their own state, with results resolved', () => {
    const state = replay([
      ev('agent_start', { type: 'StateMachine', initialState: 'first' }),
      ev('tool_call_requested', { id: 't1', name: 'fs_glob', arguments: {} }),
      ev('tool_call_finished', { id: 't1', name: 'fs_glob', result: 'ok' }),
      ev('agent_progress', { fromState: 'first', toState: 'second', transition: 'next' }),
      ev('tool_call_requested', { id: 't2', name: 'fs_read', arguments: {} }),
      ev('tool_call_finished', { id: 't2', name: 'fs_read', result: 'ok' }),
    ]);

    const byStep = new Map<string, string[]>();
    for (const e of state.entries) {
      const names = Object.values((e as any).tools ?? {}).map((t: any) => t.name);
      if (names.length) byStep.set(drawn(state, (e as any).path).join(' > '), names);
    }
    expect(byStep.get('workflow/first')).toEqual(['fs_glob']);
    expect(byStep.get('workflow/second')).toEqual(['fs_read']);

    // The container change must not orphan results from their calls.
    const tools = state.entries.flatMap((e) => Object.values((e as any).tools ?? {})) as any[];
    expect(tools.map((t) => t.status)).toEqual(['done', 'done']);
  });

  it('leaves a chat session flat — it never opens a step', () => {
    // No agent_start/transitions, so nothing should acquire a workflow path.
    const state = replay([
      ev('message_user', { role: 'user', content: 'hi' }),
      ev('tool_call_requested', { id: 'c1', name: 'fs_read', arguments: {} }),
      ev('tool_call_finished', { id: 'c1', name: 'fs_read', result: 'ok' }),
      ev('message_assistant', { content: 'done' }),
    ]);

    for (const e of state.entries) expect((e as any).path ?? []).toEqual([]);
    const tools = state.entries.flatMap((e) => Object.values((e as any).tools ?? {})) as any[];
    expect(tools.map((t) => t.status)).toEqual(['done']);
  });

  it('nests a delegated emitter’s states in a box of their own, inside the running step', () => {
    // rootEmitter is established by the first transition, so send one from the
    // root before the delegated one.
    const state = replay([
      ev('agent_progress', { fromState: 'a', toState: 'b', transition: 'go' }, 'Root'),
      ev('agent_progress', { fromState: 'x', toState: 'y', transition: 'go' }, 'OtherAgent'),
      ev('tool_call_requested', { id: 't1', name: 'fs_read', arguments: {} }, 'OtherAgent'),
    ]);
    expect(state.entries.filter((e) => e.kind === 'transition')).toHaveLength(0);
    expect(isGroupVisible(state, 'workflow/b')).toBe(true);
    const call = state.entries.find((e) => (e as any).tools?.length) as any;
    expect(drawn(state, call.path)).toEqual(['workflow/b', 'workflow/OtherAgent', 'workflow/OtherAgent/y']);
    expect(state.groupLabels['workflow/OtherAgent']).toBe('OtherAgent');
  });
});
