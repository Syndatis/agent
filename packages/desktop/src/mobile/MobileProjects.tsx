/**
 * The Projects tab and a project's page.
 *
 * The tab lists the projects (General first, archived ones on request) with
 * their tasks and what runs in them now, and creates one. A project's page lists its sessions
 * by task, newest first, each with its status, and starts a new session filed
 * under the project or one of its tasks. The desktop overview it replaces on
 * the phone polled the whole workspace (3 MB) every five seconds; this asks
 * for one project when the page opens, and takes live states from the
 * dashboard the shell already polls.
 */
import { CODING_PROVIDERS, shortPath, type DashboardData, type WorkStatus, type WorkspaceActivity } from '@syndatis-agent/session-view';
import React, { useEffect, useMemo, useRef, useState } from 'react';

import RecentArtifacts from '../components/RecentArtifacts';
import RecentDeliverables from '../components/RecentDeliverables';
import {
  createProject,
  createTask,
  getProjectOverview,
  listProjects,
  setProjectArchived,
  setProjectDirectory,
  type ProjectWithTasks,
  type Task,
  type WorkspaceScope,
} from '../lib/api';
import { KIND_LABELS } from '../lib/dashboard-format';
import { errorText } from '../lib/error-text';
import { buildSessionTree, countDescendants } from '../lib/session-tree';
import { defaultTaskId, visibleProjects, visibleTasks } from '../lib/workspace-scope';

import { BackIcon, MapIcon, PlusIcon, RefreshIcon } from './icons';
import styles from './mobile.module.css';
import { timeValue, when } from './MobileSessions';
import now from './now.module.css';
import p from './projects.module.css';
import { TabTitle } from './TabTitle';

type Live = Pick<DashboardData, 'running' | 'paused'>;

export interface LiveCounts {
  running: number;
  needs: number;
  paused: number;
}

/** What runs now, per project and per task, from the dashboard's running and paused tasks. */
export function liveCounts(live: Live | undefined, key: 'projectId' | 'taskId'): Map<string, LiveCounts> {
  const counts = new Map<string, LiveCounts>();
  const bump = (id: string, field: keyof LiveCounts) => {
    const c = counts.get(id) ?? { running: 0, needs: 0, paused: 0 };
    c[field] += 1;
    counts.set(id, c);
  };
  for (const t of live?.running ?? []) bump(t[key], t.state === 'needs-input' ? 'needs' : 'running');
  for (const t of live?.paused ?? []) bump(t[key], 'paused');
  return counts;
}

/** Projects whose name, description or a task's name holds the query. */
export function filterProjects(projects: ProjectWithTasks[], query: string): ProjectWithTasks[] {
  const q = query.trim().toLowerCase();
  if (!q) return projects;
  return projects.filter((project) =>
    [project.name, project.description ?? '', ...visibleTasks(project).map((t) => t.name)].some((text) => text.toLowerCase().includes(q)),
  );
}

export interface ProjectSessionRow {
  id: string;
  kind: string;
  title: string;
  taskId: string;
  status: string;
  updatedAt: string;
  directory?: string;
  /** Sessions started under this one, at any depth. */
  spawned: number;
}

/**
 * A project's top-level sessions, newest first, each with the sessions it
 * started counted on it and its live state (running, needs you, paused) from
 * the dashboard over the stored one. A session whose parent is filed
 * elsewhere counts as top-level here.
 */
export function projectSessionRows(sessions: WorkspaceActivity[], live?: Live): ProjectSessionRow[] {
  const liveState = new Map<string, string>();
  for (const t of live?.running ?? []) liveState.set(t.id, t.state === 'needs-input' ? 'waiting-input' : 'running');
  for (const t of live?.paused ?? []) liveState.set(t.id, 'paused');
  // The same forest the desktop builds: a parent chain that loops is cut, so
  // no session drops out of the list.
  return buildSessionTree(sessions)
    .map((node) => {
      const s = node.item;
      return {
        id: s.id,
        kind: s.kind,
        title: s.title?.trim() || KIND_LABELS[s.kind] || 'Session',
        taskId: s.taskId,
        status: liveState.get(s.id) ?? s.status,
        updatedAt: s.updatedAt,
        directory: s.projectDirectory,
        spawned: countDescendants(node),
      };
    })
    .sort((a, b) => timeValue(b.updatedAt) - timeValue(a.updatedAt));
}

export interface TaskSection {
  task: Task;
  rows: ProjectSessionRow[];
}

/**
 * Sessions by task: the tasks with sessions first, the most recently active
 * leading, then the rest in the pickers' order (Default first). An archived
 * task shows only while it holds sessions; a session filed under a task the
 * listing does not have goes under the project's Default.
 */
export function taskSections(project: ProjectWithTasks, rows: ProjectSessionRow[]): TaskSection[] {
  const known = new Set(project.tasks.map((t) => t.id));
  const fallback = defaultTaskId(project.id);
  const byTask = new Map<string, ProjectSessionRow[]>();
  for (const row of rows) {
    const id = known.has(row.taskId) ? row.taskId : fallback;
    byTask.set(id, [...(byTask.get(id) ?? []), row]);
  }
  const shown = visibleTasks(project);
  const archived = project.tasks.filter((t) => t.archived && byTask.has(t.id));
  const sections = [...shown, ...archived].map((task) => ({ task, rows: byTask.get(task.id) ?? [] }));
  const latest = (s: TaskSection) => (s.rows[0] ? timeValue(s.rows[0].updatedAt) : 0);
  // Array.prototype.sort is stable: empty tasks keep the pickers' order.
  return sections.sort((a, b) => latest(b) - latest(a));
}

export { shortPath };

const STATUS_LABELS: Record<string, string> = {
  running: 'Running',
  'waiting-input': 'Needs you',
  paused: 'Paused',
  idle: 'Idle',
  completed: 'Finished',
  error: 'Failed',
  interrupted: 'Interrupted',
  cancelled: 'Stopped',
};
/** A project's own status, as the desktop overview records it, and the pill colour that fits it. */
const WORK_STATUS_LABELS: Record<WorkStatus, string> = { planned: 'Planned', active: 'Active', blocked: 'Blocked', done: 'Done' };
const WORK_STATUS_PILL: Record<WorkStatus, string | undefined> = { planned: undefined, active: 'running', blocked: 'error', done: 'completed' };
const KIND_ICONS: Record<string, string> = { chat: '💬', coordinator: '🧭', workflow: '⚙', ...Object.fromEntries(CODING_PROVIDERS.map((provider) => [provider, '⌨'])) };
const KIND_NAMES: Record<string, string> = { ...KIND_LABELS, coordinator: 'Coordinator' };
/** Sessions a task shows before "Show more". */
const FIRST_ROWS = 5;

const LiveBadges: React.FC<{ counts?: LiveCounts }> = ({ counts }) => (
  <>
    {!!counts?.needs && <span className={p.live} data-kind="needs">{counts.needs} need{counts.needs === 1 ? 's' : ''} you</span>}
    {!!counts?.running && <span className={p.live}>{counts.running} running</span>}
    {!!counts?.paused && <span className={p.live} data-kind="paused">{counts.paused} paused</span>}
  </>
);

export const MobileProjects: React.FC<{
  /** The dashboard's running and paused tasks, for what runs in each project now. */
  live?: Live;
  onOpenProject: (projectId: string, taskId?: string) => void;
  onNew: () => void;
  /** Open the research map: the areas worked on across the projects. */
  onOpenMap?: () => void;
  refreshToken?: number;
}> = ({ live, onOpenProject, onNew, onOpenMap, refreshToken }) => {
  const [projects, setProjects] = useState<ProjectWithTasks[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    let alive = true;
    setError(null);
    listProjects(true)
      .then((list) => { if (alive) setProjects(list); })
      .catch((err: unknown) => { if (alive) setError(errorText(err)); });
    return () => { alive = false; };
  }, [tick, refreshToken]);

  const byProject = useMemo(() => liveCounts(live, 'projectId'), [live]);
  const byTask = useMemo(() => liveCounts(live, 'taskId'), [live]);
  const all = useMemo(() => visibleProjects(projects ?? []), [projects]);
  const archived = useMemo(() => (projects ?? []).filter((x) => x.archived).sort((a, b) => a.name.localeCompare(b.name)), [projects]);
  const shown = useMemo(() => filterProjects(showArchived ? [...all, ...archived] : all, query), [all, archived, showArchived, query]);

  return (
    <div className={now.app} data-testid="mobile-projects">
      <header className={now.bar}>
        <TabTitle>Projects</TabTitle>
        {onOpenMap && <button type="button" className={now.barButton} onClick={onOpenMap} aria-label="Research map"><MapIcon /></button>}
        <button type="button" className={now.barButton} onClick={() => setTick((t) => t + 1)} aria-label="Refresh"><RefreshIcon /></button>
        <button type="button" className={now.barButton} onClick={onNew} aria-label="New session"><PlusIcon /></button>
      </header>
      <div className={now.body}>
        {all.length > 5 && (
          <input
            className={styles.search}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search projects and tasks"
            aria-label="Search projects and tasks"
          />
        )}
        {error && (
          <div className={now.alert} role="alert">
            <span>Could not load the projects. {error}</span>
            <button type="button" className={styles.secondary} onClick={() => setTick((t) => t + 1)}>Retry</button>
          </div>
        )}
        {projects === null ? (
          !error && <div className={now.thinking}><span className={now.spin} />Loading…</div>
        ) : shown.length === 0 ? (
          <div className={now.empty}>{all.length === 0 ? 'No projects yet.' : 'Nothing matches.'}</div>
        ) : (
          <div className={p.projectList}>
            {shown.map((project) => {
              const tasks = visibleTasks(project);
              const onlyDefault = tasks.length === 1 && tasks[0].builtin;
              return (
                <article key={project.id} className={p.projectCard} data-testid="m-project">
                  <button type="button" className={p.projectMain} onClick={() => onOpenProject(project.id)}>
                    <span className={p.projectTop}>
                      <span className={p.projectName}>{project.name}</span>
                      {project.archived && <span className={p.archived}>archived</span>}
                      <LiveBadges counts={byProject.get(project.id)} />
                    </span>
                    {project.description && <span className={p.projectDesc}>{project.description}</span>}
                    {project.defaultDirectory && <span className={p.projectDir}>{project.defaultDirectory}</span>}
                  </button>
                  {tasks.length > 0 && !onlyDefault && (
                    <div className={p.taskChips} aria-label={`Tasks of ${project.name}`}>
                      {tasks.map((task) => {
                        const c = byTask.get(task.id);
                        const active = (c?.running ?? 0) + (c?.needs ?? 0);
                        return (
                          <button key={task.id} type="button" className={p.taskChip} onClick={() => onOpenProject(project.id, task.id)}>
                            <span className={p.chipLabel}>{task.name}</span>
                            {active > 0 && <span className={p.chipCount} aria-label={`${active} running`}>{active}</span>}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
        {projects !== null && (creating ? (
          <NewProject onCancel={() => setCreating(false)} onCreated={(id) => { setCreating(false); setTick((t) => t + 1); onOpenProject(id); }} />
        ) : (
          <div className={p.listFoot}>
            <button type="button" className={styles.secondary} onClick={() => setCreating(true)}>New project</button>
            {archived.length > 0 && (
              <button type="button" className={styles.secondary} aria-pressed={showArchived} onClick={() => setShowArchived((v) => !v)}>
                {showArchived ? 'Hide archived' : `Show archived (${archived.length})`}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};

const NewProject: React.FC<{ onCancel: () => void; onCreated: (projectId: string) => void }> = ({ onCancel, onCreated }) => {
  const [name, setName] = useState('');
  const [directory, setDirectory] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      onCreated((await createProject(name.trim(), undefined, directory.trim() || undefined)).id);
    } catch (err) {
      setError(errorText(err));
      setSaving(false);
    }
  };
  return (
    <form className={`${p.info} ${p.inlineForm}`} aria-label="New project" onSubmit={(event) => void create(event)}>
      <label className={styles.field}>
        Name of the new project
        <input className={styles.input} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      </label>
      <label className={styles.field}>
        New sessions start in (optional)
        <input className={styles.input} value={directory} onChange={(e) => setDirectory(e.target.value)} placeholder="/home/me/project" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
      </label>
      {error && <p className={p.formError} role="alert">{error}</p>}
      <div className={p.inlineActions}>
        <button type="button" className={styles.secondary} disabled={saving} onClick={onCancel}>Cancel</button>
        <button type="submit" className={styles.primary} disabled={saving || !name.trim()}>{saving ? 'Creating…' : 'Create'}</button>
      </div>
    </form>
  );
};

export const MobileProject: React.FC<{
  projectId: string;
  /** Open on this task's sessions alone (the filter can widen it); none for every task's. */
  taskId?: string;
  live?: Live;
  onBack: () => void;
  onOpenSession: (id: string) => void;
  /** Start a session filed under this scope (the launcher). */
  onNew: (scope: WorkspaceScope) => void;
  /** The desktop's overview of the project: status updates, every detail. */
  onOverview?: () => void;
}> = ({ projectId, taskId, live, onBack, onOpenSession, onNew, onOverview }) => {
  const [projects, setProjects] = useState<ProjectWithTasks[] | null>(null);
  const [sessions, setSessions] = useState<WorkspaceActivity[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [filter, setFilter] = useState(taskId ?? '');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [dirDraft, setDirDraft] = useState<string | null>(null);
  const [newTask, setNewTask] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setError(null);
    // The overview carries the projects (archived ones too) beside the sessions.
    getProjectOverview(projectId)
      .then((overview) => {
        if (!alive) return;
        setProjects(overview.projects);
        setSessions(overview.sessions.filter((s) => s.projectId === projectId));
      })
      .catch((err: unknown) => { if (alive) setError(errorText(err)); });
    return () => { alive = false; };
  }, [projectId, tick]);

  const project = projects?.find((x) => x.id === projectId);
  const rows = useMemo(() => projectSessionRows(sessions ?? [], live), [sessions, live]);
  const sections = useMemo(() => (project ? taskSections(project, rows) : []), [project, rows]);
  const shown = filter ? sections.filter((s) => s.task.id === filter) : sections;
  // The chosen task's chip in view: opened from a task, it may sit past the screen's edge.
  const filterRow = useRef<HTMLDivElement>(null);
  useEffect(() => {
    filterRow.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
  }, [filter, sections.length, sessions]);
  const scopeFor = (task?: string): WorkspaceScope => ({ projectId, taskId: task || defaultTaskId(projectId) });

  const saveDirectory = async () => {
    if (dirDraft === null) return;
    setSaving(true);
    setFormError(null);
    try {
      await setProjectDirectory(projectId, dirDraft.trim());
      setDirDraft(null);
      setTick((t) => t + 1);
    } catch (err) {
      setFormError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const archive = async (value: boolean) => {
    setSaving(true);
    setFormError(null);
    try {
      await setProjectArchived(projectId, value);
      setTick((t) => t + 1);
    } catch (err) {
      setFormError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const addTask = async () => {
    const name = newTask?.trim();
    if (!name) return;
    setSaving(true);
    setFormError(null);
    try {
      const task = await createTask(projectId, name);
      setNewTask(null);
      setFilter(task.id);
      setTick((t) => t + 1);
    } catch (err) {
      setFormError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const toggleMore = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className={styles.screen} data-testid="mobile-project">
      <header className={styles.topBar}>
        <button type="button" className={styles.iconButton} onClick={onBack} aria-label="Back"><BackIcon /></button>
        <div className={styles.topTitle}>{project?.name ?? (projects ? projectId : 'Project')}</div>
        <button type="button" className={styles.iconButton} onClick={() => setTick((t) => t + 1)} aria-label="Refresh"><RefreshIcon /></button>
        <button type="button" className={styles.iconButton} onClick={() => onNew(scopeFor(filter))} aria-label="New session" data-testid="m-project-new">
          <PlusIcon />
        </button>
      </header>
      <div className={now.app}>
        <div className={now.body}>
          {error && (
            <div className={now.alert} role="alert">
              <span>{error}</span>
              <button type="button" className={styles.secondary} onClick={() => setTick((t) => t + 1)}>Retry</button>
            </div>
          )}
          {projects && !project && !error && <div className={now.empty}>There is no project “{projectId}”.</div>}
          {project && (
            <section className={p.info} aria-label="About the project">
              {project.archived && (
                <div className={p.infoRow}>
                  <span className={p.archived}>archived</span>
                  <span>Left out of the lists and pickers.</span>
                  <button type="button" className={`${now.linkBtn} ${p.rowLink}`} disabled={saving} onClick={() => void archive(false)}>Restore</button>
                </div>
              )}
              {project.description && <p className={p.infoDesc}>{project.description}</p>}
              {project.status && (
                <p>
                  <span className={p.pill} data-status={WORK_STATUS_PILL[project.status]}>{WORK_STATUS_LABELS[project.status]}</span>{' '}
                  {project.statusNote}
                </p>
              )}
              {dirDraft === null ? (
                <div className={p.infoRow}>
                  <span className={p.infoLabel}>Directory</span>
                  <span className={p.path}>{project.defaultDirectory ?? <span className={p.muted}>none: say one each time</span>}</span>
                  <button type="button" className={`${now.linkBtn} ${p.rowLink}`} onClick={() => { setFormError(null); setDirDraft(project.defaultDirectory ?? ''); }}>
                    {project.defaultDirectory ? 'Change' : 'Set'}
                  </button>
                </div>
              ) : (
                <div className={p.inlineForm}>
                  <label className={styles.field}>
                    New sessions of this project start in
                    <input
                      className={styles.input}
                      value={dirDraft}
                      onChange={(e) => setDirDraft(e.target.value)}
                      placeholder="/home/me/project"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      aria-label="Project directory"
                    />
                  </label>
                  {formError && <p className={p.formError} role="alert">{formError}</p>}
                  <div className={p.inlineActions}>
                    <button type="button" className={styles.secondary} disabled={saving} onClick={() => { setDirDraft(null); setFormError(null); }}>Cancel</button>
                    <button type="button" className={styles.primary} disabled={saving} onClick={() => void saveDirectory()}>{saving ? 'Saving…' : 'Save'}</button>
                  </div>
                </div>
              )}
            </section>
          )}
          {project && sections.length > 1 && (
            <div className={p.filterRow} role="group" aria-label="Tasks" ref={filterRow}>
              <button type="button" className={p.taskChip} aria-pressed={filter === ''} onClick={() => setFilter('')}>All tasks</button>
              {sections.map(({ task, rows: taskRows }) => (
                <button key={task.id} type="button" className={p.taskChip} aria-pressed={filter === task.id} onClick={() => setFilter(task.id)}>
                  <span className={p.chipLabel}>{task.name}</span>
                  {taskRows.length > 0 && <span className={p.chipCount}>{taskRows.length}</span>}
                </button>
              ))}
            </div>
          )}
          {project && sessions === null && !error && <div className={now.thinking}><span className={now.spin} />Loading sessions…</div>}
          {project && sessions !== null && shown.map(({ task, rows: taskRows }) => {
            const all = expanded.has(task.id);
            const visible = all ? taskRows : taskRows.slice(0, FIRST_ROWS);
            return (
              <section key={task.id} className={now.section} data-testid="m-task-section">
                <div className={now.sectionHead}>
                  <h2>{task.name}{task.archived ? ' (archived)' : ''}</h2>
                  <div className={p.sectionActions}>
                    {taskRows.length > 0 && <span>{taskRows.length}</span>}
                    <button type="button" className={now.linkBtn} onClick={() => onNew(scopeFor(task.id))} aria-label={`New session in ${task.name}`}>+ New</button>
                  </div>
                </div>
                {taskRows.length === 0 ? (
                  <div className={now.empty}>No sessions yet.</div>
                ) : (
                  <div className={styles.cardList}>
                    {visible.map((row) => (
                      <button key={row.id} type="button" className={styles.row} onClick={() => onOpenSession(row.id)} data-testid="m-project-session">
                        <span className={styles.rowIcon} data-kind={row.kind} aria-hidden="true">{KIND_ICONS[row.kind] ?? '💬'}</span>
                        <span className={styles.rowBody}>
                          <span className={styles.rowTitle}>{row.title}</span>
                          <span className={styles.rowMeta}>
                            {[
                              when(row.updatedAt),
                              KIND_NAMES[row.kind] ?? row.kind,
                              row.spawned ? `+${row.spawned} under it` : '',
                              row.directory && row.directory !== project.defaultDirectory ? shortPath(row.directory) : '',
                            ].filter(Boolean).join(' · ')}
                          </span>
                        </span>
                        <span className={p.pill} data-status={row.status}>{STATUS_LABELS[row.status] ?? row.status}</span>
                      </button>
                    ))}
                  </div>
                )}
                {taskRows.length > FIRST_ROWS && (
                  <button type="button" className={`${now.linkBtn} ${p.more}`} onClick={() => toggleMore(task.id)}>
                    {all ? 'Show fewer' : `Show ${taskRows.length - FIRST_ROWS} more`}
                  </button>
                )}
              </section>
            );
          })}
          {project && (
            newTask === null ? (
              <button type="button" className={now.linkBtn} onClick={() => { setFormError(null); setNewTask(''); }}>+ New task</button>
            ) : (
              <div className={`${p.info} ${p.inlineForm}`}>
                <label className={styles.field}>
                  New task in {project.name}
                  <input className={styles.input} value={newTask} maxLength={80} onChange={(e) => setNewTask(e.target.value)} aria-label="Task name" />
                </label>
                {formError && <p className={p.formError} role="alert">{formError}</p>}
                <div className={p.inlineActions}>
                  <button type="button" className={styles.secondary} disabled={saving} onClick={() => { setNewTask(null); setFormError(null); }}>Cancel</button>
                  <button type="button" className={styles.primary} disabled={saving || !newTask.trim()} onClick={() => void addTask()}>{saving ? 'Creating…' : 'Create'}</button>
                </div>
              </div>
            )
          )}
          {project && <RecentDeliverables projectId={projectId} limit={8} />}
          {project && <RecentArtifacts projectId={projectId} limit={8} />}
          {project && onOverview && (
            <button type="button" className={now.linkBtn} onClick={onOverview}>Status updates and the full overview</button>
          )}
          {project && !project.builtin && !project.archived && (
            <button type="button" className={now.linkBtn} disabled={saving} onClick={() => void archive(true)} title="Hides it from lists and pickers. Its sessions, knowledge and files stay.">Archive project</button>
          )}
          {formError && dirDraft === null && newTask === null && <p className={p.formError} role="alert">{formError}</p>}
        </div>
      </div>
    </div>
  );
};

export default MobileProjects;
