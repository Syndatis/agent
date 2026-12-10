import React, { useCallback, useEffect, useState } from 'react';

import {
  checkForUpdates,
  getUpdateStatus,
  saveUpdateSettings,
  startUpdate,
  type UpdateConfig,
  type UpdateStatus,
} from '../lib/api';
import { errorText } from '../lib/error-text';

import panel from './DiskSpacePanel.module.css';
import ModalBackdrop from './ModalBackdrop';
import { isUpdating } from './UpdateNotice';
import styles from './UpdatesPanel.module.css';

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 10) : '—');
const when = (iso: string | undefined) => (iso ? new Date(iso).toLocaleString() : '—');

/** The settings as the form edits them: the interval as typed. */
interface SettingsForm extends Omit<UpdateConfig, 'checkMinutes'> { checkMinutes: string }

const formOf = (config: UpdateConfig): SettingsForm => ({ ...config, checkMinutes: String(config.checkMinutes) });

const STATE_LABEL: Record<NonNullable<UpdateStatus['update']>['state'], string> = {
  updating: 'Updating', restarting: 'Restarting', done: 'Updated', failed: 'Failed',
};

/** New commits in the upstream repository, the update that brings them in, and the settings for both. */
export default function UpdatesPanel({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<UpdateStatus>();
  const [form, setForm] = useState<SettingsForm>();
  const [busy, setBusy] = useState<'' | 'check' | 'save' | 'update'>('');
  const [error, setError] = useState('');
  /** Why the last reading failed: during a restart the server does not answer for a while. */
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try {
      const next = await getUpdateStatus();
      setStatus(next);
      setLoadError('');
      setForm((current) => current ?? formOf(next.config));
    } catch (err) {
      setLoadError(errorText(err));
    }
  }, []);

  // While the server restarts its answers fail and the last status (restarting) stays.
  const following = isUpdating(status);
  useEffect(() => {
    void load();
    // Every few seconds while an update runs (the server goes away and comes back), else now and then.
    const timer = setInterval(() => { if (!document.hidden) void load(); }, following ? 3_000 : 30_000);
    return () => clearInterval(timer);
  }, [load, following]);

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

  const check = () => act('check', async () => {
    const next = await checkForUpdates();
    setStatus(next);
    return next.error ? undefined : next.behind ? `${next.behind} new commit${next.behind === 1 ? '' : 's'} upstream.` : 'The server runs the newest upstream commit.';
  });

  const save = () => act('save', async () => {
    if (!form) return;
    const next = await saveUpdateSettings({ ...form, checkMinutes: Number(form.checkMinutes) });
    setStatus(next);
    setForm(formOf(next.config));
    return 'Settings saved.';
  });

  const update = () => act('update', async () => {
    if (!window.confirm('Update the checkout, rebuild and restart the server now? Running sessions are paused and resumed after the restart.')) return;
    setStatus(await startUpdate());
    return 'Update started. The server restarts when the build passes its checks.';
  });

  const edit = <K extends keyof SettingsForm>(key: K, value: SettingsForm[K]) =>
    setForm((current) => (current ? { ...current, [key]: value } : current));
  const run = status?.update;
  const canUpdate = !!status && status.behind > 0 && !status.diverged && !status.error && !isUpdating(status);

  return <ModalBackdrop onDismiss={onClose} disabled={busy !== ''}>
    <div className={panel.panel} role="dialog" aria-modal="true" aria-labelledby="updates-title">
      <h2 id="updates-title">Server updates</h2>
      <p className={panel.hint}>
        The server follows {status ? <code>{status.config.repository}</code> : '…'} ({status?.config.branch ?? '…'}). An update
        fast-forwards this checkout, installs dependencies, builds, and restarts once the type checks pass; when a step
        fails, the old server keeps running. A checkout with commits of its own is never merged.
      </p>

      <section aria-label="Where things stand">
        {!status && !loadError && <p className={panel.hint}>Loading…</p>}
        {status && <dl className={styles.facts}>
          <dt>Running</dt><dd className={styles.sha}>{short(status.running)}</dd>
          <dt>Checkout</dt><dd><span className={styles.sha}>{short(status.checkout)}</span>{status.checkoutBranch ? ` on ${status.checkoutBranch}` : status.checkout ? ' (detached)' : ''}{status.dirty ? ', with uncommitted changes' : ''}</dd>
          {!!status.localPackages?.length && <><dt>Local packages</dt><dd title="Not in the repository: the update keeps them, and installs without a frozen lockfile">{status.localPackages.join(', ')}</dd></>}
          <dt>Upstream</dt><dd><span className={styles.sha}>{short(status.upstream)}</span>{status.remote ? ` (${status.remote}/${status.config.branch})` : ''}</dd>
          <dt>Checked</dt><dd>{when(status.checkedAt)}</dd>
        </dl>}
        {status?.error && <p className={panel.error}>{status.error}</p>}
        {status?.diverged && <p className={panel.error}>The checkout has commits the upstream lacks, so it cannot be fast-forwarded. Update it by hand.</p>}
        {!!status?.waitingFor && <p className={panel.hint}>An automatic update waits for {status.waitingFor} running session{status.waitingFor === 1 ? '' : 's'} to finish.</p>}
      </section>

      {status && status.commits.length > 0 && <section aria-label="New commits">
        <h3>{status.behind} new commit{status.behind === 1 ? '' : 's'}{status.behind > status.commits.length ? ` (newest ${status.commits.length})` : ''}</h3>
        <ul className={styles.commits}>
          {status.commits.map((c) => <li key={c.sha}>
            <span className={styles.sha}>{c.sha.slice(0, 8)}</span>
            <span>{c.subject}</span>
            <span className={styles.meta}>{c.author}, {new Date(c.date).toLocaleDateString()}</span>
          </li>)}
        </ul>
      </section>}

      {run && <section aria-label="Last update">
        <h3>Last update</h3>
        <p>
          {STATE_LABEL[run.state]}{run.step && run.state !== 'done' ? `: ${run.step}` : ''} · {run.trigger === 'auto' ? 'automatic' : 'by hand'} ·
          {' '}<span className={styles.sha}>{short(run.from)}</span> → <span className={styles.sha}>{short(run.to)}</span> · started {when(run.startedAt)}
          {run.finishedAt ? `, ended ${when(run.finishedAt)}` : ''}
        </p>
        {run.error && <p className={panel.error}>{run.error}</p>}
        {run.output && <details><summary>Output</summary><pre className={styles.output}>{run.output}</pre></details>}
        {isUpdating(status) && loadError && <p className={panel.hint}>The server is restarting…</p>}
      </section>}

      {form && <fieldset className={panel.settings} disabled={busy !== ''}>
        <legend>Settings</legend>
        <label className={panel.check}><input type="checkbox" checked={form.watch} onChange={(e) => edit('watch', e.target.checked)} />Check for new commits</label>
        <label className={panel.check}><input type="checkbox" checked={form.autoUpdate} onChange={(e) => edit('autoUpdate', e.target.checked)} />Update, rebuild and restart by itself when no session is running</label>
        <div className={panel.grid}>
          <label>Check every (min)<input type="number" min={5} max={1440} value={form.checkMinutes} onChange={(e) => edit('checkMinutes', e.target.value)} /></label>
          <label>Branch<input className={styles.text} type="text" value={form.branch} onChange={(e) => edit('branch', e.target.value)} /></label>
        </div>
        <label>Repository (a remote of the checkout must point at it)
          <input className={styles.text} type="text" value={form.repository} onChange={(e) => edit('repository', e.target.value)} />
        </label>
        {status && !status.enabled && <p className={panel.hint}>This server was started with scheduled checks turned off (SYNDATIS_UPDATE_WATCH_DISABLED); checks by hand still work.</p>}
      </fieldset>}

      {loadError && !isUpdating(status) && <p role="alert" className={panel.error}>{loadError}</p>}
      {error && <p role="alert" className={panel.error}>{error}</p>}
      {notice && <p role="status" className={panel.hint}>{notice}</p>}
      <div className={panel.actions}>
        <button type="button" disabled={busy !== ''} onClick={() => void check()}>{busy === 'check' ? 'Checking…' : 'Check now'}</button>
        <button type="button" disabled={busy !== '' || !canUpdate} onClick={() => void update()}>{busy === 'update' ? 'Starting…' : 'Update and restart'}</button>
        <button type="button" disabled={busy !== '' || !form} onClick={() => void save()}>{busy === 'save' ? 'Saving…' : 'Save settings'}</button>
        <button type="button" disabled={busy !== ''} onClick={onClose}>Close</button>
      </div>
    </div>
  </ModalBackdrop>;
}
