import { describe, expect, it } from 'vitest';

import {
  applySessionEvent,
  initialSessionViewState,
  prettyEmitter,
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
  it('keeps a coding turn active across intermediate messages and permission answers until done', () => {
    let state = initialSessionViewState();
    for (const next of [
      event('session_status', { status: 'running' }),
      event('message_assistant', { content: 'I will inspect the files.' }),
      event('session_status', { status: 'running' }),
      event('human_input_required', { prompt: 'Run tests?', options: [] }),
      event('human_input_received'),
      event('session_status', { status: 'running' }),
    ]) state = applySessionEvent(state, next);
    expect(state).toMatchObject({ liveStatus: 'running', sending: true, awaitingInput: false });
    state = applySessionEvent(state, event('done', { status: 'completed' }));
    expect(state).toMatchObject({ liveStatus: 'completed', sending: false });
  });

  it('seeds a running snapshot as locked and does not let a stale seed undo a terminal event', () => {
    const running = seedSessionViewState(initialSessionViewState(), {
      currentState: 'research',
      status: 'running',
    });

    expect(running.currentState).toBe('research');
    expect(running.visitedStates).toEqual(new Set(['research']));
    expect(running.liveStatus).toBe('running');
    expect(running.sending).toBe(true);

    const completed = applySessionEvent(running, event('done'));
    const lateSeed = seedSessionViewState(completed, {
      currentState: 'research',
      status: 'running',
    });
    expect(lateSeed.liveStatus).toBe('completed');
    expect(lateSeed.sending).toBe(false);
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

  it('tracks human-input lifecycle and session status', () => {
    let state = applySessionEvent(initialSessionViewState(), event('human_input_required', {
      prompt: 'Choose a route',
      executionId: 'exec-1',
      options: [{ name: 'safe', label: 'Safe route' }],
    }));
    expect(state).toMatchObject({
      awaitingInput: true,
      sending: false,
      liveStatus: 'waiting-input',
      humanInput: {
        prompt: 'Choose a route',
        executionId: 'exec-1',
      },
    });

    state = applySessionEvent(state, event('human_input_received'));
    expect(state).toMatchObject({ awaitingInput: false, humanInput: null, liveStatus: 'running' });

    state = applySessionEvent(state, event('workflow_interrupted', { reason: 'stopped' }));
    expect(state).toMatchObject({ liveStatus: 'interrupted', sending: false, error: 'stopped' });
  });

  it('captures workflow output from live events and snapshots', () => {
    const payload = JSON.stringify({ __output: { report: 'ready' }, __successMessage: 'Done' });
    const live = applySessionEvent(
      initialSessionViewState(),
      event('workflow_completed', { result: { content: payload } }),
    );
    expect(live.workflowOutput).toEqual({
      output: { report: 'ready' },
      successMessage: 'Done',
      raw: payload,
    });

    const seeded = seedSessionViewState(initialSessionViewState(), {
      result: { content: 'plain text' },
      status: 'completed',
    });
    expect(seeded.workflowOutput).toEqual({ output: null, successMessage: null, raw: 'plain text' });
  });

  it('records calibrated token usage but ignores calibration samples', () => {
    const untouched = applySessionEvent(initialSessionViewState(), event('token_usage_updated', {
      kind: 'calibration_sample',
      usage: { totalTokens: 10 },
    }));
    expect(untouched.tokenUsage).toBeNull();

    const state = applySessionEvent(untouched, event('token_usage_updated', {
      usage: {
        inputTokens: 70,
        outputTokens: 10,
        totalTokens: 80,
        model: 'model-a',
        timestamp: '2026-08-19T12:00:01.000Z',
      },
      maxContextSize: 100,
    }));
    expect(state.tokenUsage).toEqual({
      inputTokens: 70,
      outputTokens: 10,
      totalTokens: 80,
      maxContextSize: 100,
      percentage: 80,
      model: 'model-a',
      updatedAt: '2026-08-19T12:00:01.000Z',
    });
  });

  it('normalizes nested emitter labels', () => {
    expect(prettyEmitter('root__planner__reviewer')).toBe('reviewer');
    expect(prettyEmitter('root')).toBe('root');
  });

  it('a running chat whose replay lands before its snapshot stays running (the replay end says so)', () => {
    let state = initialSessionViewState();
    for (const next of [
      event('message_user', { content: 'first' }),
      event('done', { status: 'idle' }),
      event('message_user', { content: 'second' }),
      event('replay_complete', { replayed: 3, since: 0, status: 'running' }),
    ]) state = applySessionEvent(state, next);
    state = seedSessionViewState(state, { status: 'running' });
    expect(state.liveStatus).toBe('running');
    expect(state.sending).toBe(true);
  });

  it('a settled status is not overridden by an older snapshot, and a failed last turn unlocks', () => {
    let state = applySessionEvent(initialSessionViewState(), event('message_user', { content: 'go' }));
    state = applySessionEvent(state, event('replay_complete', { replayed: 1, since: 0, status: 'error' }));
    expect(state.sending).toBe(false);
    state = seedSessionViewState(state, { status: 'running' });
    expect(state.liveStatus).toBe('error');
    expect(state.sending).toBe(false);
    expect(state.execLog).toHaveLength(applySessionEvent(initialSessionViewState(), event('message_user', { content: 'go' })).execLog.length);
  });
});

