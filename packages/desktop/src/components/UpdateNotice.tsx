import SystemUpdateAlt from '@mui/icons-material/SystemUpdateAlt';
import React, { useEffect, useState } from 'react';

import { getUpdateStatus, type UpdateStatus } from '../lib/api';

import sidebar from './Sidebar.module.css';
import styles from './UpdateNotice.module.css';

/** How often the sidebar asks; the answer is the server's last check, not a new fetch. */
const POLL_MS = 60_000;

/** The server's update status, asked for now and every `pollMs` while the page is visible. Undefined on a server without /api/updates. */
export function useUpdateStatus(pollMs = POLL_MS): UpdateStatus | undefined {
  const [status, setStatus] = useState<UpdateStatus>();
  useEffect(() => {
    let alive = true;
    // A server without the route, or one that is restarting, shows nothing.
    const load = async () => {
      try {
        const next = await getUpdateStatus();
        if (alive) setStatus(next);
      } catch { /* nothing to show */ }
    };
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, pollMs);
    return () => { alive = false; clearInterval(timer); };
  }, [pollMs]);
  return status;
}

export const isUpdating = (status: UpdateStatus | undefined): boolean =>
  status?.update?.state === 'updating' || status?.update?.state === 'restarting';

export interface UpdateNoticeText {
  label: string;
  tone: 'available' | 'busy' | 'failed';
}

/** What to tell the user about updates, or null while the server runs the newest commit and nothing is under way. */
export function updateNotice(status: UpdateStatus | undefined): UpdateNoticeText | null {
  if (!status) return null;
  if (isUpdating(status)) return { label: `Updating the server: ${status.update!.step ?? 'starting'}`, tone: 'busy' };
  if (status.behind === 0) return null;
  if (status.update?.state === 'failed' && status.update.to === status.upstream) return { label: `Server update failed at "${status.update.step}"`, tone: 'failed' };
  const commits = `${status.behind} new commit${status.behind === 1 ? '' : 's'}`;
  return { label: status.waitingFor > 0 ? `${commits} upstream; the update waits for running sessions` : `${commits} upstream`, tone: 'available' };
}

/** Shown beside the notifications while upstream has commits the server lacks, or an update runs; opens the updates panel. */
export default function UpdateNotice({ onOpen }: { onOpen: () => void }) {
  const status = useUpdateStatus();
  const notice = updateNotice(status);
  if (!notice) return null;
  return <div className={sidebar.commandSlot}>
    <button type="button" className={`${sidebar.commandButton} ${styles[notice.tone]}`} title={notice.label} aria-label={notice.label} onClick={onOpen}>
      <SystemUpdateAlt fontSize="small" />
      <span>{notice.label}</span>
      {notice.tone === 'available' && <strong className={styles.badge}>{status!.behind}</strong>}
    </button>
  </div>;
}
