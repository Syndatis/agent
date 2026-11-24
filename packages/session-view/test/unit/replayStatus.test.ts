/**
 * The end of the server's replay carries the session's status. A replayed log
 * alone cannot say it: a failed turn's error is not stored, so a chat idle
 * after a failure replayed as mid-turn, and one that replayed before its
 * snapshot arrived lost its running state.
 */
import { describe, expect, it } from 'vitest';

import { applyEvent, initialState } from '../../src/transcript.js';

const ev = (type: string, data: Record<string, unknown> = {}) => ({ type, data, emitter: 'chat' }) as never;

it('keeps guideline fallback as a warning without changing the run status', () => {
  const state = applyEvent(initialState(), ev('subagent_progress', {
    phase: 'notice', level: 'warning', personaId: 'reviewer', runId: 'review', message: 'The guideline choice timed out.',
  }));
  expect(state.entries).toContainEqual(expect.objectContaining({ kind: 'notice', level: 'warning' }));
  expect(state.status).toBe('idle');
});

describe('goal_updated', () => {
  it('reads as a line in the transcript', () => {
    const lines = (events: Array<Record<string, unknown>>) => events
      .reduce((state, data) => applyEvent(state, ev('goal_updated', data)), initialState())
      .entries.filter((e) => e.kind === 'notice').map((e) => (e as { content: string }).content);
    expect(lines([
      { goal: { text: 'Ship it', state: 'on' }, previousState: 'off', by: 'user' },
      { goal: { text: 'Ship it', state: 'on', stoppedAt: 'x' }, previousState: 'on', by: 'system' },
      { goal: { text: 'Ship it', state: 'paused', outcome: '3 reminders in a row were answered without doing anything.' }, previousState: 'on', by: 'system' },
      { goal: { text: 'Ship it', state: 'on' }, previousState: 'paused', by: 'user' },
      { goal: { text: 'Ship it', state: 'aborted', outcome: 'No board.' }, previousState: 'on', by: 'agent' },
      { goal: null, previousState: 'aborted', by: 'user' },
    ])).toEqual([
      'Goal set: "Ship it"',
      'Goal on hold: the chat was stopped. Reminders resume after its next turn.',
      'Goal paused: 3 reminders in a row were answered without doing anything.',
      'Goal back on: "Ship it"',
      'Goal unreachable: No board.',
      'Goal cleared.',
    ]);
  });
});

describe('replay_complete', () => {
  it('a turn in progress reads as running, composer locked', () => {
    let state = initialState();
    for (const e of [ev('message_user', { content: 'go' }), ev('done', { status: 'idle' }), ev('message_user', { content: 'again' }), ev('replay_complete', { replayed: 3, since: 0, status: 'running' })]) {
      state = applyEvent(state, e);
    }
    expect(state.status).toBe('running');
    expect(state.sending).toBe(true);
  });

  it('a chat whose last turn failed reads as failed, not mid-turn', () => {
    let state = applyEvent(initialState(), ev('message_user', { content: 'go' }));
    state = applyEvent(state, ev('replay_complete', { replayed: 1, since: 0, status: 'error' }));
    expect(state.status).toBe('error');
    expect(state.sending).toBe(false);
  });

  it('drops a question the log left open unless the session still waits on it', () => {
    // applyEvent folds into the state it is given, so each case starts afresh.
    const asked = () => applyEvent(initialState(), ev('human_input_required', { prompt: 'Load the skills?', options: [{ name: 'a', label: 'A' }] }));
    expect(applyEvent(asked(), ev('replay_complete', { replayed: 1, since: 0, status: 'idle' })).awaitingInput).toBeUndefined();
    expect(applyEvent(asked(), ev('replay_complete', { replayed: 1, since: 0, status: 'waiting-input' })).awaitingInput?.prompt).toBe('Load the skills?');
  });

  it('without a status (an older server) changes nothing', () => {
    const state = applyEvent(applyEvent(initialState(), ev('done', { status: 'idle' })), ev('replay_complete', { replayed: 1, since: 0 }));
    expect(state.status).toBe('idle');
  });
});
