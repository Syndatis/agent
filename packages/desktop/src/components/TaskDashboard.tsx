import AutoAwesome from '@mui/icons-material/AutoAwesome';
import EditNote from '@mui/icons-material/EditNote';
import Pause from '@mui/icons-material/Pause';
import PlayArrow from '@mui/icons-material/PlayArrow';
import Summarize from '@mui/icons-material/Summarize';
import { goalStateLabel, type DashboardTask } from '@syndatis-agent/session-view';
import React, { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { useAppearance } from '../lib/appearance';
import { KIND_LABELS, plainSummary, relativeTime, STATE_LABELS } from '../lib/dashboard-format';
import { useDashboard } from '../lib/useDashboard';
import { useDashboardChat } from '../lib/useDashboardChat';

import ActionButton from './ActionButton';
import AgentSessionView from './AgentSessionView';
import DashboardTimeline from './DashboardTimeline';
import loadingStyles from './Loading.module.css';
import RecentArtifacts from './RecentArtifacts';
import RecentDeliverables from './RecentDeliverables';
import styles from './TaskDashboard.module.css';

interface Props {
  onSelfImprovement?: () => void;
  onOpenSession: (id: string) => void;
  onOpenProject?: (projectId: string) => void;
}

const absolute = (value: string) => new Date(value).toLocaleString();

/** Tasks whose status pane the user closed; it stays closed until they ask for status again. */
const CLOSED_REPORTS_KEY = 'syndatis.dashboard.closedReports';
const CLOSED_REPORTS_KEPT = 200;

function readClosedReports(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(CLOSED_REPORTS_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export default function TaskDashboard({ onOpenSession, onOpenProject, onSelfImprovement }: Props) {
  const { data, error, hours, setHours: changeHours, refresh, busy, actionError, reports, askStatus: ask, pause, resume: resumeTaskNow } = useDashboard();
  const [closedReports, setClosedReports] = useState<string[]>(readClosedReports);
  const { appearance } = useAppearance();
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const { chatId, error: chatError, restarting, restart, retry } = useDashboardChat();

  useEffect(() => {
    try { localStorage.setItem(CLOSED_REPORTS_KEY, JSON.stringify(closedReports)); } catch { /* a convenience only */ }
  }, [closedReports]);
  const closeReport = (id: string) => setClosedReports((prev) => [...prev.filter((x) => x !== id), id].slice(-CLOSED_REPORTS_KEPT));

  const askStatus = async (id: string) => {
    await ask(id);
    setClosedReports((prev) => prev.filter((x) => x !== id));
  };
  const resume = async (id: string, withNote?: string) => {
    if (await resumeTaskNow(id, withNote)) {
      setNoteFor(null);
      setNote('');
    }
  };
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
            <strong>Goal · {goalStateLabel(task.goal)}</strong> {task.goal.text}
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
          <ActionButton plain icon={<Summarize fontSize="small" />} label={working === 'status' ? 'Asking…' : report ? 'Refresh status' : 'Get status'} onClick={() => void askStatus(task.id)} disabled={!!working} />
          {task.state === 'paused' ? (
            <>
              <ActionButton plain icon={<PlayArrow fontSize="small" />} label={working === 'resume' ? 'Resuming…' : 'Resume'} className={styles.primary} onClick={() => void resume(task.id)} disabled={!!working} />
              <ActionButton plain icon={<EditNote fontSize="small" />} label="Resume with a note…" on={noteFor === task.id} onClick={() => { setNoteFor(noteFor === task.id ? null : task.id); setNote(''); }} disabled={!!working} />
            </>
          ) : (
            <ActionButton plain icon={<Pause fontSize="small" />} label={working === 'pause' ? 'Pausing…' : 'Pause'} onClick={() => void pause(task.id)} disabled={!!working} />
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
        {report && !closedReports.includes(task.id) && (
          <section className={styles.report} aria-label={`Status of ${task.title}`}>
            <header>
              <span>Status · {report.connection} · <time dateTime={report.generatedAt} title={absolute(report.generatedAt)}>{relativeTime(report.generatedAt)}</time></span>
              <button type="button" onClick={() => closeReport(task.id)} aria-label="Hide the status report">×</button>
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
        {onSelfImprovement && <ActionButton plain icon={<AutoAwesome fontSize="small" />} label="Self-improvement" onClick={onSelfImprovement} />}
        <div>
          <span className={styles.eyebrow}>{appearance.title === appearance.defaultTitle ? 'SYNDATIS WORKSPACE' : appearance.title}</span>
          <h1>Dashboard</h1>
        </div>
        <div className={styles.counts} aria-live="polite">
          <span><strong>{running.length}</strong> running</span>
          <span><strong>{needsInput}</strong> need input</span>
          <span><strong>{paused.length}</strong> paused</span>
        </div>
      </header>
      {error && <div role="alert" className={styles.error}>{error} <button type="button" onClick={() => void refresh()}>Retry</button></div>}
      {!data && !error && <div className={loadingStyles.strip} role="status"><span className={loadingStyles.spinner} aria-hidden="true" />Loading the dashboard…</div>}
      <div className={styles.body}>
        <main className={`${styles.main} ${!data && !error ? loadingStyles.veiled : ''}`} aria-busy={!data && !error}>
          {data && (
            <DashboardTimeline timeline={data.timeline} hours={hours} onHoursChange={changeHours} onOpenSession={onOpenSession} />
          )}
          <section className={styles.section}>
            <div className={styles.heading}>
              <h2>Running</h2>
              {running.length > 1 && <ActionButton plain icon={<Pause fontSize="small" />} label="Pause all" onClick={pauseAll} />}
            </div>
            {!data ? null
              : running.length === 0 ? <p className={styles.empty}>Nothing is running. Start work from the chat, or from a project.</p>
                : <div className={styles.list}>{running.map(renderTask)}</div>}
          </section>
          {paused.length > 0 && (
            <section className={styles.section}>
              <div className={styles.heading}><h2>Paused</h2></div>
              <div className={styles.list}>{paused.map(renderTask)}</div>
            </section>
          )}
          <RecentDeliverables title="Recent deliverables" limit={8} projectName={projectName} />
          <RecentArtifacts title="Artifacts" limit={8} projectName={projectName} />
          <p className={styles.caption}>
            A task is a top-level session with everything it started. Get status asks the default connection&apos;s model to read the task&apos;s recent records; the task itself is not disturbed. Refreshes every 5 seconds.
          </p>
        </main>
        <aside className={styles.chat} aria-label="Dashboard chat">
          {chatId && chatError && <div role="alert" className={styles.error}>{chatError}</div>}
          {chatId ? (
            <AgentSessionView
              key={chatId}
              sessionId={chatId}
              onOpenSession={onOpenSession}
              dashboardChat={{ restart, restarting }}
            />
          ) : chatError ? (
            <div role="alert" className={styles.error}>Could not open the chat. {chatError} <button type="button" onClick={retry}>Retry</button></div>
          ) : (
            <p className={styles.caption}>Starting the chat…</p>
          )}
        </aside>
      </div>
    </section>
  );
}
