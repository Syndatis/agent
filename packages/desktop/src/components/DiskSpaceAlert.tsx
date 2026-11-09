import Storage from '@mui/icons-material/Storage';
import React, { useEffect, useState } from 'react';

import { getDiskStatus, type DiskStatus } from '../lib/api';

import styles from './DiskSpaceAlert.module.css';
import sidebar from './Sidebar.module.css';

/** How often the sidebar asks whether a disk is low. */
const POLL_MS = 60_000;

/**
 * Shown beside the notifications while a disk the harness stores data on is
 * low, or its cleanup runs; nothing otherwise. Opens the disk-space panel.
 */
export default function DiskSpaceAlert({ onOpen }: { onOpen: () => void }) {
  const [status, setStatus] = useState<DiskStatus>();
  useEffect(() => {
    let alive = true;
    // A server without /api/disk, or one that is restarting, shows no alert.
    const load = async () => {
      try {
        const next = await getDiskStatus();
        if (alive) setStatus(next);
      } catch { /* no alert */ }
    };
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  const lowest = status?.disks.filter((disk) => disk.low).sort((a, b) => a.freePercent - b.freePercent)[0];
  const cleaning = status?.cleanups.some((run) => run.status === 'running' || run.status === 'waiting-input') ?? false;
  if (!lowest && !cleaning) return null;
  const label = lowest
    ? `Disk space low: ${lowest.mount} has ${lowest.freePercent.toFixed(1)}% free${cleaning ? '; cleaning up' : ''}`
    : 'Disk cleanup running';
  return <div className={sidebar.commandSlot}>
    <button type="button" className={`${sidebar.commandButton} ${lowest ? styles.low : styles.cleaning}`} title={label} aria-label={label} onClick={onOpen}>
      <Storage fontSize="small" />
      <span>{label}</span>
      {lowest && <strong className={styles.badge}>{Math.floor(lowest.freePercent)}%</strong>}
    </button>
  </div>;
}
