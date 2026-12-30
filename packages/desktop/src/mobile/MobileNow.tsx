/**
 * The phone's home: what is going on right now. How many tasks run, need the
 * user or are paused; tool calls waiting for approval, answered on their
 * cards; a card per task with its state, its goal, what it last
 * said and what runs under it, and Status / Pause / Resume within thumb's
 * reach; the sessions that finished since the user last looked; what runs
 * published for the user (deliverables and artifacts); the scheduled jobs due
 * next; then the timeline of the day, by project. A disk running low, and commits the server could update
 * to, are said at the top.
 */
import { goalStateLabel, type DashboardTask, type TaskStatusReport } from '@syndatis-agent/session-view';
import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

import DashboardTimeline from '../components/DashboardTimeline';
import { diskAlert, useDiskStatus } from '../components/DiskSpaceAlert';
import { KnowledgeHealthDetails, knowledgeAlert, useKnowledgeHealth } from '../components/KnowledgeAlert';
import { usePermissionApprovals } from '../components/PermissionApprovals';
import RecentArtifacts from '../components/RecentArtifacts';
import RecentDeliverables from '../components/RecentDeliverables';
import { updateNotice, useUpdateStatus } from '../components/UpdateNotice';
import { useAppearance } from '../lib/appearance';
import { KIND_LABELS, plainSummary, relativeTime, STATE_LABELS, taskLabel } from '../lib/dashboard-format';
import { appendDictation, type SpeechBackend } from '../lib/speech';
import type { CompletionNotifications } from '../lib/useCompletionNotifications';
import type { DashboardState } from '../lib/useDashboard';

import { PauseIcon, PlayIcon, PlusIcon, RefreshIcon, SparkIcon } from './icons';
import { MicButton } from './MicButton';
import { ApprovalCards, needYouCount } from './MobileApprovals';
import styles from './now.module.css';
import { NowJobs } from './NowJobs';
import { Sheet } from './Sheet';
import { useBackClose } from './useBackClose';

export interface MobileNowProps {
  dashboard: DashboardState;
  onOpenSession: (id: string) => void;
  onNew: () => void;
  speech?: SpeechBackend | null;
  speechLanguage?: string;
  /** Sessions that finished unread (the desktop's notification bell). */
  completions?: CompletionNotifications;
  /** Open the disk-space screen. Without it, a low disk is not mentioned. */
  onOpenDisk?: () => void;
  /** Open the server-updates screen. Without it, new commits are not mentioned. */
  onOpenUpdates?: () => void;
  /** Open the scheduled jobs. Without it, they are not mentioned. */
  onOpenJobs?: () => void;
}

/** Finished sessions listed before "Show all". */
export const FINISHED_SHOWN = 3;

/** Bring a section into view (a link would add a history entry, and Android's back would walk them). */
const scrollTo = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

export const MobileNow: React.FC<MobileNowProps> = ({ dashboard, onOpenSession, onNew, speech, speechLanguage, completions, onOpenDisk, onOpenUpdates, onOpenJobs }) => {
  const { data, error, hours, setHours, refresh, busy, actionError, reports } = dashboard;
  const { appearance } = useAppearance();
  const disk = diskAlert(useDiskStatus());
  const updates = updateNotice(useUpdateStatus());
  const [health, setHealth] = useKnowledgeHealth();
  const knowledge = knowledgeAlert(health);
  const [knowledgeOpen, setKnowledgeOpen] = useState(false);
  const [reportFor, setReportFor] = useState<DashboardTask | null>(null);
  const [noteFor, setNoteFor] = useState<DashboardTask | null>(null);
  // Android's back closes a sheet, not the app.
  const closeReport = useBackClose(reportFor !== null, () => setReportFor(null));
  const closeKnowledge = useBackClose(knowledgeOpen, () => setKnowledgeOpen(false));
  const closeNote = useBackClose(noteFor !== null, () => setNoteFor(null));
  const [note, setNote] = useState('');
  const [interim, setInterim] = useState('');
  const [allFinished, setAllFinished] = useState(false);
  const [refreshes, setRefreshes] = useState(0);

  const running = data?.running ?? [];
  const needs = running.filter((t) => t.state === 'needs-input');
  const working = running.filter((t) => t.state !== 'needs-input');
  const paused = data?.paused ?? [];
  const { pending: approvals } = usePermissionApprovals();
  const needYou = needYouCount(running, approvals);
  const finished = completions?.rows ?? [];
  const projectName = (id: string) => data?.projects.find((p) => p.id === id)?.name ?? id;

  const askStatus = (task: DashboardTask) => {
    setReportFor(task);
    void dashboard.askStatus(task.id);
  };
  const resumeWithNote = async () => {
    if (!noteFor) return;
    if (await dashboard.resume(noteFor.id, note.trim() || undefined)) {
      closeNote();
      setNote('');
    }
  };

  const card = (task: DashboardTask) => {
    const where = taskLabel(data, task.projectId, task.taskId);
    const doing = busy[task.id];
    return (
      <article key={task.id} className={styles.card} data-state={task.state} data-testid="task-card">
        <button type="button" className={styles.cardMain} onClick={() => onOpenSession(task.id)}>
          <div className={styles.cardTop}>
            <span className={styles.cardTitle}>{task.title}</span>
            <time className={styles.cardTime} dateTime={task.lastActivityAt}>{relativeTime(task.lastActivityAt)}</time>
          </div>
          <div className={styles.chips}>
            <span className={`${styles.chip} ${styles.chipState}`} data-state={task.state}>
              {task.state === 'running' && <i className={styles.live} aria-hidden="true" />}
              {STATE_LABELS[task.state]}
            </span>
            <span className={styles.chip}>{where.project}{where.task ? ` · ${where.task}` : ''}</span>
            {task.goal && (
              <span className={`${styles.chip} ${styles.chipGoal}`} data-state={task.goal.stoppedAt && task.goal.state === 'on' ? 'held' : task.goal.state} title={task.goal.text}>
                Goal · {goalStateLabel(task.goal)}
              </span>
            )}
          </div>
          {task.summary && <p className={styles.summary}>{plainSummary(task.summary)}</p>}
        </button>
        {task.pause && (
          <p className={styles.pauseNote}>
            Paused {relativeTime(task.pause.pausedAt)}{task.pause.reason === 'restart' ? ' by a server restart' : ''}
            {task.pause.stopped.length > 0 && ` · stopped ${task.pause.stopped.length} under it`}
          </p>
        )}
        {task.active.length > 0 && (
          <div className={styles.under}>
            {task.active.slice(0, 3).map((s) => (
              <button key={s.id} type="button" className={styles.underRow} onClick={() => onOpenSession(s.id)}>
                <i className={styles.underLive} aria-hidden="true" />
                <em>{KIND_LABELS[s.kind] ?? s.kind}</em>
                <span>{s.title}</span>
              </button>
            ))}
            {task.active.length > 3 && <span className={styles.sheetMeta}>and {task.active.length - 3} more</span>}
          </div>
        )}
        <div className={styles.actions}>
          <button type="button" className={styles.btn} onClick={() => askStatus(task)} disabled={!!doing}>
            <SparkIcon /> Status
          </button>
          {task.state === 'paused' ? (
            <>
              <button type="button" className={styles.btn} onClick={() => { setNoteFor(task); setNote(''); }} disabled={!!doing}>Note…</button>
              <button type="button" className={`${styles.btn} ${styles.btnBrand}`} onClick={() => void dashboard.resume(task.id)} disabled={!!doing}>
                <PlayIcon /> {doing === 'resume' ? 'Resuming…' : 'Resume'}
              </button>
            </>
          ) : (
            <button type="button" className={styles.btn} onClick={() => void dashboard.pause(task.id)} disabled={!!doing}>
              <PauseIcon /> {doing === 'pause' ? 'Pausing…' : 'Pause'}
            </button>
          )}
        </div>
        {actionError[task.id] && <p className={styles.cardError} role="alert">{actionError[task.id]}</p>}
      </article>
    );
  };

  const report: TaskStatusReport | undefined = reportFor ? reports[reportFor.id] ?? reportFor.report : undefined;
  const asking = reportFor ? busy[reportFor.id] === 'status' : false;

  return (
    <div className={styles.app} data-testid="mobile-now">
      <header className={styles.hero}>
        <div className={styles.heroTop}>
          <div className={styles.heroGrow}>
            <span className={styles.eyebrow}>{appearance.title}</span>
            <h1 className={styles.heroTitle}>Now</h1>
          </div>
          <button type="button" className={styles.round} onClick={() => { setRefreshes((n) => n + 1); void refresh(); }} aria-label="Refresh"><RefreshIcon /></button>
          <button type="button" className={`${styles.round} ${styles.roundBrand}`} onClick={onNew} aria-label="New session"><PlusIcon /></button>
        </div>
        <div className={styles.stats}>
          <button type="button" className={styles.stat} data-kind="running" onClick={() => scrollTo('running')}><strong>{working.length}</strong><span><i />Running</span></button>
          <button type="button" className={styles.stat} data-kind="needs" data-active={needYou > 0} onClick={() => scrollTo(approvals.length > 0 ? 'approvals' : 'needs')}><strong>{needYou}</strong><span><i />Need you</span></button>
          <button type="button" className={styles.stat} data-kind="paused" onClick={() => scrollTo('paused')}><strong>{paused.length}</strong><span><i />Paused</span></button>
        </div>
      </header>

      <div className={styles.body}>
        {error && (
          <div className={styles.alert} role="alert">
            {error}
            <button type="button" className={styles.btn} onClick={() => void refresh()}>Retry</button>
          </div>
        )}
        {!data && !error && <div className={styles.thinking}><span className={styles.spin} />Loading…</div>}
        {disk && onOpenDisk && (
          <button type="button" className={styles.serverNote} data-kind={disk.lowest ? 'low' : 'cleaning'} onClick={onOpenDisk} data-testid="m-disk-alert">
            <span>{disk.label}</span>
            {disk.lowest && <strong>{Math.floor(disk.lowest.freePercent)}%</strong>}
          </button>
        )}
        {knowledge && (
          <button type="button" className={styles.serverNote} data-kind="failed" onClick={() => setKnowledgeOpen(true)} data-testid="m-knowledge-alert">
            <span>{knowledge}</span>
          </button>
        )}
        {updates && onOpenUpdates && (
          <button type="button" className={styles.serverNote} data-kind={updates.tone} onClick={onOpenUpdates} data-testid="m-update-notice">
            <span>{updates.label}</span>
          </button>
        )}

        <ApprovalCards onOpenSession={onOpenSession} />

        {needs.length > 0 && (
          <section className={styles.section} id="needs">
            <div className={styles.sectionHead}><h2>Needs you</h2><span>{needs.length}</span></div>
            {needs.map(card)}
          </section>
        )}

        {completions && finished.length > 0 && (
          <section className={styles.section} id="finished" data-testid="m-finished">
            <div className={styles.sectionHead}>
              <h2>Finished</h2>
              <button type="button" className={styles.linkBtn} onClick={() => completions.apply({ type: 'read-all' })}>Mark all read</button>
            </div>
            <div className={styles.finished}>
              {(allFinished ? finished : finished.slice(0, FINISHED_SHOWN)).map((row) => (
                <div key={row.id} className={styles.finishedRow} data-error={row.error || undefined}>
                  <button type="button" className={styles.finishedMain} onClick={() => { completions.apply({ type: 'read', id: row.id }); onOpenSession(row.id); }}>
                    <span className={styles.cardTitle}>{row.title}</span>
                    <span className={styles.finishedMeta}>
                      {KIND_LABELS[row.kind] ?? row.kind} · {relativeTime(row.finishedAt)}
                      {row.error && <strong> · ended with an error</strong>}
                    </span>
                  </button>
                  <button type="button" className={styles.dismiss} aria-label={`Dismiss ${row.title}`} onClick={() => completions.apply({ type: 'read', id: row.id })}>×</button>
                </div>
              ))}
              {finished.length > FINISHED_SHOWN && (
                <button type="button" className={styles.linkBtn} onClick={() => setAllFinished((v) => !v)} aria-expanded={allFinished}>
                  {allFinished ? 'Show fewer' : `Show all ${finished.length}`}
                </button>
              )}
            </div>
          </section>
        )}

        {data && (
          <section className={styles.section} id="running">
            <div className={styles.sectionHead}><h2>Running</h2><span>{working.length}</span></div>
            {working.length > 0 ? working.map(card) : (
              <div className={styles.empty}>
                <div className={styles.emptyArt} aria-hidden="true">🌙</div>
                <strong>All quiet</strong>
                Nothing is running. Start something with +.
              </div>
            )}
          </section>
        )}

        {paused.length > 0 && (
          <section className={styles.section} id="paused">
            <div className={styles.sectionHead}><h2>Paused</h2><span>{paused.length}</span></div>
            {paused.map(card)}
          </section>
        )}

        {onOpenJobs && <NowJobs onOpen={onOpenJobs} refreshToken={refreshes} />}

        <section className={`${styles.section} ${styles.deliverables}`}>
          <RecentDeliverables title="Deliverables" limit={8} projectName={projectName} />
        </section>

        <section className={`${styles.section} ${styles.deliverables}`}>
          <RecentArtifacts title="Artifacts" limit={8} projectName={projectName} />
        </section>

        {data && (
          <section className={styles.section}>
            <DashboardTimeline timeline={data.timeline} hours={hours} onHoursChange={setHours} onOpenSession={onOpenSession} variant="stacked" />
          </section>
        )}
      </div>

      {reportFor && (
        <Sheet title={`Status · ${reportFor.title}`} onClose={closeReport}>
          {asking && !report ? (
            <div className={styles.thinking}><span className={styles.spin} />Reading its recent work…</div>
          ) : report ? (
            <>
              <div className={styles.sheetMeta}>{report.connection} · {relativeTime(report.generatedAt)}{asking ? ' · refreshing…' : ''}</div>
              <div className={styles.sheetBody}><ReactMarkdown remarkPlugins={[remarkGfm]}>{report.text}</ReactMarkdown></div>
            </>
          ) : (
            <p className={styles.cardError}>{actionError[reportFor.id] ?? 'No report.'}</p>
          )}
          <button type="button" className={styles.btn} onClick={() => void dashboard.askStatus(reportFor.id)} disabled={asking}>
            <RefreshIcon /> Ask again
          </button>
        </Sheet>
      )}

      {knowledgeOpen && health && (
        <Sheet title="Knowledge base" onClose={closeKnowledge}>
          <KnowledgeHealthDetails health={health} onChecked={setHealth} buttonClass={styles.btn} />
        </Sheet>
      )}

      {noteFor && (
        <Sheet title={`Resume · ${noteFor.title}`} onClose={closeNote}>
          <p className={styles.sheetMeta}>It is told when it stopped and where what ran under it stood; your note goes with that.</p>
          <textarea
            className={styles.sheetText}
            aria-label="Note for the task"
            value={interim ? appendDictation(note, interim) : note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Anything it should know or do differently…"
          />
          <div className={styles.sheetRow}>
            {speech && (
              <MicButton
                backend={speech}
                language={speechLanguage}
                onInterim={setInterim}
                onResult={(text) => setNote((prev) => appendDictation(prev, text))}
              />
            )}
            <button type="button" className={`${styles.btn} ${styles.btnBrand}`} onClick={() => void resumeWithNote()} disabled={busy[noteFor.id] === 'resume'}>
              <PlayIcon /> Resume
            </button>
          </div>
          {actionError[noteFor.id] && <p className={styles.cardError} role="alert">{actionError[noteFor.id]}</p>}
        </Sheet>
      )}
    </div>
  );
};

export default MobileNow;
