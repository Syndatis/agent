import {
  emptyNotifications,
  notificationReducer,
  type CompletionNotice,
  type NotificationAction,
  type NotificationState,
} from '@syndatis-agent/session-view';
import { useEffect, useRef, useState } from 'react';

import { getSessionCompletions } from './api';

export const COMPLETION_POLL_MS = 5000;

export function notificationStorageKey(): string {
  return 'syndatis.completions.v1:' + (localStorage.getItem('syndatis.serverUrl') || window.location.origin);
}

function load(): NotificationState {
  try {
    const value = JSON.parse(localStorage.getItem(notificationStorageKey()) ?? 'null') as NotificationState | null;
    if (value && typeof value.baselineAt === 'string' && value.read && value.unread) return value;
  } catch { /* storage is optional */ }
  return emptyNotifications();
}

export interface CompletionNotifications {
  /** Unread finished sessions, newest first. */
  rows: CompletionNotice[];
  apply: (action: NotificationAction) => void;
  error: string;
}

/**
 * Sessions that finished since the user last looked, polled every 5 s and kept
 * in localStorage per server. The open session is read as it finishes.
 * `onPolled` sees the state before and after each poll (the desktop bell shows
 * a system notification for what is new). `skipHidden` leaves out polls while
 * the page is hidden, so a phone in a pocket does not wake for them.
 */
export function useCompletionNotifications({ openId, onPolled, skipHidden = false }: {
  openId?: string;
  onPolled?: (before: NotificationState, after: NotificationState, apply: (action: NotificationAction) => void) => void;
  skipHidden?: boolean;
} = {}): CompletionNotifications {
  const [state, setState] = useState(load);
  const current = useRef(state);
  const open = useRef(openId);
  const polled = useRef(onPolled);
  polled.current = onPolled;
  const [error, setError] = useState('');
  const apply = useRef((action: NotificationAction) => {
    current.current = notificationReducer(current.current, action);
    setState(current.current);
    try { localStorage.setItem(notificationStorageKey(), JSON.stringify(current.current)); } catch { /* storage is optional */ }
  }).current;
  useEffect(() => {
    if (open.current) apply({ type: 'read', id: open.current, at: new Date().toISOString() });
    open.current = openId;
    if (openId) apply({ type: 'read', id: openId, at: new Date().toISOString() });
  }, [openId, apply]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        if (skipHidden && document.visibilityState === 'hidden') return;
        const result = await getSessionCompletions(current.current.baselineAt, controller.signal);
        if (controller.signal.aborted) return;
        const before = current.current;
        apply({ type: 'poll', ...result, openId: open.current });
        setError('');
        polled.current?.(before, current.current, apply);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), COMPLETION_POLL_MS);
      }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [apply, skipHidden]);
  const rows = Object.values(state.unread).sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
  return { rows, apply, error };
}
