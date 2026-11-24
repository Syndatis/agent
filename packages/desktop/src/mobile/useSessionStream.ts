/**
 * A session, live, for the mobile shell: the shared transcript projection
 * fed from the snapshot and the SSE stream, plus the three things the user
 * can do to it — send, answer a question, stop.
 *
 * The desktop view keeps a second reducer beside the projection for its
 * inspector panes (execution log, graph, memory). The phone shows none of
 * those, so the projection is the whole state here.
 */
import {
  applyEvent,
  initialState,
  pushOptimisticUser,
  removeOptimisticUser,
  seedFromSnapshot,
  type DeliveryMode,
  type SessionAttachment,
  type SessionEventLike,
  type SessionSnapshotLike,
  type ViewState,
} from '@syndatis-agent/session-view';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';

import {
  cancelQueuedMessage,
  compactSession,
  getAgentSession,
  getEarlierEvents,
  interruptSession,
  provideSessionInput,
  resumeSession,
  sendSessionMessage,
  subscribeSession,
  type SessionSnapshot,
} from '../lib/api';
import { EarlierHistory, type EarlierPage } from '../lib/earlier-history';

import { splitAttachments } from './attachments';

/** How long the stream may go quiet before a replay without a marker is taken as done. */
export const REPLAY_QUIET_MS = 1500;

/**
 * While the history replays, the screen is redrawn at most this often. A
 * redraw per replayed event re-rendered the whole transcript hundreds of
 * times: 1.3 s of main thread for a long chat on a 4x-throttled CPU.
 */
export const REPLAY_RENDER_MS = 200;

/**
 * A session opens at its last few turns, at most this many events: a Codex
 * chat replayed whole was 19,000 events and 10 MB even in outline, and the
 * phone took minutes to take it in. Earlier turns load a page at a time.
 */
export const REPLAY_WINDOW = { turns: 3, events: 800 } as const;
export const EARLIER_PAGE = { turns: 10, events: 800 } as const;

/** The history before the window: being loaded, or why it could not be. */
export interface EarlierState {
  loading: boolean;
  error: string | null;
  /** Counts the pages taken in, so a view can keep its scroll position across one. */
  generation: number;
}

export interface SessionStream {
  state: ViewState;
  snapshot: SessionSnapshot | null;
  loading: boolean;
  /** A failure of the shell's own doing (load, send), not a run error. */
  error: string | null;
  /**
   * The server is still replaying the session's history into the stream.
   * Entries arrive as if live, with bubbles open and delegations in
   * flight, so the screen says so instead of looking like a running chat.
   */
  replaying: boolean;
  /** Loading what came before the window (`state.earlierBefore` says there is some). */
  earlier: EarlierState;
  loadEarlier(): Promise<void>;
  /**
   * Resolves true once the server took the message; false after a failure
   * the stream reported. `delivery` is for a busy chat: the message waits
   * (queue) or goes into the running turn (steer), and is shown in
   * `state.queued` rather than echoed until it is delivered.
   */
  send(text: string, attachments?: SessionAttachment[], delivery?: DeliveryMode): Promise<boolean>;
  /** Take back a message the busy chat has not delivered yet. */
  cancelQueued(queueId: string): Promise<void>;
  answer(option: string, params?: Record<string, unknown>): Promise<void>;
  interrupt(): Promise<void>;
  compact(): Promise<void>;
  resume(): Promise<void>;
  clearError(): void;
}

export interface SessionStreamOptions {
  /** Every event of the stream, replayed ones included, after the projection took it. */
  onEvent?: (event: { type?: string; data?: unknown }) => void;
}

export function useSessionStream(sessionId: string, options: SessionStreamOptions = {}): SessionStream {
  const onEventRef = useRef(options.onEvent);
  onEventRef.current = options.onEvent;
  // The projection mutates in place, so it lives in a ref and a counter tells React.
  const stateRef = useRef<ViewState | null>(null);
  if (stateRef.current === null) stateRef.current = initialState();
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [replaying, setReplaying] = useState(true);
  // What the stream delivered and the earlier pages loaded, for a rebuild with the next page.
  const history = useRef(new EarlierHistory());
  const [earlier, setEarlier] = useState<EarlierState>({ loading: false, error: null, generation: 0 });
  const earlierLoading = useRef(false);

  useEffect(() => {
    stateRef.current = initialState();
    setSnapshot(null);
    setLoading(true);
    setError(null);
    let alive = true;
    getAgentSession(sessionId)
      .then((s) => {
        if (!alive) return;
        setSnapshot(s);
        // Whatever the stream already reduced wins: it came from the same log.
        if (stateRef.current!.entries.length === 0) {
          stateRef.current = seedFromSnapshot(s as SessionSnapshotLike);
        }
        bump();
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : 'Failed to load session');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [sessionId]);

  useEffect(() => {
    let cancelled = false;
    let unsub: (() => void) | undefined;
    setReplaying(true);
    history.current.reset();
    earlierLoading.current = false;
    setEarlier({ loading: false, error: null, generation: 0 });
    // The server marks the end of its replay; failing that (an older server,
    // a dropped stream), a pause in the flow of replayed events ends it too.
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let inReplay = true;
    let redraw: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      if (redraw) clearTimeout(redraw);
      redraw = undefined;
      bump();
    };
    // Live events redraw at once; replayed ones are drawn in batches.
    const scheduleBump = () => {
      if (!inReplay) bump();
      else redraw ??= setTimeout(flush, REPLAY_RENDER_MS);
    };
    const endReplay = () => {
      inReplay = false;
      setReplaying(false);
      flush();
    };
    const settle = () => {
      if (quiet) clearTimeout(quiet);
      quiet = setTimeout(() => {
        if (!cancelled) endReplay();
      }, REPLAY_QUIET_MS);
    };
    settle();
    subscribeSession(
      sessionId,
      (event) => {
        if (cancelled) return;
        history.current.hold(event as SessionEventLike);
        if (event.type === 'replay_complete') {
          if (quiet) clearTimeout(quiet);
          // It carries the session's status as the replay ends.
          stateRef.current = applyEvent(stateRef.current!, event as SessionEventLike);
          endReplay();
          return;
        }
        if (inReplay) settle();
        stateRef.current = applyEvent(stateRef.current!, event as SessionEventLike);
        scheduleBump();
        onEventRef.current?.(event as { type?: string; data?: unknown });
      },
      () => {
        // EventSource reconnects by itself; a banner per attempt would only flicker.
      },
      // Finished subagent runs come closed, long results cut, and only the
      // last few turns: a phone took minutes on a full replay.
      { outline: true, window: REPLAY_WINDOW.turns, windowEvents: REPLAY_WINDOW.events },
    )
      .then((u) => {
        if (cancelled) u();
        else unsub = u;
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to subscribe');
      });
    return () => {
      cancelled = true;
      if (quiet) clearTimeout(quiet);
      if (redraw) clearTimeout(redraw);
      unsub?.();
    };
  }, [sessionId]);

  // The page before the window, taken in by rebuilding the projection; a live
  // event that arrives meanwhile is held, so the rebuild has it too.
  const loadEarlier = useCallback(async () => {
    const before = stateRef.current!.earlierBefore;
    if (!before || earlierLoading.current) return;
    earlierLoading.current = true;
    setEarlier((e) => ({ ...e, loading: true, error: null }));
    try {
      const page = await getEarlierEvents(sessionId, before, EARLIER_PAGE.turns, EARLIER_PAGE.events);
      // Another session opened meanwhile, or the stream started over.
      if (stateRef.current!.earlierBefore !== before) return;
      stateRef.current = history.current.rebuild(snapshot as SessionSnapshotLike | null, page as EarlierPage);
      setEarlier((e) => ({ loading: false, error: null, generation: e.generation + 1 }));
      bump();
    } catch (err) {
      setEarlier((e) => ({ ...e, loading: false, error: err instanceof Error ? err.message : 'Failed to load earlier messages' }));
    } finally {
      earlierLoading.current = false;
    }
  }, [sessionId, snapshot]);

  // A chat takes a message while it works; an idle one ignores how and starts a turn.
  const takesWhileBusy = snapshot?.type === 'chat';
  const send = useCallback(
    async (text: string, attachments?: SessionAttachment[], delivery?: DeliveryMode) => {
      const files = attachments && attachments.length > 0 ? attachments : undefined;
      // A busy chat holds the message (state.queued) until it is delivered: no echo.
      const id = delivery ? undefined : pushOptimisticUser(stateRef.current!, text, files ? splitAttachments(files) : undefined);
      if (id) bump();
      try {
        // A chat that turned busy before this client heard of it queues the message rather than refusing it.
        await sendSessionMessage(sessionId, text, files, undefined, delivery ?? (takesWhileBusy ? 'queue' : undefined));
        return true;
      } catch (err) {
        if (id) {
          removeOptimisticUser(stateRef.current!, id);
          bump();
        }
        setError(err instanceof Error ? err.message : 'Failed to send');
        return false;
      }
    },
    [sessionId, takesWhileBusy],
  );

  const wrap = useCallback(
    (fallback: string, fn: () => Promise<unknown>) => async () => {
      try {
        await fn();
      } catch (err) {
        setError(err instanceof Error ? err.message : fallback);
      }
    },
    [],
  );

  const answer = useCallback(
    async (option: string, params?: Record<string, unknown>) => {
      await wrap('Failed to answer', () => provideSessionInput(sessionId, option, params))();
    },
    [sessionId, wrap],
  );
  const interrupt = useCallback(
    () => wrap('Failed to stop', () => interruptSession(sessionId, 'User interrupt'))(),
    [sessionId, wrap],
  );
  const cancelQueued = useCallback(
    (queueId: string) => wrap('Failed to take the message back', () => cancelQueuedMessage(sessionId, queueId))(),
    [sessionId, wrap],
  );
  const compact = useCallback(() => wrap('Failed to compact', () => compactSession(sessionId))(), [sessionId, wrap]);
  const resume = useCallback(() => wrap('Failed to resume', () => resumeSession(sessionId))(), [sessionId, wrap]);
  const clearError = useCallback(() => setError(null), []);

  return { state: stateRef.current, snapshot, loading, error, replaying, earlier, loadEarlier, send, cancelQueued, answer, interrupt, compact, resume, clearError };
}
