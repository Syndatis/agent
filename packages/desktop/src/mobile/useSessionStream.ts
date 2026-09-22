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
  type SessionEventLike,
  type SessionSnapshotLike,
  type ViewState,
} from '@syndatis-agent/session-view';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';

import {
  compactSession,
  getAgentSession,
  interruptSession,
  provideSessionInput,
  resumeSession,
  sendSessionMessage,
  subscribeSession,
  type SessionSnapshot,
} from '../lib/api';

export interface SessionStream {
  state: ViewState;
  snapshot: SessionSnapshot | null;
  loading: boolean;
  /** A failure of the shell's own doing (load, send), not a run error. */
  error: string | null;
  send(text: string): Promise<void>;
  answer(option: string, params?: Record<string, unknown>): Promise<void>;
  interrupt(): Promise<void>;
  compact(): Promise<void>;
  resume(): Promise<void>;
  clearError(): void;
}

export function useSessionStream(sessionId: string): SessionStream {
  // The projection mutates in place, so it lives in a ref and a counter tells React.
  const stateRef = useRef<ViewState | null>(null);
  if (stateRef.current === null) stateRef.current = initialState();
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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
    subscribeSession(
      sessionId,
      (event) => {
        if (cancelled) return;
        stateRef.current = applyEvent(stateRef.current!, event as SessionEventLike);
        bump();
      },
      () => {
        // EventSource reconnects by itself; a banner per attempt would only flicker.
      },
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
      unsub?.();
    };
  }, [sessionId]);

  const send = useCallback(
    async (text: string) => {
      const id = pushOptimisticUser(stateRef.current!, text);
      bump();
      try {
        await sendSessionMessage(sessionId, text);
      } catch (err) {
        removeOptimisticUser(stateRef.current!, id);
        bump();
        setError(err instanceof Error ? err.message : 'Failed to send');
      }
    },
    [sessionId],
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
  const compact = useCallback(() => wrap('Failed to compact', () => compactSession(sessionId))(), [sessionId, wrap]);
  const resume = useCallback(() => wrap('Failed to resume', () => resumeSession(sessionId))(), [sessionId, wrap]);
  const clearError = useCallback(() => setError(null), []);

  return { state: stateRef.current, snapshot, loading, error, send, answer, interrupt, compact, resume, clearError };
}
