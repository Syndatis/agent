/**
 * Entering a session shows it as it is now. The end of the replay carries
 * the session's present goal and queue, which win over what the replayed log
 * left; a goal change the server makes quietly arrives without a line in the
 * flow; a windowed replay says where the history it skipped ends.
 */
import { describe, expect, it } from 'vitest';

import { applyEvent, initialState, type ViewState } from '../../src/index.js';

const apply = (state: ViewState, type: string, data: Record<string, unknown>) => applyEvent(state, { type, data } as never);
const goal = (state: string, extra: Record<string, unknown> = {}) => ({ text: 'Ship the parser', state, ...extra });

describe('the present state at the end of a replay', () => {
  it('the goal from replay_complete wins over the last replayed goal event', () => {
    let state = initialState();
    state = apply(state, 'goal_updated', { goal: goal('on', { stoppedAt: '2026-11-24T10:00:00Z' }), previousState: 'on' });
    expect(state.goal?.stoppedAt).toBeDefined();
    // The hold was lifted quietly, before this log was cut: the replay says what is true now.
    state = apply(state, 'replay_complete', { replayed: 10, status: 'running', goal: goal('on'), queued: [] });
    expect(state.goal).toEqual(goal('on'));
    expect(state.status).toBe('running');
  });

  it('a cleared goal and an older server that sends none are told apart', () => {
    let state = apply(initialState(), 'goal_updated', { goal: goal('paused') });
    state = apply(state, 'replay_complete', { replayed: 1, status: 'idle' });
    expect(state.goal).toMatchObject({ state: 'paused' });
    state = apply(state, 'replay_complete', { replayed: 1, status: 'idle', goal: null });
    expect(state.goal).toBeNull();
  });

  it('a silent goal update changes the goal without a notice', () => {
    let state = apply(initialState(), 'goal_updated', { goal: goal('on', { stoppedAt: 'x' }), previousState: 'on' });
    const notices = state.entries.filter((e) => e.kind === 'notice').length;
    state = apply(state, 'goal_updated', { goal: goal('on'), previousState: 'on', silent: true });
    expect(state.goal?.stoppedAt).toBeUndefined();
    expect(state.entries.filter((e) => e.kind === 'notice')).toHaveLength(notices);
  });

  it('the queue from replay_complete replaces the replayed one', () => {
    let state = apply(initialState(), 'message_queued', { id: 'q1', content: 'old', mode: 'queue', at: 't' });
    state = apply(state, 'replay_complete', { replayed: 1, status: 'running', queued: [{ id: 'q2', content: 'still waiting', mode: 'steer', at: 't', cancellable: false }] });
    expect(state.queued).toEqual([{ id: 'q2', content: 'still waiting', mode: 'steer', at: 't', cancellable: false }]);
  });

  it('a windowed replay names where the skipped history ends', () => {
    let state = apply(initialState(), 'replay_window', { fromSeq: 120 });
    expect(state.earlierBefore).toBe(120);
    state = apply(state, 'replay_window', { fromSeq: null });
    expect(state.earlierBefore).toBeUndefined();
  });
});

describe('stream markers carry no seq of their own', () => {
  it('replay_complete stamped with the last event\'s seq (as EventSource reports it) still applies', () => {
    let state = initialState();
    // The replay ends on a finished earlier turn...
    state = applyEvent(state, { type: 'done', seq: 433, data: { status: 'completed' } } as never);
    expect(state.status).toBe('completed');
    // ...and the marker that follows arrives with that same id.
    state = applyEvent(state, { type: 'replay_complete', seq: 433, data: { replayed: 476, status: 'running' } } as never);
    expect(state.status).toBe('running');
    expect(state.sending).toBe(true);
  });
});

describe('a turn started while the session is open', () => {
  it('reads running from its delivered message, before any text streams, until it is done', () => {
    let state = apply(initialState(), 'replay_complete', { replayed: 3, status: 'idle' });
    expect(state.status).toBe('idle');
    // Queued from another client, a goal reminder or a reflection's nudge: no session_status arrives.
    state = apply(state, 'message_user', { content: 'Run the tests.', timestamp: '2026-11-27T00:00:00Z', queueId: 'q1', delivery: 'queue' });
    expect(state.status).toBe('running');
    state = apply(state, 'tool_call', { id: 't1', name: 'shell_exec', arguments: { command: 'pnpm test' } });
    expect(state.status).toBe('running');
    state = apply(state, 'done', { status: 'idle' });
    expect(state.status).toBe('idle');
  });

  it('leaves a question waiting: an answer typed as a message does not hide it', () => {
    let state = apply(initialState(), 'human_input_required', { prompt: 'Which?', options: [], executionId: 'x' });
    state = apply(state, 'message_user', { content: 'the second', timestamp: '2026-11-27T00:00:01Z' });
    expect(state.status).toBe('waiting-input');
  });
});
