import React, { useCallback, useEffect, useState } from 'react';

import {
  getRecentChatTrees,
  jobs as jobsApi,
  listProjects,
  type Job,
  type JobHookCondition,
  type JobInput,
  type ProjectWithTasks,
  type RecentChatSummary,
} from '../lib/api';
import { errorText } from '../lib/error-text';
import { GENERAL_PROJECT_ID } from '../lib/workspace-scope';

import panel from './DiskSpacePanel.module.css';
import styles from './JobsPanel.module.css';
import PanelFrame, { type PanelVariant } from './PanelFrame';

const WHEN: Record<JobHookCondition, string> = { success: 'succeeds', failure: 'fails', change: 'answers something new' };
const NEW_CHAT = '';

const time = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const every = (minutes: number) => (minutes === 1 ? 'every minute' : minutes % 1440 === 0 ? (minutes === 1440 ? 'every day' : `every ${minutes / 1440} days`)
  : minutes % 60 === 0 ? (minutes === 60 ? 'every hour' : `every ${minutes / 60} hours`) : `every ${minutes} min`);

/** What sets a job off, in words. */
export function triggerText(job: Job): string {
  const { trigger } = job;
  switch (trigger.kind) {
    case 'at': return `Once, ${time(trigger.at)}`;
    case 'every': return `Timer, ${every(trigger.minutes)}`;
    case 'cron': return `Timer, cron ${trigger.schedule}`;
    case 'hook': return `Hook, checked ${every(trigger.minutes)}${job.repeat ? '' : ', fires once'}`;
  }
}

type TriggerKind = 'every' | 'at' | 'cron' | 'hook';

interface JobForm {
  name: string;
  kind: TriggerKind;
  minutes: string;
  at: string;
  cron: string;
  command: string;
  cwd: string;
  when: JobHookCondition;
  repeat: boolean;
  target: string;
  projectId: string;
  prompt: string;
}

const EMPTY: JobForm = {
  name: '', kind: 'every', minutes: '60', at: '', cron: '0 9 * * 1-5', command: '', cwd: '', when: 'success', repeat: false,
  target: NEW_CHAT, projectId: GENERAL_PROJECT_ID, prompt: '',
};

/** The form as the server takes it. */
export function jobInputOfForm(form: JobForm): JobInput {
  const minutes = Number(form.minutes);
  const trigger: JobInput['trigger'] = form.kind === 'every' ? { kind: 'every', minutes }
    : form.kind === 'at' ? { kind: 'at', at: form.at ? new Date(form.at).toISOString() : '' }
      : form.kind === 'cron' ? { kind: 'cron', schedule: form.cron.trim() }
        : { kind: 'hook', minutes, command: form.command, when: form.when, ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}) };
  return {
    name: form.name, trigger, projectId: form.projectId,
    action: form.target ? { kind: 'message', sessionId: form.target, prompt: form.prompt } : { kind: 'chat', prompt: form.prompt },
    ...(form.kind === 'hook' && form.repeat ? { repeat: true } : {}),
  };
}

/** Timers and condition hooks across the projects: what is due, how it went, and a form for a new one. */
export default function JobsPanel({ onClose, onOpenSession, variant }: { onClose: () => void; onOpenSession?: (sessionId: string) => void; variant?: PanelVariant }) {
  const [jobs, setJobs] = useState<Job[]>();
  const [running, setRunning] = useState(true);
  const [projects, setProjects] = useState<ProjectWithTasks[]>([]);
  const [chats, setChats] = useState<RecentChatSummary[]>([]);
  const [form, setForm] = useState<JobForm | null>(null);
  const [showFinished, setShowFinished] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');

  const load = useCallback(async () => {
    try {
      const next = await jobsApi.list();
      setJobs(next.jobs);
      setRunning(next.running);
      setLoadError('');
    } catch (err) { setLoadError(errorText(err)); }
  }, []);

  useEffect(() => {
    void load();
    listProjects().then(setProjects).catch(() => {});
    getRecentChatTrees(30).then((rows) => setChats(rows.filter((chat) => !chat.parentSessionId))).catch(() => {});
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 10_000);
    return () => clearInterval(timer);
  }, [load]);

  const act = async (run: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError('');
    try { await run(); await load(); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  };
  const update = <K extends keyof JobForm>(key: K, value: JobForm[K]) => setForm((current) => (current ? { ...current, [key]: value } : current));
  const projectName = (id: string) => projects.find((project) => project.id === id)?.name ?? id;
  const finished = jobs?.filter((job) => job.status === 'finished') ?? [];
  const shown = jobs?.filter((job) => showFinished || job.status !== 'finished') ?? [];

  return <PanelFrame title="Scheduled jobs" variant={variant} busy={busy} onClose={onClose} actions={form
    ? <>
      <button type="button" disabled={busy} onClick={() => setForm(null)}>Cancel</button>
      <button type="button" disabled={busy || !form.name.trim() || !form.prompt.trim()} onClick={() => void act(async () => { await jobsApi.create(jobInputOfForm(form)); setForm(null); })}>Create job</button>
    </>
    : <button type="button" disabled={busy} onClick={() => setForm(EMPTY)}>New job</button>}>
    <p className={panel.hint}>
      A timer fires at a time or on an interval. A hook runs a command every few minutes and fires on its result. Either one writes to a
      session or starts a chat. Agents can set them too: ask a chat to check on something later.
    </p>
    {!running && jobs && <p className={panel.hint}>This server does not fire them: the schedule is off, or another server of this installation has it.</p>}

    <section aria-label="Jobs">
      {!jobs && !loadError && <p className={panel.hint}>Loading…</p>}
      {jobs && shown.length === 0 && <p className={panel.hint}>No jobs yet.</p>}
      {shown.map((job) => {
        const last = job.runs[0];
        const target = job.action.kind === 'message' ? job.action.sessionId : last?.sessionId;
        return <article key={job.id} className={styles.job} data-status={job.status} aria-label={job.name}>
          <div className={styles.head}>
            <strong>{job.name}</strong>
            <span className={styles.scope}>{projectName(job.projectId)}</span>
            {job.status !== 'active' && <span className={styles.badge}>{job.status === 'paused' ? 'Paused' : 'Finished'}</span>}
          </div>
          <div className={styles.line}>
            {triggerText(job)} · {job.action.kind === 'message' ? 'writes to a session' : 'starts a chat'}
            {job.nextAt && <> · {job.trigger.kind === 'hook' ? 'next check' : 'next'} {time(job.nextAt)}</>}
            {job.fireCount > 0 && <> · fired {job.fireCount}×</>}
          </div>
          {job.trigger.kind === 'hook' && <div className={styles.line}>When <code>{job.trigger.command}</code> {WHEN[job.trigger.when]}
            {job.lastCheck && <> · last check {time(job.lastCheck.at)}: {job.lastCheck.error ?? (job.lastCheck.met ? 'met' : 'not met')}</>}</div>}
          {job.statusNote && <div className={`${styles.line} ${panel.errorText}`}>{job.statusNote}</div>}
          {last && last.outcome !== 'fired' && !job.statusNote && <div className={styles.line}>{last.outcome === 'skipped' ? 'Skipped' : 'Failed'} {time(last.at)}: {last.note}</div>}
          <details className={styles.line}><summary>Prompt</summary><p className={styles.prompt}>{job.action.prompt}</p></details>
          <div className={styles.buttons}>
            {target && onOpenSession && <button type="button" onClick={() => onOpenSession(target)}>Open session</button>}
            <button type="button" disabled={busy} onClick={() => void act(() => jobsApi.run(job.id))}>Run now</button>
            {job.status === 'active' && <button type="button" disabled={busy} onClick={() => void act(() => jobsApi.update(job.id, { status: 'paused' }))}>Pause</button>}
            {job.status === 'paused' && <button type="button" disabled={busy} onClick={() => void act(() => jobsApi.update(job.id, { status: 'active' }))}>Resume</button>}
            <button type="button" disabled={busy} onClick={() => { if (window.confirm(`Delete the job "${job.name}"?`)) void act(() => jobsApi.remove(job.id)); }}>Delete</button>
          </div>
        </article>;
      })}
      {finished.length > 0 && <button type="button" className={styles.more} onClick={() => setShowFinished((on) => !on)}>
        {showFinished ? 'Hide finished' : `Show ${finished.length} finished`}
      </button>}
    </section>

    {form && <fieldset className={`${panel.settings} ${styles.form}`} disabled={busy}>
      <legend>New job</legend>
      <label>Name<input type="text" value={form.name} onChange={(e) => update('name', e.target.value)} placeholder="Nightly build check" /></label>
      <div className={panel.grid}>
        <label>Fires<select value={form.kind} onChange={(e) => update('kind', e.target.value as TriggerKind)}>
          <option value="every">On an interval</option>
          <option value="at">Once, at a time</option>
          <option value="cron">On a cron schedule</option>
          <option value="hook">When a condition is met</option>
        </select></label>
        {(form.kind === 'every' || form.kind === 'hook') && <label>{form.kind === 'hook' ? 'Check every (min)' : 'Every (min)'}
          <input type="number" min={1} value={form.minutes} onChange={(e) => update('minutes', e.target.value)} /></label>}
        {form.kind === 'at' && <label>Time<input type="datetime-local" value={form.at} onChange={(e) => update('at', e.target.value)} /></label>}
        {form.kind === 'cron' && <label>Cron (server's time)<input type="text" value={form.cron} onChange={(e) => update('cron', e.target.value)} /></label>}
      </div>
      {form.kind === 'hook' && <>
        <label>Command to check<input type="text" className={styles.mono} value={form.command} onChange={(e) => update('command', e.target.value)} placeholder="test -f build/done" /></label>
        <div className={panel.grid}>
          <label>Fire when it<select value={form.when} onChange={(e) => update('when', e.target.value as JobHookCondition)}>
            {(Object.keys(WHEN) as JobHookCondition[]).map((when) => <option key={when} value={when}>{WHEN[when]}</option>)}
          </select></label>
          <label>Run it in<input type="text" value={form.cwd} onChange={(e) => update('cwd', e.target.value)} placeholder="the project's directory" /></label>
        </div>
        <label className={panel.check}><input type="checkbox" checked={form.repeat} onChange={(e) => update('repeat', e.target.checked)} />Keep watching after it fired</label>
      </>}
      <div className={panel.grid}>
        <label>Project<select value={form.projectId} onChange={(e) => update('projectId', e.target.value)}>
          {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select></label>
        <label>Then<select value={form.target} onChange={(e) => update('target', e.target.value)}>
          <option value={NEW_CHAT}>Start a new chat in the project</option>
          {chats.map((chat) => <option key={chat.sessionId} value={chat.sessionId}>Write to: {chat.title || 'Untitled chat'}</option>)}
        </select></label>
      </div>
      <label>Prompt<textarea rows={4} value={form.prompt} onChange={(e) => update('prompt', e.target.value)} placeholder="What the agent is told when the job fires" /></label>
    </fieldset>}

    {loadError && <p role="alert" className={panel.error}>{loadError}</p>}
    {error && <p role="alert" className={panel.error}>{error}</p>}
  </PanelFrame>;
}
