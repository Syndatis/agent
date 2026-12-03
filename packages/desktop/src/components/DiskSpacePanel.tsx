import { usableTextConnections } from '@syndatis-agent/core/types/connection';
import React, { useCallback, useEffect, useState } from 'react';

import {
  getConnections,
  getDiskStatus,
  saveDiskSettings,
  startDiskCleanup,
  type ConnectionConfig,
  type DiskConfig,
  type DiskStatus,
  type ReclaimKind,
} from '../lib/api';
import { errorText } from '../lib/error-text';

import styles from './DiskSpacePanel.module.css';
import ModalBackdrop from './ModalBackdrop';

const KINDS: Array<{ kind: ReclaimKind; label: string; hint: string }> = [
  { kind: 'build-trees', label: 'Build trees', hint: 'gitignored build/dist/target folders in checkouts, untouched for a week' },
  { kind: 'scratch-logs', label: 'Scratch and spilled logs', hint: '.synagent/scratch, .synagent/logs, ~/.synagent/logs' },
];

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
const percent = (value: number) => `${value.toFixed(1)}%`;
const running = (status: string) => status === 'running' || status === 'waiting-input';

/** The settings as the form edits them: numbers as typed, paths one per line. */
interface SettingsForm {
  enabled: boolean;
  thresholdPercent: string;
  checkMinutes: string;
  minAgeMinutes: string;
  cooldownMinutes: string;
  workingDirectories: boolean;
  paths: string;
  kinds: ReclaimKind[];
  connectionId: string;
}

function formOf(config: DiskConfig): SettingsForm {
  return {
    enabled: config.enabled,
    thresholdPercent: String(config.thresholdPercent),
    checkMinutes: String(config.checkMinutes),
    minAgeMinutes: String(config.minAgeMinutes),
    cooldownMinutes: String(config.cooldownMinutes),
    workingDirectories: config.workingDirectories,
    paths: config.paths.join('\n'),
    kinds: [...config.kinds],
    connectionId: config.connectionId ?? '',
  };
}

/** The disks the harness stores data on, their cleanups, and the settings that govern both. */
export default function DiskSpacePanel({ onClose, onOpenSession }: { onClose: () => void; onOpenSession?: (sessionId: string) => void }) {
  const [status, setStatus] = useState<DiskStatus>();
  const [form, setForm] = useState<SettingsForm>();
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [busy, setBusy] = useState<'' | 'check' | 'save' | 'cleanup'>('');
  /** Why the last action failed; stays until the next action. */
  const [error, setError] = useState('');
  /** Why the last reading failed; the next reading that succeeds clears it. */
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try {
      const next = await getDiskStatus();
      setStatus(next);
      setLoadError('');
      setForm((current) => current ?? formOf(next.config));
    } catch (err) {
      setLoadError(errorText(err));
    }
  }, []);

  useEffect(() => {
    void load();
    getConnections()
      .then((all) => setConnections(usableTextConnections(all)))
      .catch(() => {});
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 10_000);
    return () => clearInterval(timer);
  }, [load]);

  const act = async (kind: typeof busy, run: () => Promise<string | void>) => {
    setBusy(kind);
    setError('');
    setNotice('');
    try {
      const message = await run();
      if (message) setNotice(message);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy('');
    }
  };

  const save = () => act('save', async () => {
    if (!form) return;
    const next = await saveDiskSettings({
      enabled: form.enabled,
      thresholdPercent: Number(form.thresholdPercent),
      checkMinutes: Number(form.checkMinutes),
      minAgeMinutes: Number(form.minAgeMinutes),
      cooldownMinutes: Number(form.cooldownMinutes),
      workingDirectories: form.workingDirectories,
      paths: form.paths.split('\n').map((line) => line.trim()).filter(Boolean),
      kinds: form.kinds,
      connectionId: form.connectionId || null,
    });
    setStatus(next);
    setForm(formOf(next.config));
    return 'Settings saved.';
  });

  const cleanup = () => act('cleanup', async () => {
    const run = await startDiskCleanup();
    await load();
    if (run.sessionId && onOpenSession) onOpenSession(run.sessionId);
    return `Cleanup of ${run.mount} started.`;
  });

  const check = () => act('check', async () => { await load(); });

  const update = <K extends keyof SettingsForm>(key: K, value: SettingsForm[K]) =>
    setForm((current) => (current ? { ...current, [key]: value } : current));
  const cleaning = status?.cleanups.some((run) => running(run.status)) ?? false;

  return <ModalBackdrop onDismiss={onClose} disabled={busy !== ''}>
    <div className={styles.panel} role="dialog" aria-modal="true" aria-labelledby="disk-title">
      <h2 id="disk-title">Disk space</h2>
      <p className={styles.hint}>
        A disk the harness stores data on is low below {status ? percent(status.config.thresholdPercent) : '…'} free. Then a cleanup run
        removes only what sessions are told is disposable (scratch, logs, idle build trees), never anything modified in
        the last {status?.config.minAgeMinutes ?? '…'} minutes. Sessions keep results in <code>.synagent/artifacts</code>, which a cleanup never
        touches, and a file named <code>.synagent-keep</code> protects any folder it sits in.
      </p>

      <section aria-label="Disks">
        {!status && !loadError && <p className={styles.hint}>Measuring…</p>}
        {status?.error && <p className={styles.error}>{status.error}</p>}
        {status?.disks.map((disk) => <div key={disk.device} className={`${styles.disk} ${disk.low ? styles.low : ''}`} title={disk.paths.join('\n')}>
          <span className={styles.mount}>{disk.mount}</span>
          <span className={styles.bar} aria-hidden="true"><span style={{ width: `${Math.min(100, 100 - disk.freePercent)}%` }} /></span>
          <span>{gb(disk.freeBytes)} free of {gb(disk.totalBytes)} ({percent(disk.freePercent)})</span>
          {disk.low && <strong className={styles.badge}>Low</strong>}
        </div>)}
        {status && status.disks.length === 0 && !status.error && <p className={styles.hint}>{status.checkedAt ? 'No watched path exists.' : 'Not measured yet.'}</p>}
      </section>

      <section aria-label="Cleanups">
        <h3>Cleanups</h3>
        {status && status.cleanups.length === 0 && <p className={styles.hint}>None yet.</p>}
        {status?.cleanups.slice(0, 5).map((run) => <div key={run.startedAt + run.device} className={styles.run}>
          <span>{new Date(run.startedAt).toLocaleString()}</span>
          <span>{run.mount} · {run.trigger === 'auto' ? 'automatic' : 'by hand'}</span>
          <span className={run.error ? styles.errorText : undefined}>{run.error ?? run.status}</span>
          {run.sessionId && onOpenSession && <button type="button" onClick={() => onOpenSession(run.sessionId!)}>Open</button>}
        </div>)}
      </section>

      {form && <fieldset className={styles.settings} disabled={busy !== ''}>
        <legend>Settings</legend>
        <label className={styles.check}><input type="checkbox" checked={form.enabled} onChange={(e) => update('enabled', e.target.checked)} />Watch disk space and clean up automatically</label>
        <div className={styles.grid}>
          <label>Low below (% free)<input type="number" min={0.1} max={50} step={0.5} value={form.thresholdPercent} onChange={(e) => update('thresholdPercent', e.target.value)} /></label>
          <label>Check every (min)<input type="number" min={1} max={1440} value={form.checkMinutes} onChange={(e) => update('checkMinutes', e.target.value)} /></label>
          <label>Keep anything newer than (min)<input type="number" min={0} max={10080} value={form.minAgeMinutes} onChange={(e) => update('minAgeMinutes', e.target.value)} /></label>
          <label>Between automatic cleanups (min)<input type="number" min={0} max={10080} value={form.cooldownMinutes} onChange={(e) => update('cooldownMinutes', e.target.value)} /></label>
        </div>
        <label>Other storage paths to watch (one per line; ~/.synagent is always watched)
          <textarea rows={3} value={form.paths} placeholder="/data/models" onChange={(e) => update('paths', e.target.value)} />
        </label>
        <label className={styles.check}><input type="checkbox" checked={form.workingDirectories} onChange={(e) => update('workingDirectories', e.target.checked)} />Watch the directories sessions work in</label>
        <div className={styles.kinds} role="group" aria-label="What a cleanup may remove">
          {KINDS.map(({ kind, label, hint }) => <label key={kind} className={styles.check} title={hint}>
            <input type="checkbox" checked={form.kinds.includes(kind)}
              onChange={(e) => update('kinds', e.target.checked ? [...form.kinds, kind] : form.kinds.filter((k) => k !== kind))} />{label}
          </label>)}
        </div>
        <label>Cleanup model<select value={form.connectionId} onChange={(e) => update('connectionId', e.target.value)}>
          <option value="">Default connection</option>
          {connections.map((c) => <option key={c.id} value={c.id}>{c.name || c.id}</option>)}
        </select></label>
      </fieldset>}

      {loadError && <p role="alert" className={styles.error}>{loadError}</p>}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {notice && <p role="status" className={styles.hint}>{notice}</p>}
      <div className={styles.actions}>
        <button type="button" disabled={busy !== ''} onClick={() => void check()}>{busy === 'check' ? 'Measuring…' : 'Check now'}</button>
        <button type="button" disabled={busy !== '' || cleaning} onClick={() => void cleanup()} title={cleaning ? 'A cleanup is running' : undefined}>
          {busy === 'cleanup' ? 'Starting…' : 'Clean up now'}
        </button>
        <button type="button" disabled={busy !== '' || !form} onClick={() => void save()}>{busy === 'save' ? 'Saving…' : 'Save settings'}</button>
        <button type="button" disabled={busy !== ''} onClick={onClose}>Close</button>
      </div>
    </div>
  </ModalBackdrop>;
}
