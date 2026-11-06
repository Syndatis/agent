import Notifications from '@mui/icons-material/Notifications';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { getSessionCompletions } from '../lib/api';
import { emptyNotifications, notificationReducer, type NotificationAction, type NotificationState } from '../lib/completion-notifications';

import styles from './CompletionBell.module.css';
import sidebar from './Sidebar.module.css';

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

export default function CompletionBell({ openId, onOpen }: { openId?: string; onOpen: (id: string) => void }) {
  const [state, setState] = useState(load);
  const current = useRef(state);
  const open = useRef(openId);
  const [expanded, setExpanded] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ top: number; left: number }>({ top: 8, left: 8 });
  const [error, setError] = useState('');
  const [permission, setPermission] = useState(() => typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
  const apply = (action: NotificationAction) => {
    current.current = notificationReducer(current.current, action);
    setState(current.current);
    try { localStorage.setItem(notificationStorageKey(), JSON.stringify(current.current)); } catch { /* storage is optional */ }
  };
  useEffect(() => {
    if (open.current) apply({ type: 'read', id: open.current, at: new Date().toISOString() });
    open.current = openId;
    if (openId) apply({ type: 'read', id: openId, at: new Date().toISOString() });
  }, [openId]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await getSessionCompletions(current.current.baselineAt, controller.signal);
        if (controller.signal.aborted) return;
        const before = current.current;
        apply({ type: 'poll', ...result, openId: open.current });
        setError('');
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.visibilityState === 'hidden') {
          for (const row of Object.values(current.current.unread)) {
            if (before.unread[row.id]?.finishedAt === row.finishedAt) continue;
            try {
              const notice = new Notification(row.error ? 'Session ended with an error' : 'Session finished', {
                body: row.title, tag: row.id + ':' + row.finishedAt,
              });
              notice.onclick = () => { window.focus(); apply({ type: 'read', id: row.id }); onOpen(row.id); notice.close(); };
            } catch { /* not every webview supports showing notifications */ }
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 5000);
      }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [onOpen]);
  // The panel is drawn in document.body, beside the sidebar and level with the
  // bell: inside the sidebar it took the rail's light-gray text and was cut
  // off at its edge (`overflow-x: hidden`), under the main pane.
  useLayoutEffect(() => {
    if (!expanded) return;
    const measure = () => {
      const anchor = button.current?.getBoundingClientRect();
      if (!anchor) return;
      const rail = button.current?.closest('.' + sidebar.sidebar)?.getBoundingClientRect();
      const left = Math.min((rail?.right ?? anchor.right) + 8, Math.max(8, window.innerWidth - 348));
      setPlace({ top: Math.max(8, Math.min(anchor.top, window.innerHeight - 240)), left });
    };
    measure();
    const close = (event: Event) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !button.current?.contains(target)) setExpanded(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setExpanded(false); };
    window.addEventListener('resize', measure);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('resize', measure);
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [expanded]);
  const rows = Object.values(state.unread).sort((a, b) => b.finishedAt.localeCompare(a.finishedAt));
  return <div className={sidebar.commandSlot}>
    <button ref={button} className={sidebar.commandButton} aria-label={'Notifications, ' + rows.length + ' unread'} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <Notifications fontSize="small" />
      <span>Notifications</span>
      {rows.length > 0 && <strong data-testid="notification-badge" className={rows.some((row) => row.error) ? styles.errorBadge : styles.badge}>{rows.length}</strong>}
    </button>
    {expanded && createPortal(<div ref={panel} role="dialog" className={styles.panel} style={place} aria-label="Finished sessions">
      <div className={styles.head}>
        <strong>Finished sessions</strong>
        <button className={styles.markAll} disabled={!rows.length} onClick={() => apply({ type: 'read-all' })}>Mark all read</button>
      </div>
      {!rows.length && <p className={styles.empty}>No unread completions.</p>}
      {rows.map((row) => <div key={row.id} className={styles.row}>
        <button className={styles.open} onClick={() => { apply({ type: 'read', id: row.id }); onOpen(row.id); setExpanded(false); }}>
          <strong>{row.title}</strong>
          <span className={styles.meta}>{row.kind} · {new Date(row.finishedAt).toLocaleString()}</span>
          {row.error && <span className={styles.failed}>Ended with an error</span>}
        </button>
        <button className={styles.dismiss} aria-label={'Dismiss ' + row.title} onClick={() => apply({ type: 'read', id: row.id })}>×</button>
      </div>)}
      {permission === 'default' && <button className={styles.link} onClick={() => void Notification.requestPermission().then(setPermission)}>Enable browser notifications</button>}
      {error && <p role="status" className={styles.status}>Could not refresh notifications: {error}</p>}
    </div>, document.body)}
  </div>;
}
