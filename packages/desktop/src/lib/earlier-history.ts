/**
 * Opening a session at a window (`/stream?window=<turns>`) replays only its
 * last turns; what came before is read a page at a time
 * (`GET /:id/earlier?before=`). The projection takes events in order and
 * drops a seq it has seen, so an older page cannot be added to it: it is
 * rebuilt instead, from the snapshot, the pages loaded so far (oldest first)
 * and every event the stream delivered, a live one that arrived while the
 * page loaded included.
 */
import {
  applyEvent,
  initialState,
  seedFromSnapshot,
  type SessionEventLike,
  type SessionSnapshotLike,
  type ViewState,
} from '@syndatis-agent/session-view';

/** One page of what came before the window, as the server sends it (an outline, oldest first). */
export interface EarlierPage {
  events: Array<{ seq: number; event: SessionEventLike }>;
  /** Where the page starts. */
  fromSeq: number;
  /** Whether anything is stored before it. */
  more: boolean;
}

export class EarlierHistory {
  /** What the stream delivered, in order. */
  private held: SessionEventLike[] = [];
  /** The pages loaded so far, oldest first. */
  private earlier: SessionEventLike[] = [];

  /** Keep a stream event for the next rebuild. Its window marker is replaced by each page's own. */
  hold(event: SessionEventLike): void {
    if (event.type !== 'replay_window') this.held.push(event);
  }

  /** Another session, or another subscription: start over. */
  reset(): void {
    this.held = [];
    this.earlier = [];
  }

  /** The projection with `page` taken in, ahead of everything loaded before it. */
  rebuild(snapshot: SessionSnapshotLike | null, page: EarlierPage): ViewState {
    this.earlier = [...page.events.map(({ seq, event }) => ({ ...event, seq: event.seq ?? seq })), ...this.earlier];
    // The snapshot names the session and its status; its messages, when it
    // carries any, are what the events rebuild.
    let state = snapshot ? seedFromSnapshot({ ...snapshot, messages: [] }) : initialState();
    state = applyEvent(state, { type: 'replay_window', data: { fromSeq: page.more ? page.fromSeq : null } } as SessionEventLike);
    for (const event of this.earlier) state = applyEvent(state, event);
    for (const event of this.held) state = applyEvent(state, event);
    return state;
  }
}
