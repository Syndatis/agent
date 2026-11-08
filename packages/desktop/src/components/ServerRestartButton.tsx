import RestartAlt from '@mui/icons-material/RestartAlt';
import React, { useEffect, useRef, useState } from 'react';

import { restartServer, waitForServerRestart } from '../lib/api';

import styles from './Sidebar.module.css';

export default function ServerRestartButton() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const restart = async () => {
    setBusy(true);
    setError('');
    const controller = new AbortController();
    abort.current = controller;
    try {
      const scheduled = await restartServer(AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]));
      await waitForServerRestart(scheduled.bootId, controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return <div className={styles.commandSlot}>
    <button className={`${styles.commandButton} ${busy ? styles.commandBusy : ''}`} disabled={busy} onClick={() => void restart()} title={busy ? 'Restarting…' : 'Restart server'}>
      <RestartAlt fontSize="small" /><span>{busy ? 'Restarting…' : 'Restart server'}</span>
    </button>
    {error && <p role="alert" className={`${styles.historyError} ${styles.commandError}`}>{error}</p>}
  </div>;
}
