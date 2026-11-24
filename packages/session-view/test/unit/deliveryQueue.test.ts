/**
 * Messages sent to a busy chat: the projection keeps what is waiting
 * (`state.queued`) for the composer's strip, takes an item off when it is
 * delivered or taken back, says what a Stop handed back unsent, and lets the
 * end of the replay replace the list with the session's own.
 */
import { describe, expect, it } from 'vitest';

import { applyEvent, initialState, visibleEntries, type ViewState } from '../../src/transcript.js';

const ev = (type: string, data: Record<string, unknown> = {}) => ({ type, data, emitter: 'chat' }) as never;

function apply(...events: Array<[string, Record<string, unknown>]>): ViewState {
  return events.reduce((state, [type, data]) => applyEvent(state, ev(type, data)), initialState());
}

const queued = (id: string, content: string, extra: Record<string, unknown> = {}) =>
  ['message_queued', { id, content, mode: 'queue', at: '2026-11-24T10:00:00Z', ...extra }] as [string, Record<string, unknown>];

describe('the delivery queue', () => {
  it('lists a message as it is queued, oldest first, with what the strip shows', () => {
    const state = apply(
      queued('q1', 'Also check the tests'),
      queued('q2', 'Use the new API', { mode: 'steer', from: 'reflection', attachments: 2, cancellable: false }),
    );
    expect(state.queued).toEqual([
      { id: 'q1', content: 'Also check the tests', mode: 'queue', at: '2026-11-24T10:00:00Z' },
      { id: 'q2', content: 'Use the new API', mode: 'steer', at: '2026-11-24T10:00:00Z', from: 'reflection', attachments: 2, cancellable: false },
    ]);
    // Waiting is not part of the conversation yet.
    expect(state.entries).toEqual([]);
  });

  it('updates an item announced again (a steer the turn ended before carrying becomes queued)', () => {
    const state = apply(queued('q1', 'Stop using sed', { mode: 'steer' }), queued('q1', 'Stop using sed'));
    expect(state.queued).toEqual([expect.objectContaining({ id: 'q1', mode: 'queue' })]);
  });

  it('takes an item off the list when it is delivered, and marks the message', () => {
    const state = apply(
      ['session_status', { status: 'running' }],
      queued('q1', 'Also check the tests'),
      queued('q2', 'Use the new API', { mode: 'steer', from: 'reflection' }),
      ['message_user', { content: 'Use the new API', timestamp: '2026-11-24T10:01:00Z', queueId: 'q2', delivery: 'steer', from: 'reflection' }],
      ['message_user', { content: 'Also check the tests', timestamp: '2026-11-24T10:02:00Z', queueId: 'q1', delivery: 'queue' }],
    );
    expect(state.queued).toEqual([]);
    const users = state.entries.filter((e) => e.kind === 'user');
    expect(users).toEqual([
      expect.objectContaining({ content: 'Use the new API', delivery: 'steer', from: 'reflection' }),
      expect.objectContaining({ content: 'Also check the tests', delivery: 'queue' }),
    ]);
    expect(users[1]).not.toHaveProperty('from');
  });

  it('leaves an ordinary message unmarked', () => {
    const state = apply(['message_user', { content: 'hello', timestamp: '2026-11-24T10:00:00Z' }]);
    const user = state.entries[0];
    expect(user).toMatchObject({ kind: 'user', content: 'hello' });
    expect(user).not.toHaveProperty('delivery');
    expect(user).not.toHaveProperty('from');
  });

  it('drops a message taken back without a word in the transcript', () => {
    const state = apply(queued('q1', 'never mind'), ['message_unqueued', { id: 'q1', reason: 'cancelled', content: 'never mind' }]);
    expect(state.queued).toEqual([]);
    expect(state.entries).toEqual([]);
  });

  it('says what a Stop handed back, so it can be sent again', () => {
    const state = apply(
      queued('q1', 'Then update the changelog'),
      queued('q2', 'And bump the version'),
      ['message_unqueued', { id: 'q1', reason: 'stopped', content: 'Then update the changelog' }],
      ['message_unqueued', { id: 'q2', reason: 'stopped' }],
    );
    expect(state.queued).toEqual([]);
    const notices = visibleEntries(state).filter((e) => e.kind === 'notice');
    expect(notices.map((n) => [n.kind === 'notice' && n.level, n.kind === 'notice' && n.content])).toEqual([
      ['warning', 'Not sent, because the session was stopped: “Then update the changelog”'],
      // The content comes from the list when the event leaves it out.
      ['warning', 'Not sent, because the session was stopped: “And bump the version”'],
    ]);
  });

  it('names a message that could not be delivered', () => {
    const state = apply(queued('q1', 'Run the benchmark'), ['message_unqueued', { id: 'q1', reason: 'failed', error: 'connection inactive' }]);
    expect(state.entries).toEqual([
      expect.objectContaining({ kind: 'notice', level: 'warning', content: 'Could not be delivered (connection inactive): “Run the benchmark”' }),
    ]);
  });

  it('takes the list the end of the replay carries as the session holds it now', () => {
    const state = apply(
      queued('q1', 'delivered while the client was away'),
      queued('q2', 'still waiting'),
      ['replay_complete', {
        status: 'running',
        queued: [
          { id: 'q2', content: 'still waiting', mode: 'queue', at: '2026-11-24T10:00:00Z' },
          { id: 'q3', content: 'steer me', mode: 'steer', at: '2026-11-24T10:03:00Z', cancellable: false },
          { content: 'no id: not a queued message' },
        ],
      }],
    );
    expect(state.queued.map((q) => [q.id, q.mode, q.cancellable])).toEqual([['q2', 'queue', undefined], ['q3', 'steer', false]]);
    expect(state.status).toBe('running');
  });

  it('keeps the list when the end of the replay carries none (an older server)', () => {
    const state = apply(queued('q1', 'waiting'), ['replay_complete', { status: 'running' }]);
    expect(state.queued.map((q) => q.id)).toEqual(['q1']);
  });
});
