import Notifications from '@mui/icons-material/Notifications';
import type { NotificationAction, NotificationState } from '@syndatis-agent/session-view';
import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useCompletionNotifications } from '../lib/useCompletionNotifications';

import styles from './CompletionBell.module.css';
import { PendingPermissionNotices, usePermissionApprovals } from './PermissionApprovals';
import sidebar from './Sidebar.module.css';

export { notificationStorageKey } from '../lib/useCompletionNotifications';

export default function CompletionBell({ openId, onOpen }: { openId?: string; onOpen: (id: string) => void }) {
  const approvals = usePermissionApprovals();
  const opener = useRef(onOpen);
  opener.current = onOpen;
  // A system notification for what is new, while the window is in the background.
  const notify = (before: NotificationState, after: NotificationState, apply: (action: NotificationAction) => void) => {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted' || document.visibilityState !== 'hidden') return;
    for (const row of Object.values(after.unread)) {
      if (before.unread[row.id]?.finishedAt === row.finishedAt) continue;
      try {
        const notice = new Notification(row.error ? 'Session ended with an error' : 'Session finished', {
          body: row.title, tag: row.id + ':' + row.finishedAt,
        });
        notice.onclick = () => { window.focus(); apply({ type: 'read', id: row.id }); opener.current(row.id); notice.close(); };
      } catch { /* not every webview supports showing notifications */ }
    }
  };
  const { rows, apply, error } = useCompletionNotifications({ openId, onPolled: notify });
  const [expanded, setExpanded] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ top: number; left: number }>({ top: 8, left: 8 });
  const [permission, setPermission] = useState(() => typeof Notification === 'undefined' ? 'unsupported' : Notification.permission);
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
  return <div className={sidebar.commandSlot}>
    <button ref={button} className={sidebar.commandButton} aria-label={'Notifications, ' + (rows.length + approvals.pending.length) + ' unread'} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <Notifications fontSize="small" />
      <span>Notifications</span>
      {rows.length + approvals.pending.length > 0 && <strong data-testid="notification-badge" className={rows.some((row) => row.error) ? styles.errorBadge : styles.badge}>{rows.length + approvals.pending.length}</strong>}
    </button>
    {expanded && createPortal(<div ref={panel} role="dialog" className={styles.panel} style={place} aria-label="Notifications">
      <PendingPermissionNotices onOpen={onOpen} />
      <div className={styles.head}>
        <strong>Finished sessions</strong>
        <button className={styles.markAll} disabled={!rows.length} onClick={() => apply({ type: 'read-all' })}>Mark all read</button>
      </div>
      {!rows.length && <p className={styles.empty}>No unread completions.</p>}
      {rows.map((row) => <div key={row.id} className={styles.row}>
        <button className={styles.open} onClick={() => { apply({ type: 'read', id: row.id }); onOpen(row.id); setExpanded(false); }}>
          <strong>{row.title}</strong>
          <span className={styles.meta}>{row.kind} · {new Date(row.finishedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
          {row.error && <span className={styles.failed}>Ended with an error</span>}
        </button>
        <button className={styles.dismiss} aria-label={'Dismiss ' + row.title} onClick={() => apply({ type: 'read', id: row.id })}>×</button>
      </div>)}
      {permission === 'default' && <button className={styles.link} onClick={() => void Notification.requestPermission().then(setPermission)}>Enable browser notifications</button>}
      {error && <p role="status" className={styles.status}>Could not refresh notifications: {error}</p>}
    </div>, document.body)}
  </div>;
}
