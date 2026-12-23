/**
 * Tool calls waiting for the user's approval, as cards on the phone's Now:
 * the session that asks, the tool, why it was stopped and its arguments, with
 * Allow once and Deny on the card itself. Open shows the session, where the
 * same question waits (in the dialog, or inline once Not now closed it).
 */
import type { PendingApproval } from '@syndatis-agent/permissions';
import type { DashboardTask } from '@syndatis-agent/session-view';
import React, { useState } from 'react';

import { hasSession, usePermissionApprovals } from '../components/PermissionApprovals';
import { relativeTime } from '../lib/dashboard-format';
import { errorText } from '../lib/error-text';

import styles from './now.module.css';

/**
 * What waits on the user: the tasks that ask a question, plus approvals in
 * sessions none of those tasks already counts (an approval is a question too).
 */
export function needYouCount(running: readonly DashboardTask[], pending: ReadonlyArray<Pick<PendingApproval, 'sessionId'>>): number {
  const asking = running.filter((task) => task.state === 'needs-input');
  const counted = new Set(asking.flatMap((task) => [task.id, ...task.active.map((s) => s.id)]));
  return asking.length + pending.filter((row) => !counted.has(row.sessionId)).length;
}

/** The risks scored above their thresholds, worst first: what made the reviewer stop the call. */
export function risksOver(row: Pick<PendingApproval, 'scores' | 'thresholds'>): Array<{ risk: string; score: number; threshold: number }> {
  if (!row.scores) return [];
  return Object.entries(row.scores)
    .map(([risk, score]) => ({ risk, score, threshold: row.thresholds[risk as keyof PendingApproval['thresholds']] }))
    .filter((r) => typeof r.threshold === 'number' && r.score > r.threshold)
    .sort((a, b) => b.score - a.score);
}

export const ApprovalCards: React.FC<{ onOpenSession: (id: string) => void }> = ({ onOpenSession }) => {
  const { pending, decide, error } = usePermissionApprovals();
  const [busy, setBusy] = useState<Record<string, 'allow' | 'deny'>>({});
  const [failed, setFailed] = useState<Record<string, string>>({});
  if (pending.length === 0 && !error) return null;

  const answer = async (row: PendingApproval, allow: boolean) => {
    setBusy((prev) => ({ ...prev, [row.id]: allow ? 'allow' : 'deny' }));
    setFailed(({ [row.id]: _gone, ...rest }) => rest);
    try {
      await decide(row.id, allow);
    } catch (err) {
      setFailed((prev) => ({ ...prev, [row.id]: errorText(err) }));
    } finally {
      setBusy(({ [row.id]: _done, ...rest }) => rest);
    }
  };

  return (
    <section className={styles.section} id="approvals" data-testid="m-approvals">
      <div className={styles.sectionHead}><h2>Tool approvals</h2><span>{pending.length}</span></div>
      {error && <p className={styles.cardError} role="status">{error}</p>}
      {pending.map((row) => {
        const doing = busy[row.id];
        const over = risksOver(row);
        return (
          <article key={row.id} className={styles.card} data-state="needs-input" data-testid="m-approval">
            <div className={styles.cardTop}>
              <span className={styles.cardTitle}>{row.sessionTitle || row.sessionId}</span>
              <time className={styles.cardTime} dateTime={row.createdAt}>{relativeTime(row.createdAt)}</time>
            </div>
            <div className={styles.chips}>
              <span className={`${styles.chip} ${styles.chipState}`} data-state="needs-input">Needs approval</span>
              <span className={styles.chip}>{row.tool.name}</span>
            </div>
            <p className={styles.approvalReason}>{row.reason}</p>
            <pre className={styles.approvalArgs} aria-label="Arguments">{JSON.stringify(row.tool.arguments, null, 2)}</pre>
            {over.length > 0 && (
              <p className={styles.approvalRisks}>
                {over.map((r) => `${r.risk} ${r.score.toFixed(2)} > ${r.threshold}`).join(' · ')}
              </p>
            )}
            {failed[row.id] && <p className={styles.cardError} role="alert">{failed[row.id]}</p>}
            <div className={styles.actions}>
              {hasSession(row) && <button type="button" className={styles.btn} onClick={() => onOpenSession(row.sessionId)} disabled={!!doing}>
                Open
              </button>}
              <button type="button" className={styles.btn} onClick={() => void answer(row, false)} disabled={!!doing}>
                {doing === 'deny' ? 'Denying…' : 'Deny'}
              </button>
              <button type="button" className={`${styles.btn} ${styles.btnBrand}`} onClick={() => void answer(row, true)} disabled={!!doing}>
                {doing === 'allow' ? 'Allowing…' : 'Allow once'}
              </button>
            </div>
          </article>
        );
      })}
    </section>
  );
};
