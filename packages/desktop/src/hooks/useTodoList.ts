import { INITIAL_TODO_STATE, TodoSync, type TodoSyncState, type TodoTransport } from '@syndatis-agent/session-view';
import { useCallback, useEffect, useRef, useState } from 'react';

import { getTodoListSnapshot, getTodoSnapshot, subscribeTodoList, type TodoScopeKind } from '../lib/api';

const transport: TodoTransport = {
  snapshot: (sessionId) => getTodoSnapshot(sessionId),
  list: (address) => getTodoListSnapshot(address),
  subscribe: (lists, onChange, handlers) =>
    subscribeTodoList(lists, onChange, { onOpen: handlers.onOpen, onError: handlers.onError }),
};

/** A burst of finished TODO calls (a replayed history, a batch) is one reload. */
const SOON_MS = 150;

/**
 * How often an open panel reloads while work is in progress. `stale` turns on
 * two hours after an element was last touched, and nothing announces it.
 */
export const STALE_CHECK_MS = 5 * 60 * 1000;

export interface TodoListHandle {
  state: TodoSyncState;
  /** Load the list again now. */
  refresh: () => void;
  /** Load it again shortly, folding a burst of calls into one load. */
  refreshSoon: () => void;
  /** Put the session's own list, its task's or its project's on display. Not stored: a new window starts on the session's. */
  select: (scope: TodoScopeKind) => void;
}

/**
 * The TODO list a session works in, kept current: by the list's own
 * invalidation stream, on window focus, on a timer while work is in progress,
 * and whenever the caller says a TODO call finished (`refreshSoon`). The
 * task's or the project's list is kept beside it while the user looks at it
 * (`select`); which one is on display is held in memory and starts at the
 * session's own.
 */
export function useTodoList(sessionId: string, enabled = true): TodoListHandle {
  const [state, setState] = useState<TodoSyncState>(INITIAL_TODO_STATE);
  const syncRef = useRef<TodoSync | null>(null);
  const soonRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setState(INITIAL_TODO_STATE);
    if (!enabled) return;
    const sync = new TodoSync(sessionId, transport, setState);
    syncRef.current = sync;
    sync.start();
    const onFocus = () => sync.refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') sync.refresh();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
      if (soonRef.current) clearTimeout(soonRef.current);
      soonRef.current = null;
      sync.stop();
      if (syncRef.current === sync) syncRef.current = null;
    };
  }, [enabled, sessionId]);

  const inProgress = [state.snapshot, state.wider].some((list) => list?.elements.some((element) => element.status === 'in_progress'));
  useEffect(() => {
    if (!enabled || !inProgress) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') syncRef.current?.refresh();
    }, STALE_CHECK_MS);
    return () => clearInterval(timer);
  }, [enabled, inProgress, sessionId]);

  const refresh = useCallback(() => syncRef.current?.refresh(), []);
  const refreshSoon = useCallback(() => {
    if (soonRef.current) return;
    soonRef.current = setTimeout(() => {
      soonRef.current = null;
      syncRef.current?.refresh();
    }, SOON_MS);
  }, []);

  const select = useCallback((scope: TodoScopeKind) => syncRef.current?.select(scope), []);

  return { state, refresh, refreshSoon, select };
}
