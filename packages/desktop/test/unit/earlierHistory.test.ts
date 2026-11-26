/**
 * A session opened at a window takes in an earlier page by rebuilding: the
 * page goes ahead of what the stream delivered, a second page ahead of the
 * first, a live event that came in while a page loaded is kept, and the
 * marker of what is still stored before moves to the page's start.
 */
import { applyEvent, initialState, type SessionEventLike, type ViewState } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import { EarlierHistory } from '../../src/lib/earlier-history';

const user = (seq: number, content: string): SessionEventLike => ({ type: 'message_user', seq, data: { content, timestamp: `2026-11-24T10:${String(seq).padStart(2, '0')}:00Z` } } as SessionEventLike);
const answer = (seq: number, content: string): SessionEventLike => ({ type: 'message_assistant', seq, data: { content } } as SessionEventLike);
const snapshot = { id: 's1', type: 'chat' as const, status: 'idle' as const, title: 'Long chat', messages: [] };

function stream(history: EarlierHistory, events: SessionEventLike[], state: ViewState = initialState()): ViewState {
  for (const event of events) {
    history.hold(event);
    state = applyEvent(state, event);
  }
  return state;
}

const contents = (state: ViewState) => state.entries.map((e) => (e as { content?: string }).content);

describe('EarlierHistory', () => {
  it('puts a page ahead of the window, then the next page ahead of that', () => {
    const history = new EarlierHistory();
    let state = stream(history, [
      { type: 'replay_window', data: { fromSeq: 40 } } as SessionEventLike,
      user(40, 'third question'), answer(41, 'third answer'),
      { type: 'replay_complete', data: { status: 'idle' } } as SessionEventLike,
    ]);
    expect(state.earlierBefore).toBe(40);

    state = history.rebuild(snapshot, { events: [{ seq: 20, event: user(20, 'second question') }, { seq: 21, event: answer(21, 'second answer') }], fromSeq: 20, more: true });
    expect(contents(state)).toEqual(['second question', 'second answer', 'third question', 'third answer']);
    expect(state.earlierBefore).toBe(20);
    expect(state.sessionId).toBe('s1');

    state = history.rebuild(snapshot, { events: [{ seq: 1, event: user(1, 'first question') }, { seq: 2, event: answer(2, 'first answer') }], fromSeq: 1, more: false });
    expect(contents(state)).toEqual(['first question', 'first answer', 'second question', 'second answer', 'third question', 'third answer']);
    // Everything is in.
    expect(state.earlierBefore).toBeUndefined();
  });

  it('keeps a live event that arrived while the page loaded', () => {
    const history = new EarlierHistory();
    let state = stream(history, [{ type: 'replay_window', data: { fromSeq: 30 } } as SessionEventLike, user(30, 'latest question')]);
    // The page is on its way; the agent answers meanwhile.
    state = stream(history, [answer(31, 'live answer')], state);
    state = history.rebuild(snapshot, { events: [{ seq: 10, event: user(10, 'older question') }], fromSeq: 10, more: true });
    expect(contents(state)).toEqual(['older question', 'latest question', 'live answer']);
  });

  it('starts over for another subscription', () => {
    const history = new EarlierHistory();
    stream(history, [user(5, 'from the old stream')]);
    history.reset();
    const state = history.rebuild(snapshot, { events: [], fromSeq: 1, more: false });
    expect(state.entries).toEqual([]);
  });

  it('keeps nothing when the replay had no window', () => {
    const history = new EarlierHistory();
    stream(history, [user(1, 'only question'), answer(2, 'only answer'), { type: 'replay_complete', data: { status: 'idle' } } as SessionEventLike]);
    stream(history, [user(3, 'live question'), { type: 'token', data: { delta: 'x' } } as SessionEventLike]);
    expect(history.size).toBe(0);
  });

  it('drops the deltas of a finished message and lets go of everything once the last page is in', () => {
    const history = new EarlierHistory();
    let state = stream(history, [
      { type: 'replay_window', data: { fromSeq: 30 } } as SessionEventLike,
      user(30, 'question'),
      { type: 'replay_complete', data: { status: 'idle' } } as SessionEventLike,
      { type: 'token', seq: 31, data: { delta: 'Hel' } } as SessionEventLike,
      { type: 'token', seq: 32, data: { delta: 'lo' } } as SessionEventLike,
    ]);
    expect(history.size).toBe(4);
    state = stream(history, [answer(33, 'Hello')], state);
    // The answer replaces its two deltas.
    expect(history.size).toBe(3);
    state = history.rebuild(snapshot, { events: [{ seq: 1, event: user(1, 'first') }], fromSeq: 1, more: false });
    expect(contents(state)).toEqual(['first', 'question', 'Hello']);
    expect(history.size).toBe(0);
    stream(history, [user(40, 'later')], state);
    expect(history.size).toBe(0);
  });
});
