import { describe, expect, it } from 'vitest';

import {
  applySessionEvent,
  initialSessionViewState,
  seedSessionViewState,
} from '../../src/components/sessionEventReducer.js';
import type { SessionEvent } from '../../src/lib/api.js';

function event(type: string, data: Record<string, unknown> = {}, emitter?: string): SessionEvent {
  return {
    type,
    data,
    emitter,
    timestamp: '2026-08-19T12:00:00.000Z',
  };
}

describe('desktop session event projection', () => {
  it('gives each log row the time its event carries, not the time it was replayed', () => {
    let state = initialSessionViewState();
    for (const [toState, timestamp] of [['plan', '2026-11-26T10:00:00.000Z'], ['build', '2026-11-26T10:07:30.000Z']]) {
      state = applySessionEvent(state, { ...event('state_changed', { toState }, 'root'), timestamp });
    }
    expect(state.execLog.map((row) => row.timestamp.toISOString())).toEqual(['2026-11-26T10:00:00.000Z', '2026-11-26T10:07:30.000Z']);
  });

  it('seeds the current state from a snapshot and keeps the states already visited', () => {
    let state = applySessionEvent(initialSessionViewState(), event('state_changed', { toState: 'plan' }, 'root'));
    state = seedSessionViewState(state, { currentState: 'research' });
    expect(state.currentState).toBe('research');
    expect(state.visitedStates).toEqual(new Set(['plan', 'research']));
  });

  it('updates graph panes only from the root emitter while attributing child log rows', () => {
    let state = applySessionEvent(
      initialSessionViewState(),
      event(
        'state_changed',
        { toState: 'plan', stateParams: { goal: 'ship' }, memory: { phase: 'one' } },
        'workflow-root',
      ),
    );
    state = applySessionEvent(
      state,
      event('state_changed', { toState: 'child-work', stateParams: { wrong: true } }, 'workflow-root__reviewer'),
    );

    expect(state.rootEmitter).toBe('workflow-root');
    expect(state.currentState).toBe('plan');
    expect(state.stateParams).toEqual({ goal: 'ship' });
    expect(state.memory).toEqual({ phase: 'one' });
    expect(state.visitedStates).toEqual(new Set(['plan']));
    expect(state.execLog.at(-1)).toMatchObject({
      type: 'state-change',
      content: '[reviewer] Entered state: child-work',
    });
  });

  it('pairs a tool request and result into one execution-log row', () => {
    let state = applySessionEvent(
      initialSessionViewState(),
      event('tool_call_requested', {
        toolCall: {
          id: 'call-1',
          name: 'fs_read',
          arguments: { path: '/tmp/a.ts', wfDescription: 'Read the implementation' },
        },
      }),
    );
    state = applySessionEvent(
      state,
      event('tool_call_finished', {
        toolCall: {
          id: 'call-1',
          name: 'fs_read',
          arguments: { path: '/tmp/a.ts', wfDescription: 'Read the implementation' },
        },
        result: 'source',
      }),
    );

    expect(state.execLog).toHaveLength(1);
    expect(state.execLog[0]).toMatchObject({
      id: 'call-1',
      type: 'tool-call',
      toolName: 'fs_read',
      description: 'Read the implementation',
      preview: '/tmp/a.ts',
      result: 'source',
      resultStatus: 'done',
    });
  });

  it('labels a finished row from its result, as the transcript does', () => {
    let state = applySessionEvent(
      initialSessionViewState(),
      event('tool_call_requested', { id: 'todo-1', name: 'todo_add', arguments: { items: [{ title: 'Write the report' }] } }),
    );
    expect(state.execLog[0].content).toBe('Add to the TODO: Write the report');
    state = applySessionEvent(
      state,
      event('tool_call_finished', { id: 'todo-1', name: 'todo_add', result: JSON.stringify({ ok: false, error: 'not bound' }) }),
    );
    expect(state.execLog[0]).toMatchObject({ content: 'Add to the TODO (refused): Write the report', resultStatus: 'done' });
  });

  it('marks a paired tool row as failed and keeps the error payload', () => {
    let state = applySessionEvent(
      initialSessionViewState(),
      event('tool_call_requested', { id: 'bad', name: 'shell_exec', arguments: { command: 'false' } }),
    );
    state = applySessionEvent(
      state,
      event('tool_call_finished', { id: 'bad', name: 'shell_exec', error: 'exit 1' }),
    );

    expect(state.execLog).toHaveLength(1);
    expect(state.execLog[0]).toMatchObject({ result: 'exit 1', resultStatus: 'error' });
  });

  it('projects memory mutations and authoritative snapshots', () => {
    let state = applySessionEvent(initialSessionViewState(), event('tool_call_finished', {
      name: 'memory_set',
      arguments: { key: 'answer', value: { value: 42 } },
    }));
    expect(state.memory).toEqual({ answer: '{"value":42}' });

    state = applySessionEvent(state, event('tool_call_finished', {
      name: 'memory_remove',
      arguments: { key: 'answer' },
    }));
    expect(state.memory).toEqual({});

    state = applySessionEvent(state, event('memory_snapshot', { memory: { durable: 'yes' } }));
    state = applySessionEvent(state, event('params_snapshot', { params: { count: 3 } }));
    expect(state.memory).toEqual({ durable: 'yes' });
    expect(state.stateParams).toEqual({ count: 3 });

    state = applySessionEvent(state, event('tool_call_finished', {
      name: 'memory_clear',
      arguments: {},
    }));
    expect(state.memory).toEqual({});
  });

  it('logs a question and keeps the reason a run was interrupted for the banner', () => {
    let state = applySessionEvent(initialSessionViewState(), event('human_input_required', {
      prompt: 'Choose a route',
      executionId: 'exec-1',
      options: [{ name: 'safe', label: 'Safe route' }],
    }));
    expect(state.execLog.at(-1)).toMatchObject({ type: 'human-input', content: 'Choose a route' });

    state = applySessionEvent(state, event('workflow_interrupted', { reason: 'stopped' }));
    expect(state.error).toBe('stopped');
    state = applySessionEvent(state, event('workflow_started'));
    expect(state.error).toBeNull();
  });

  it("logs a workflow's final response from its `output`, and raises the error it carries", () => {
    const done = applySessionEvent(
      initialSessionViewState(),
      event('agent_response', { finalState: 'end', output: '{"summary":"ok"}' }, 'root'),
    );
    expect(done.execLog.at(-1)).toMatchObject({ type: 'llm-response', content: '{"summary":"ok"}' });
    expect(done.error).toBeNull();

    const failed = applySessionEvent(
      initialSessionViewState(),
      event('agent_response', { output: JSON.stringify({ __error: 'no sources found' }) }, 'root'),
    );
    expect(failed.execLog.at(-1)).toMatchObject({ type: 'error', content: 'no sources found' });
    expect(failed.error).toBe('no sources found');
  });

  it('a workflow that starts with a Foreach keeps its root and its graph while elements report progress', () => {
    let state = applySessionEvent(
      initialSessionViewState(),
      event('agent_start', { initialState: 'chunk_loop' }, 'workflow-reviewer'),
    );
    expect(state).toMatchObject({ rootEmitter: 'workflow-reviewer', currentState: 'chunk_loop' });

    state = applySessionEvent(
      state,
      event('agent_progress', { event: 'foreach_progress', state: 'review_chunk', completed: 1, total: 3 }, 'foreach:chunk_loop'),
    );
    expect(state.rootEmitter).toBe('workflow-reviewer');
    expect(state.currentState).toBe('chunk_loop');
    expect(state.execLog.at(-1)).toMatchObject({ type: 'info', content: 'review_chunk: 1 of 3 done' });
    expect(state.execLog.some((row) => row.type === 'state-change')).toBe(false);

    state = applySessionEvent(state, event('state_changed', { toState: 'summarise', stateParams: { n: 3 } }, 'workflow-reviewer'));
    expect(state.currentState).toBe('summarise');
    expect(state.visitedStates).toEqual(new Set(['chunk_loop', 'summarise']));
    expect(state.stateParams).toEqual({ n: 3 });
  });

  it("names a delegated row's agent as the transcript names its box", () => {
    let state = applySessionEvent(initialSessionViewState(), event('state_changed', { toState: 'review' }, 'root'));
    for (const emitter of ['root__planner__reviewer', 'root__foreach_reviewAngles#2', 'root__foreach_reviewAngles#2:primary']) {
      state = applySessionEvent(state, event('tool_call_requested', { id: emitter, name: 'fs_read', arguments: { path: 'a.ts' } }, emitter));
    }
    expect(state.execLog.filter((row) => row.toolPair).map((row) => row.agent)).toEqual([
      'reviewer', 'reviewAngles #3', 'reviewAngles #3 · primary',
    ]);
  });
});
