import Dialog from '@mui/material/Dialog';
import type { PendingApproval } from '@syndatis-agent/permissions';
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

import { decidePermission, subscribePermissionApprovals } from '../lib/api';
import { errorText } from '../lib/error-text';

import styles from './Permissions.module.css';

interface Approvals {
  pending: PendingApproval[];
  /** Approvals the user closed the dialog on (Escape) without deciding: asked inline or from the notices instead. */
  dismissed: ReadonlySet<string>;
  error: string;
  decide: (id: string, allow: boolean) => Promise<void>;
  openSession: (id: string) => () => void;
  show: (id: string) => void;
}
const ApprovalContext = createContext<Approvals>({ pending: [], dismissed: new Set(), error: '', decide: async () => {}, openSession: () => () => {}, show: () => {} });
export const usePermissionApprovals = () => useContext(ApprovalContext);

/** A command another instance asks to run here is no session's: there is nothing to open for it. */
export const hasSession = (row: Pick<PendingApproval, 'sessionId'>): boolean => !row.sessionId.startsWith('mesh:');

export function useApprovalSession(id: string | undefined): void {
  const { openSession } = usePermissionApprovals();
  useEffect(() => id ? openSession(id) : undefined, [id, openSession]);
}

/**
 * Whether a session's question is a tool call the approval dialog already
 * asks about, so the session view need not ask it again inline. Without the
 * approvals stream (nothing pending is known) the inline form stays, and so
 * does it once the user closed the dialog on that approval.
 */
export function useAskedByApprovalDialog(sessionId: string | undefined, request: { kind?: string } | undefined): boolean {
  const { pending, dismissed } = usePermissionApprovals();
  return request?.kind === 'tool-permission' && !!sessionId && pending.some((row) => row.sessionId === sessionId && !dismissed.has(row.id));
}

export function PermissionApprovalsProvider({ children }: { children: React.ReactNode }) {
  const [pending, setPending] = useState<PendingApproval[]>([]);
  const [error, setError] = useState('');
  const [opened, setOpened] = useState<Array<{ token: symbol; id: string }>>([]);
  const openSession = useCallback((id: string) => {
    const token = Symbol();
    setOpened(rows => [...rows, { token, id }]);
    return () => { setOpened(rows => rows.filter(row => row.token !== token)); };
  }, []);
  const [selected, select] = useState<string>();
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  // Opened from a notice: shown again even after Escape closed it.
  const show = useCallback((id: string | undefined) => {
    select(id);
    if (id) setDismissed(prev => { const next = new Set(prev); next.delete(id); return next; });
  }, []);
  const [busy, setBusy] = useState(false);
  // A failed decision, kept apart from the stream's state: it must not leave Allow disabled until another approval changes.
  const [decideError, setDecideError] = useState('');
  const known = useRef(new Set<string>());
  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void subscribePermissionApprovals(snapshot => {
      if (disposed) return;
      setPending(snapshot.pending);
      setDismissed(prev => new Set(snapshot.pending.filter(row => prev.has(row.id)).map(row => row.id)));
      setError('');
      for (const row of snapshot.pending) {
        if (!known.current.has(row.id) && typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.visibilityState === 'hidden') {
          try {
            const notice = new Notification('Tool call needs approval', { body: `${row.sessionTitle}: ${row.tool.name}`, tag: row.id });
            notice.onclick = () => { window.focus(); show(row.id); notice.close(); };
          } catch { /* Browser notifications are optional. */ }
        }
      }
      known.current = new Set(snapshot.pending.map(row => row.id));
    }, () => { if (!disposed) setError('Approval notifications disconnected. Reconnecting…'); }).then(stop => {
      if (disposed) stop(); else unsubscribe = stop;
    }).catch(() => { if (!disposed) setError('Could not connect to approval notifications. Reload to reconnect.'); });
    return () => { disposed = true; unsubscribe?.(); };
  }, [show]);
  const decide = useCallback(async (id: string, allow: boolean) => {
    await decidePermission(id, allow);
    setPending(rows => rows.filter(row => row.id !== id));
    show(undefined);
  }, [show]);
  const row = pending.find(item => item.id === selected && !dismissed.has(item.id)) ??
    pending.find(item => item.sessionId === opened[opened.length - 1]?.id && !dismissed.has(item.id));
  const rowId = row?.id;
  useEffect(() => { setDecideError(''); }, [rowId]);
  const submit = async (allow: boolean) => {
    if (!row || busy) return;
    setBusy(true);
    setDecideError('');
    try { await decide(row.id, allow); }
    catch (err) { setDecideError(errorText(err)); }
    finally { setBusy(false); }
  };
  // Escape (or Not now, where there is no Escape key: a phone) closes the
  // dialog without deciding; the call keeps waiting, listed under the
  // notices and asked in its session.
  const later = () => {
    if (!row) return;
    setDismissed(prev => new Set(prev).add(row.id));
    if (selected === row.id) select(undefined);
  };
  const dismiss = (_event: unknown, reason: 'escapeKeyDown' | 'backdropClick') => {
    if (reason === 'escapeKeyDown') later();
  };
  return <ApprovalContext.Provider value={{ pending, dismissed, error, decide, openSession, show }}>
    {children}
    {row && <Dialog open onClose={dismiss} aria-labelledby="permission-title" aria-describedby="permission-reason" maxWidth="md" slotProps={{ paper: { role: 'alertdialog', className: styles.dialog } }} sx={{ zIndex: 1800 }}>
        <h2 id="permission-title">Approve tool call?</h2>
        <p>{row.sessionTitle} · <strong>{row.tool.name}</strong></p>
        <p id="permission-reason">{row.reason}</p>
        <pre className={styles.arguments}>{JSON.stringify(row.tool.arguments, null, 2)}</pre>
        {row.scores && <table className={styles.scores}><thead><tr><th>Risk</th><th>Score</th><th>Threshold</th></tr></thead><tbody>
          {Object.entries(row.scores).map(([key, score]) => <tr key={key}><td>{key}</td><td>{score.toFixed(3)}</td><td>{row.thresholds[key as keyof typeof row.thresholds]}</td></tr>)}
        </tbody></table>}
        <p>Allow applies to this call once. Permission rules still apply.</p>
        {(decideError || error) && <p role="alert">{decideError || error}</p>}
        <div className={styles.actions}>
          <button className={styles.later} disabled={busy} onClick={later} title="Close without deciding: the call keeps waiting, and its session asks again">Not now</button>
          <button autoFocus disabled={busy} onClick={() => void submit(false)}>Deny</button>
          <button className={styles.primary} disabled={busy || !!error} onClick={() => void submit(true)}>Allow once</button>
        </div>
    </Dialog>}
  </ApprovalContext.Provider>;
}

export function PendingPermissionNotices({ onOpen }: { onOpen: (sessionId: string) => void }) {
  const { pending, show, error } = usePermissionApprovals();
  return <div>
    {pending.length > 0 && <strong>Tool approvals ({pending.length})</strong>}
    {pending.map(row => <div key={row.id} className={styles.notice}>
      <button onClick={() => { if (hasSession(row)) onOpen(row.sessionId); show(row.id); }}>{row.sessionTitle}: {row.tool.name}</button>
      <span>{row.reason}</span>
    </div>)}
    {error && <p role="status">{error}</p>}
  </div>;
}
