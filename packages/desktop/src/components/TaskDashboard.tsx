import type { DashboardData, DashboardTask, TaskStatusReport } from '@syndatis-agent/session-view';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { getDashboard, getDashboardChat, getTaskStatusReport, pauseTask, resumeTask } from '../lib/api';

import AgentSessionView from './AgentSessionView';
import DashboardTimeline from './DashboardTimeline';
import styles from './TaskDashboard.module.css';

interface Props {
  onOpenSession: (id: string) => void;
  onOpenProject?: (projectId: string) => void;
}

const HOURS_KEY = 'syndatis.dashboard.hours';
const KIND_LABELS: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex', chat: 'Chat', workflow: 'Workflow' };
const STATE_LABELS: Record<DashboardTask['state'], string> = { running: 'Running', 'needs-input': 'Needs input', paused: 'Paused' };
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function readHours(): number {
  try {
    const stored = Number(localStorage.getItem(HOURS_KEY));
    return [6, 24, 72, 168].includes(stored) ? stored : 24;
  } catch {
    return 24;
  }
}

/** "4 min ago", "3 h ago", "2 days ago". */
export function relativeTime(value: string, now = Date.now()): string {
  const at = Date.parse(value);
  if (Number.isNaN(at)) return '';
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

const absolute = (value: string) => new Date(value).toLocaleString();

/** A message's Markdown as one line of plain text, for a two-line summary (identifiers keep their underscores). */
export function plainSummary(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(^|\s)(#{1,6}|>)\s+/g, '$1')
    .replace(/\*\*(\S(?:[\s\S]*?\S)?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

type Busy = 'status' | 'pause' | 'resume';

export default function TaskDashboard({ onOpenSession, onOpenProject }: Props) {
  const [data, setData] = useState<DashboardData>();
  const [error, setError] = useState('');
  const [hours, setHours] = useState(readHours);
  const [busy, setBusy] = useState<Record<string, Busy>>({});
  const [actionError, setActionError] = useState<Record<string, string>>({});
  const [reports, setReports] = useState<Record<string, TaskStatusReport>>({});
  const [hiddenReports, setHiddenReports] = useState<Set<string>>(new Set());
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [chatId, setChatId] = useState<string>();
  const [chatError, setChatError] = useState('');

  const alive = useRef(true);
  const pending = useRef(false);
  const hoursRef = useRef(hours);
  hoursRef.current = hours;

  const refresh = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    try {
      const next = await getDashboard(hoursRef.current);
      if (alive.current) { setData(next); setError(''); }
    } catch (err) {
      if (alive.current) setError(message(err));
    } finally {
      pending.current = false;
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
    return () => { alive.current = false; clearInterval(timer); };
  }, [refresh]);

  const loadChat = useCallback(() => {
    setChatError('');
    getDashboardChat().then((id) => { if (alive.current) setChatId(id); }).catch((err) => { if (alive.current) setChatError(message(err)); });
  }, []);
  useEffect(loadChat, [loadChat]);

  const changeHours = (next: number) => {
    setHours(next);
    hoursRef.current = next;
    try { localStorage.setItem(HOURS_KEY, String(next)); } catch { /* a convenience only */ }
    void refresh();
  };

  const act = async (id: string, kind: Busy, run: () => Promise<void>) => {
    setBusy((prev) => ({ ...prev, [id]: kind }));
    setActionError((prev) => { const next = { ...prev }; delete next[id]; return next; });
    try {
      await run();
    } catch (err) {
      setActionError((prev) => ({ ...prev, [id]: message(err) }));
    } finally {
      setBusy((prev) => { const next = { ...prev }; delete next[id]; return next; });
      void refresh();
    }
  };

  const askStatus = (id: string) => act(id, 'status', async () => {
    const report = await getTaskStatusReport(id);
    setReports((prev) => ({ ...prev, [id]: report }));
    setHiddenReports((prev) => { const next = new Set(prev); next.delete(id); return next; });
  });
  const pause = (id: string) => act(id, 'pause', async () => { await pauseTask(id); });
  const resume = (id: string, withNote?: string) => act(id, 'resume', async () => {
    await resumeTask(id, withNote);
    setNoteFor(null);
    setNote('');
  });
  const pauseAll = () => {
    const running = data?.running ?? [];
    if (running.length === 0) return;
    if (!window.confirm(`Pause all ${running.length} running task${running.length === 1 ? '' : 's'}? Each stops with everything running under it, and can be resumed.`)) return;
    for (const task of running) void pause(task.id);
  };

  const projectName = (id: string) => data?.projects.find((p) => p.id === id)?.name ?? id;
  const taskName = (projectId: string, taskId: string) =>
    data?.projects.find((p) => p.id === projectId)?.tasks.find((t) => t.id === taskId)?.name ?? taskId;

  const renderTask = (task: DashboardTask) => {
    const report = reports[task.id] ?? task.report;
    const working = busy[task.id];
    const scopeTask = taskName(task.projectId, task.taskId);
    return (
      <article key={task.id} className={styles.task} data-state={task.state}>
        <div className={styles.taskTop}>
          <span className={styles.state} data-state={task.state}>{STATE_LABELS[task.state]}</span>
          <button type="button" className={styles.taskTitle} onClick={() => onOpenSession(task.id)} title="Open the session">
            {task.title}
          </button>
          <time dateTime={task.lastActivityAt} title={absolute(task.lastActivityAt)}>{relativeTime(task.lastActivityAt)}</time>
        </div>
        <div className={styles.meta}>
          <span>{KIND_LABELS[task.kind] ?? task.kind}</span>
          <span aria-hidden="true">·</span>
          <button type="button" className={styles.link} onClick={() => onOpenProject?.(task.projectId)}>{projectName(task.projectId)}</button>
          {scopeTask !== 'Default' && <span>/ {scopeTask}</span>}
        </div>
        {task.goal && (
          <p className={styles.goal} data-state={task.goal.stoppedAt && task.goal.state === 'on' ? 'held' : task.goal.state}>
            <strong>Goal · {task.goal.stoppedAt && task.goal.state === 'on' ? 'on hold' : task.goal.state}</strong> {task.goal.text}
          </p>
        )}
        {task.summary && <p className={styles.summary}>{plainSummary(task.summary)}</p>}
        {task.pause && (
          <p className={styles.pauseLine}>
            Paused {relativeTime(task.pause.pausedAt)} {task.pause.reason === 'restart' ? 'when the server restarted' : 'from the dashboard'}
            {task.pause.stopped.length > 0 && <> · stopped {task.pause.stopped.map((s) => `"${s.title}"`).join(', ')}</>}
          </p>
        )}
        {task.active.length > 0 && (
          <div className={styles.active}>
            <span>{task.state === 'paused' ? 'Still running under it:' : 'Running under it:'}</span>
            {task.active.map((s) => (
              <button key={s.id} type="button" className={styles.chip} onClick={() => onOpenSession(s.id)} title={`${s.title} — ${s.status}`}>
                <i data-status={s.status} aria-hidden="true" />
                {KIND_LABELS[s.kind] ? `${KIND_LABELS[s.kind]}: ` : ''}{s.title}
              </button>
            ))}
          </div>
        )}
        <div className={styles.actions}>
          <button type="button" onClick={() => void askStatus(task.id)} disabled={!!working}>
            {working === 'status' ? 'Asking…' : report ? 'Refresh status' : 'Get status'}
          </button>
          {task.state === 'paused' ? (
            <>
              <button type="button" className={styles.primary} onClick={() => void resume(task.id)} disabled={!!working}>
                {working === 'resume' ? 'Resuming…' : 'Resume'}
              </button>
              <button type="button" onClick={() => { setNoteFor(noteFor === task.id ? null : task.id); setNote(''); }} disabled={!!working}>
                Resume with a note…
              </button>
            </>
          ) : (
            <button type="button" onClick={() => void pause(task.id)} disabled={!!working}>
              {working === 'pause' ? 'Pausing…' : 'Pause'}
            </button>
          )}
        </div>
        {noteFor === task.id && (
          <form className={styles.note} onSubmit={(e) => { e.preventDefault(); void resume(task.id, note.trim() || undefined); }}>
            <label htmlFor={`note-${task.id}`}>Note for the task</label>
            <textarea id={`note-${task.id}`} rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Anything it should know or do differently…" autoFocus />
            <div>
              <button type="submit" className={styles.primary} disabled={!!working}>Resume</button>
              <button type="button" onClick={() => setNoteFor(null)}>Cancel</button>
            </div>
          </form>
        )}
        {actionError[task.id] && <p role="alert" className={styles.error}>{actionError[task.id]}</p>}
        {report && !hiddenReports.has(task.id) && (
          <section className={styles.report} aria-label={`Status of ${task.title}`}>
            <header>
              <span>Status · {report.connection} · <time dateTime={report.generatedAt} title={absolute(report.generatedAt)}>{relativeTime(report.generatedAt)}</time></span>
              <button type="button" onClick={() => setHiddenReports((prev) => new Set(prev).add(task.id))} aria-label="Hide the status report">×</button>
            </header>
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{report.text}</ReactMarkdown>
          </section>
        )}
      </article>
    );
  };

  const running = data?.running ?? [];
  const paused = data?.paused ?? [];
  const needsInput = running.filter((t) => t.state === 'needs-input').length;

  return (
    <section className={styles.dashboard} aria-label="Dashboard">
      <header className={styles.header}>
        <div>
          <span className={styles.eyebrow}>SYNDATIS WORKSPACE</span>
          <h1>Dashboard</h1>
        </div>
        <div className={styles.counts} aria-live="polite">
          <span><strong>{running.length}</strong> running</span>
          <span><strong>{needsInput}</strong> need input</span>
          <span><strong>{paused.length}</strong> paused</span>
        </div>
      </header>
      {error && <div role="alert" className={styles.error}>{error} <button type="button" onClick={() => void refresh()}>Retry</button></div>}
      <div className={styles.body}>
        <main className={styles.main}>
          <section className={styles.section}>
            <div className={styles.heading}>
              <h2>Running</h2>
              {running.length > 1 && <button type="button" onClick={pauseAll}>Pause all</button>}
            </div>
            {!data && !error ? <p className={styles.caption}>Loading…</p>
              : running.length === 0 ? <p className={styles.empty}>Nothing is running. Start work from the chat, or from a project.</p>
                : <div className={styles.list}>{running.map(renderTask)}</div>}
          </section>
          {paused.length > 0 && (
            <section className={styles.section}>
              <div className={styles.heading}><h2>Paused</h2></div>
              <div className={styles.list}>{paused.map(renderTask)}</div>
            </section>
          )}
          {data && (
            <DashboardTimeline timeline={data.timeline} hours={hours} onHoursChange={changeHours} onOpenSession={onOpenSession} />
          )}
          <p className={styles.caption}>
            A task is a top-level session with everything it started. Get status asks the default connection&apos;s model to read the task&apos;s recent records; the task itself is not disturbed. Refreshes every 5 seconds.
          </p>
        </main>
        <aside className={styles.chat} aria-label="Dashboard chat">
          {chatId ? (
            <AgentSessionView
              key={chatId}
              sessionId={chatId}
              onOpenSession={onOpenSession}
              onOpenProject={onOpenProject}
              onClosed={() => { setChatId(undefined); loadChat(); }}
            />
          ) : chatError ? (
            <div role="alert" className={styles.error}>The chat could not start: {chatError} <button type="button" onClick={loadChat}>Retry</button></div>
          ) : (
            <p className={styles.caption}>Starting the chat…</p>
          )}
        </aside>
      </div>
    </section>
  );
}
