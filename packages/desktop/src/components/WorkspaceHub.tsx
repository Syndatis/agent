import Add from '@mui/icons-material/Add';
import AddComment from '@mui/icons-material/AddComment';
import Archive from '@mui/icons-material/Archive';
import Edit from '@mui/icons-material/Edit';
import EditNote from '@mui/icons-material/EditNote';
import FilterListOff from '@mui/icons-material/FilterListOff';
import Refresh from '@mui/icons-material/Refresh';
import RocketLaunch from '@mui/icons-material/RocketLaunch';
import Unarchive from '@mui/icons-material/Unarchive';
import type { ConnectionConfig } from '@syndatis-agent/core/types';
import { isAgentProvider, isConnectionActive, isLLMProvider, usableTextConnections } from '@syndatis-agent/core/types/connection';
import type { CodingProvider, ExecutionSettings, TaskExecutor, WorkStatus, WorkspaceActivity } from '@syndatis-agent/session-view';
import { serverDate, serverTimeMs } from '@syndatis-agent/session-view';
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';

import { useDismissOnOutsidePointer } from '../hooks/useDismissOnOutsidePointer';
import { agentName } from '../lib/agent-labels';
import {
  createAgentSession, createTask, getConnections, getDefaultConnectionId, getProjectOverview, getWorkspaceOverview,
  sendSessionMessage, setProjectArchived, setProjectDirectory, setProjectRestricted, setTaskArchived, updateWorkStatus,
  type Project, type Task, type WorkspaceOverviewData, type WorkspaceScope,
} from '../lib/api';
import { useAppearance } from '../lib/appearance';
import { KIND_LABELS } from '../lib/dashboard-format';
import {
  buildSessionTree,
  countDescendants,
  type SessionTreeNode,
} from '../lib/session-tree';
import { GENERAL_PROJECT_ID, defaultTaskId } from '../lib/workspace-scope';

import ActionButton from './ActionButton';
import DirectoryPicker from './DirectoryPicker';
import ExecutionSelector from './ExecutionSelector';
import loadingStyles from './Loading.module.css';
import RecentArtifacts from './RecentArtifacts';
import RecentDeliverables from './RecentDeliverables';
import styles from './WorkspaceHub.module.css';

interface Props {
  onOpenSession: (id: string) => void;
  projectId?: string;
  /**
   * Open a new chat pre-filed under a scope — used by the per-task "chat"
   * button. A connection given alongside starts the chat on that one instead
   * of the default (the ">" button's menu).
   */
  onNewChat?: (scope: WorkspaceScope, connection?: ConnectionConfig) => void;
  /** After a project or task is archived or restored, so the sidebar reloads its list. */
  onScopesChanged?: () => void;
}
const statusLabels: Record<string, string> = {
  untracked: 'Not set', planned: 'Planned', active: 'Active', blocked: 'Blocked', done: 'Done', idle: 'Idle',
  running: 'Running', 'waiting-input': 'Needs input', completed: 'Run finished', interrupted: 'Interrupted', error: 'Failed',
};
const providerLabels: Record<string, string> = { ...KIND_LABELS, coordinator: 'Coordinator' };
/** What the launch form tells the user about each coding agent's approvals and read-only mode. */
const CODING_CAPTIONS: Record<CodingProvider, string> = {
  'claude-code': 'Claude uses Auto approval mode. Requests that still need your decision appear in the conversation. Read-only tasks expose Read, Glob, and Grep.',
  codex: 'Codex uses automatic approval review with the selected sandbox.',
  antigravity: "Requests to edit files or run commands appear in the conversation for you to allow or deny. Read-only tasks turn them down. Antigravity runs under Google's own Antigravity terms.",
  'mistral-agents': "Edits and commands follow your native permission settings: they run on their own unless a rule denies them or holds them for you to allow. Read-only tasks turn them down. Mistral Agents is driven by vibe-acp and runs under Mistral's own terms.",
};
const busy = (session: WorkspaceActivity) => session.status === 'running' || session.status === 'waiting-input';
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function Badge({ status }: { status: string }) {
  return <span className={styles.badge} data-status={status}>{statusLabels[status] ?? status}</span>;
}

export default function WorkspaceHub({ onOpenSession, projectId: selectedProjectId, onNewChat, onScopesChanged }: Props) {
  const { appearance } = useAppearance();
  const [data, setData] = useState<WorkspaceOverviewData>();
  /** The project `data` was loaded for ('' = every project); another project's data reads as still loading. */
  const [dataProjectId, setDataProjectId] = useState<string>();
  const [error, setError] = useState('');
  const projectId = selectedProjectId ?? '';
  const [taskId, setTaskId] = useState('');
  const [search, setSearch] = useState('');
  const [sessionLimit, setSessionLimit] = useState(100);
  // Which sessions are expanded to reveal the sessions they spawned.
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(new Set());
  useEffect(() => setSessionLimit(100), [projectId, taskId, search]);
  // The selected project is owned by the sidebar now; drop any task filter
  // when it changes so we never show a task from a different project.
  useEffect(() => setTaskId(''), [projectId]);
  const [archived, setArchived] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [creatingTask, setCreatingTask] = useState(false);
  const [editing, setEditing] = useState<{ kind: 'projects' | 'tasks'; item: Project | Task }>();
  // Inline editor for the focused project's default directory.
  const [editingDir, setEditingDir] = useState(false);
  const [dirDraft, setDirDraft] = useState('');
  const [savingDir, setSavingDir] = useState(false);
  const [dirError, setDirError] = useState('');
  const [savingRestricted, setSavingRestricted] = useState(false);
  const [restrictedError, setRestrictedError] = useState('');
  /** The project or task whose archived flag is being saved, and why the last save failed. */
  const [archiving, setArchiving] = useState('');
  const [archiveError, setArchiveError] = useState('');
  // Drop the directory editor when the focused project changes.
  useEffect(() => { setEditingDir(false); setDirError(''); setArchiveError(''); }, [projectId]);
  // The connection menu behind the ">" next to New chat: the connections a
  // new chat can start on, the starred one among them, and how the load that
  // runs each time the menu opens went.
  const [connectionMenuOpen, setConnectionMenuOpen] = useState(false);
  const [menuConnections, setMenuConnections] = useState<ConnectionConfig[]>([]);
  const [menuDefaultId, setMenuDefaultId] = useState<string | null>(null);
  const [menuLoading, setMenuLoading] = useState(false);
  const [menuError, setMenuError] = useState('');
  const menuId = useId();
  const newChatRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const closeConnectionMenu = useCallback(() => setConnectionMenuOpen(false), []);
  useDismissOnOutsidePointer(newChatRef, connectionMenuOpen, closeConnectionMenu);
  /**
   * Open the menu, loading the connections afresh: one added or deactivated
   * since the last look then shows as it is now.
   */
  const openConnectionMenu = () => {
    setConnectionMenuOpen(true);
    setMenuLoading(true);
    setMenuError('');
    Promise.all([getConnections(), getDefaultConnectionId().catch(() => null)])
      .then(([rows, starred]) => {
        // A chat runs on a text connection or on a coding agent's: a speech
        // connection cannot start one, and a deactivated one starts nothing.
        setMenuConnections(rows.filter((c) => isConnectionActive(c) && isLLMProvider(c.provider)));
        setMenuDefaultId(starred);
      })
      .catch((err) => setMenuError(message(err)))
      .finally(() => setMenuLoading(false));
  };
  const alive = useRef(true);
  const pending = useRef(false);
  const shownProjectId = useRef(projectId);
  shownProjectId.current = projectId;
  const refresh = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    const requested = shownProjectId.current;
    try {
      // A project's page asks for that project alone: the whole workspace is megabytes.
      const next = await (requested ? getProjectOverview(requested) : getWorkspaceOverview());
      if (alive.current && requested === shownProjectId.current) { setData(next); setDataProjectId(requested); setError(''); }
    } catch (err) { if (alive.current && requested === shownProjectId.current) setError(message(err)); }
    finally {
      pending.current = false;
      // The user moved to another project while this one loaded: load the one on screen.
      if (alive.current && requested !== shownProjectId.current) void refresh();
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 5000);
    return () => { alive.current = false; clearInterval(timer); };
  }, [refresh]);
  useEffect(() => { setError(''); void refresh(); }, [projectId, refresh]);
  const loading = !error && (data === undefined || dataProjectId !== projectId);
  const projects = (data?.projects ?? []).filter((p) => archived || !p.archived);
  const project = data?.projects.find((p) => p.id === projectId);
  useEffect(() => { if (project?.archived) setArchived(true); }, [project?.id, project?.archived]);
  const sessions = (data?.sessions ?? []).filter((s) => (!projectId || s.projectId === projectId)
    && (!taskId || s.taskId === taskId)
    && (archived || (!data?.projects.find((p) => p.id === s.projectId)?.archived && !data?.projects.flatMap((p) => p.tasks).find((t) => t.id === s.taskId)?.archived))
    && `${s.title} ${s.summary} ${s.kind}`.toLowerCase().includes(search.toLowerCase()));
  // Most-recently-active task first; a task with no sessions sorts to the end.
  const lastActivity = (id: string) => (data?.sessions ?? [])
    .filter((s) => s.taskId === id)
    .reduce((max, s) => Math.max(max, serverTimeMs(s.updatedAt)), 0);
  const tasks = (project?.tasks.filter((t) => archived || !t.archived) ?? [])
    .slice()
    .sort((a, b) => lastActivity(b.id) - lastActivity(a.id) || a.name.localeCompare(b.name));

  const chatScope: WorkspaceScope = projectId
    ? { projectId, taskId: defaultTaskId(projectId) }
    : { projectId: GENERAL_PROJECT_ID, taskId: defaultTaskId(GENERAL_PROJECT_ID) };

  const saveDir = async () => {
    if (!project) return;
    setSavingDir(true); setDirError('');
    try {
      await setProjectDirectory(project.id, dirDraft.trim());
      setEditingDir(false);
      await refresh();
    } catch (err) { setDirError(message(err)); }
    finally { setSavingDir(false); }
  };

  const saveRestricted = async (restricted: boolean) => {
    if (!project) return;
    setSavingRestricted(true); setRestrictedError('');
    try {
      await setProjectRestricted(project.id, restricted);
      await refresh();
    } catch (err) { setRestrictedError(message(err)); }
    finally { setSavingRestricted(false); }
  };

  const saveArchived = async (kind: 'project' | 'task', id: string, value: boolean) => {
    setArchiving(id); setArchiveError('');
    try {
      await (kind === 'project' ? setProjectArchived(id, value) : setTaskArchived(id, value));
      await refresh();
      onScopesChanged?.();
    } catch (err) { setArchiveError(message(err)); }
    finally { setArchiving(''); }
  };
  const archiveHint = 'Archiving hides it from lists and pickers. Its sessions, knowledge and files stay, and Include archived shows it again.';

  const toggleSession = (id: string) => setExpandedSessions((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  // Fold the filtered activity into a parent/child forest. A spawned session
  // (coding / workflow / chat launched by another) is hidden until its parent
  // is expanded; the "Show more" cap counts ROOTS, not the flattened list. A
  // session whose parent fell outside this filtered slice reads as a root.
  const sessionRoots = buildSessionTree(sessions);

  const renderSessionNodes = (nodes: Array<SessionTreeNode<WorkspaceActivity>>, depth: number): React.ReactNode[] =>
    nodes.flatMap((node) => {
      const session = node.item;
      const hasChildren = node.children.length > 0;
      const expanded = expandedSessions.has(session.id);
      const subtree = countDescendants(node);
      const rows: React.ReactNode[] = [
        <button className={styles.session} key={session.id} onClick={() => onOpenSession(session.id)}
          aria-expanded={hasChildren ? expanded : undefined}
          onKeyDown={(e) => {
            // Folding lives on the row, which is the only focusable element here.
            // A focusable caret nested inside a <button> is invalid HTML and an
            // axe `nested-interactive` violation, and it was unreachable by Tab
            // anyway; the caret below is a mouse affordance only.
            if (!hasChildren) return;
            if (e.key === 'ArrowRight' && !expanded) { e.preventDefault(); toggleSession(session.id); }
            if (e.key === 'ArrowLeft' && expanded) { e.preventDefault(); toggleSession(session.id); }
          }}
          style={{ ['--session-depth' as string]: String(depth) } as React.CSSProperties}>
          <div className={styles.sessionTop}>
            {hasChildren
              ? <span className={styles.sessionCaret} aria-hidden="true"
                  onClick={(e) => { e.stopPropagation(); toggleSession(session.id); }}>
                  {expanded ? '▾' : '▸'}
                </span>
              : <span className={styles.sessionCaretSpacer} aria-hidden="true" />}
            <span className={styles.provider}>{providerLabels[session.kind] ?? session.kind}</span>
            <strong>{session.title}</strong>
            {hasChildren && <span className={styles.sessionSize} title={`${subtree} session${subtree === 1 ? '' : 's'} spawned from this one`}>{subtree}</span>}
            <Badge status={session.status} /><time>{formatTime(session.updatedAt)}</time>
          </div>
          <p>{plainSummary(session.summary) || (busy(session) ? 'Working — open the session for live activity.' : 'No assistant response recorded yet.')}</p>
          <small>{data?.projects.find((p) => p.id === session.projectId)?.name ?? session.projectId} / {data?.projects.flatMap((p) => p.tasks).find((t) => t.id === session.taskId)?.name ?? session.taskId}{session.projectDirectory ? ` · ${session.projectDirectory}` : ''}</small>
        </button>,
      ];
      if (hasChildren && expanded) rows.push(...renderSessionNodes(node.children, depth + 1));
      return rows;
    });

  return <section className={styles.hub} aria-label="Workspace">
    <header className={styles.header}>
      <div><span className={styles.eyebrow}>{appearance.title === appearance.defaultTitle ? 'SYNDATIS WORKSPACE' : appearance.title}</span><h1>{project?.name ?? (projectId ? '\u00a0' : 'All projects')}{project?.archived && <>{' '}<span className={styles.archivedTag}>archived</span></>}</h1></div>
      <label className={styles.archive}><input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> Include archived</label>
    </header>
    {error && <div role="alert" className={styles.error}>{error} <button onClick={() => void refresh()}>Retry</button></div>}
    {loading && <div className={loadingStyles.strip} role="status"><span className={loadingStyles.spinner} aria-hidden="true" />Loading {project?.name ?? (projectId ? 'the project' : 'your workspace')}…</div>}
    <main className={`${styles.overview} ${loading ? loadingStyles.veiled : ''}`} aria-busy={loading}>
      <div className={styles.titleRow}>
        <div><p>{project?.description || 'Follow the work, understand what changed, and choose the next step.'}</p></div>
        <div className={styles.titleActions}>
          {onNewChat && <div className={styles.newChat} ref={newChatRef} onKeyDown={(e) => {
            // Escape closes the menu wherever the focus is inside the split control, and hands it back to the ">" button.
            if (e.key !== 'Escape' || !connectionMenuOpen) return;
            e.stopPropagation();
            closeConnectionMenu();
            menuTriggerRef.current?.focus();
          }}>
            <ActionButton plain icon={<AddComment fontSize="small" />} label="New chat" onClick={() => onNewChat(chatScope)} />
            <button
              type="button"
              className={styles.newChatMore}
              ref={menuTriggerRef}
              aria-expanded={connectionMenuOpen}
              aria-controls={connectionMenuOpen ? menuId : undefined}
              aria-label="New chat on another connection"
              title="New chat on another connection"
              onClick={() => connectionMenuOpen ? closeConnectionMenu() : openConnectionMenu()}
            >{'>'}</button>
            {connectionMenuOpen && <ul id={menuId} className={styles.connectionMenu} aria-label="Connections for the new chat">
              {menuLoading && menuConnections.length === 0 && <li className={styles.connectionMenuNote}>Loading connections…</li>}
              {menuError && <li className={styles.connectionMenuError} role="alert">{menuError}</li>}
              {!menuLoading && !menuError && menuConnections.length === 0 && <li className={styles.connectionMenuNote}>No active connections</li>}
              {menuConnections.map((c) => {
                const kind = isAgentProvider(c.provider) ? agentName(c.provider) : c.provider;
                const isDefault = c.id === menuDefaultId;
                return <li key={c.id}>
                  <button type="button" aria-label={`${c.name} (${kind}${isDefault ? ', default' : ''})`} onClick={() => { closeConnectionMenu(); onNewChat(chatScope, c); }}>
                    <span className={styles.connectionName}>{c.name}</span>
                    <span className={styles.connectionKind}>{kind}{isDefault ? ' · default' : ''}</span>
                  </button>
                </li>;
              })}
            </ul>}
          </div>}
          <ActionButton plain icon={<RocketLaunch fontSize="small" />} label="New task" className={styles.primary} onClick={() => setLaunching(true)} />
        </div>
      </div>
      <div className={styles.metrics}>
        <div><strong>{sessions.filter((s) => s.status === 'running').length}</strong><span>Running now</span></div>
        <div><strong>{sessions.filter((s) => ['waiting-input', 'error', 'interrupted'].includes(s.status)).length}</strong><span>Need attention</span></div>
        <div><strong>{project ? tasks.filter((t) => t.status === 'done').length : projects.filter((p) => p.status === 'active').length}</strong><span>{project ? 'Tasks completed' : 'Active projects'}</span></div>
        <div><strong>{sessions.length}</strong><span>Sessions in view</span></div>
      </div>
      {project && <section className={styles.statusPanel}>
        <div className={styles.sectionHeading}><h3>Project status</h3><div>
          <ActionButton plain icon={<EditNote fontSize="small" />} label="Update status" onClick={() => setEditing({ kind: 'projects', item: project })} />
          {!project.builtin && <ActionButton plain icon={project.archived ? <Unarchive fontSize="small" /> : <Archive fontSize="small" />} label={project.archived ? 'Unarchive project' : 'Archive project'} disabled={archiving === project.id} tip={archiveHint} onClick={() => void saveArchived('project', project.id, !project.archived)} />}
        </div></div>
        <Badge status={project.status ?? 'untracked'} /><p>{project.statusNote || 'No status note yet. Record the outcome, evidence, or current blocker here.'}</p>
        {project.nextStep && <p><strong>Next step</strong> {project.nextStep}</p>}
        <small>Updated {formatTime(project.updatedAt)} · Status is recorded explicitly.</small>
        {archiveError && <p role="alert" className={styles.error}>{archiveError}</p>}
      </section>}
      {project && <section className={styles.statusPanel}>
        <div className={styles.sectionHeading}><h3>Project directory</h3>
          {!editingDir && <ActionButton plain icon={<Edit fontSize="small" />} label={project.defaultDirectory ? 'Change' : 'Set directory'} onClick={() => { setDirDraft(project.defaultDirectory ?? ''); setEditingDir(true); }} />}
        </div>
        {editingDir
          ? <div className={styles.dirEditor}>
              <DirectoryPicker id="project-directory" value={dirDraft} onChange={setDirDraft} />
              <div className={styles.dirActions}>
                <button type="button" className={styles.primary} disabled={savingDir} onClick={() => void saveDir()}>{savingDir ? 'Saving…' : 'Save'}</button>
                <button type="button" disabled={savingDir} onClick={() => { setEditingDir(false); setDirError(''); }}>Cancel</button>
                {project.defaultDirectory && <button type="button" disabled={savingDir} onClick={() => { setDirDraft(''); }}>Clear</button>}
              </div>
              {dirError && <p role="alert" className={styles.error}>{dirError}</p>}
            </div>
          : <p>{project.defaultDirectory ? <code>{project.defaultDirectory}</code> : 'No default directory — chats for this project open in the global project root.'}</p>}
        <small>Chats started for this project open here. Each session can still be repointed individually.</small>
      </section>}
      {project && <section className={styles.statusPanel}>
        <div className={styles.sectionHeading}><h3>Session messaging</h3>
          <label>
            <input
              type="checkbox"
              checked={project.restricted === true}
              disabled={savingRestricted}
              onChange={(event) => void saveRestricted(event.target.checked)}
            />
            {' '}Restricted
          </label>
        </div>
        <p>{project.restricted
          ? 'Sessions filed here may message only sessions of this project. A session elsewhere can still write to one of these.'
          : 'Sessions filed here may message any session. Mark the project restricted to keep its sessions inside it.'}</p>
        {restrictedError && <p role="alert" className={styles.error}>{restrictedError}</p>}
        <small>Applies to session_send_message, from a chat, a workflow or a coding agent.</small>
      </section>}
      {project && <section>
        <div className={styles.sectionHeading}><h3>Tasks</h3><div><ActionButton plain icon={<FilterListOff fontSize="small" />} label="Show all sessions" onClick={() => setTaskId('')} disabled={!taskId} /><ActionButton plain icon={<Add fontSize="small" />} label="+ New task" onClick={() => setCreatingTask(true)} /></div></div>
        <div className={styles.taskGrid}>{tasks.map((task) => {
          const activity = data?.sessions.filter((s) => s.taskId === task.id) ?? [];
          return <article key={task.id} className={`${styles.taskCard} ${taskId === task.id ? styles.selected : ''}`}>
            <div className={styles.sectionHeading}><button className={styles.taskName} onClick={() => setTaskId(task.id)}>{task.name}{task.archived && <>{' '}<span className={styles.archivedTag}>archived</span></>}</button><Badge status={task.status ?? 'untracked'} /></div>
            <p>{task.statusNote || task.description || 'No status recorded yet.'}</p>
            {task.nextStep && <small>Next: {task.nextStep}</small>}
            <footer><button onClick={() => setTaskId(task.id)}>{activity.length} sessions · {activity.filter(busy).length} active</button><div>{onNewChat && <ActionButton plain icon={<AddComment fontSize="small" />} label="Chat" onClick={() => onNewChat({ projectId: task.projectId, taskId: task.id })} tip={`New chat about ${task.name}`} />}<ActionButton plain icon={<EditNote fontSize="small" />} label="Update" onClick={() => setEditing({ kind: 'tasks', item: task })} />{!task.builtin && <ActionButton plain icon={task.archived ? <Unarchive fontSize="small" /> : <Archive fontSize="small" />} label={task.archived ? 'Unarchive' : 'Archive'} disabled={archiving === task.id} tip={archiveHint} onClick={() => void saveArchived('task', task.id, !task.archived)} />}</div></footer>
          </article>;
        })}</div>
      </section>}
      <RecentDeliverables
        projectId={projectId || undefined}
        limit={project ? 20 : 10}
        projectName={project ? undefined : (id) => data?.projects.find((p) => p.id === id)?.name ?? id}
      />
      <RecentArtifacts
        projectId={projectId || undefined}
        limit={project ? 20 : 10}
        projectName={project ? undefined : (id) => data?.projects.find((p) => p.id === id)?.name ?? id}
      />
      <section className={styles.activity}>
        <div className={styles.sectionHeading}><h3>{taskId ? tasks.find((t) => t.id === taskId)?.name : 'Recent activity'}</h3><input aria-label="Search sessions" placeholder="Search sessions and outcomes…" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        <p className={styles.caption}>Last responses from chats, workflows, and coding tasks. A finished run does not mark a task done.</p>
        {sessions.length === 0 ? <div className={styles.empty}><h3>No sessions here yet</h3><p>Launch a task or start a chat to move this work forward.</p>{onNewChat && <button onClick={() => onNewChat(chatScope)}>Start a chat →</button>}</div>
          : <div className={styles.sessionList}>{renderSessionNodes(sessionRoots.slice(0, sessionLimit), 0)}</div>}
        {sessionRoots.length > sessionLimit && <button onClick={() => setSessionLimit((limit) => limit + 100)}>Show more sessions ({sessionRoots.length - sessionLimit} remaining)</button>}
        {data?.historyMayBeTruncated && <p className={styles.caption}>Showing up to {data.historyLimits.chats} saved chats and {data.historyLimits.workflows} workflow runs, plus live sessions.</p>}
      </section>
      <footer className={styles.refresh}>Refreshes every 5 seconds · {data ? `Updated ${formatTime(data.generatedAt)}` : 'Connecting…'} <ActionButton plain icon={<Refresh fontSize="small" />} label="Refresh now" onClick={() => void refresh()} /></footer>
    </main>
    {launching && <CodingLaunch projects={projects} projectId={projectId} taskId={taskId} onClose={() => setLaunching(false)} onCreated={(id) => { setLaunching(false); onOpenSession(id); }} />}
    {creatingTask && <CreateTask projectId={projectId} onClose={() => setCreatingTask(false)} onCreated={async (id) => { setTaskId(id); setCreatingTask(false); await refresh(); }} />}
    {editing && <StatusEditor key={editing.item.id} {...editing} onClose={() => setEditing(undefined)} onSaved={async () => { setEditing(undefined); await refresh(); }} />}
  </section>;
}

function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className={styles.modal} onCancel={onClose} aria-label={title}>
    <div className={styles.sectionHeading}><h2>{title}</h2><button type="button" onClick={onClose} aria-label="Close">×</button></div>{children}
  </dialog>;
}

function StatusEditor({ item, kind, onClose, onSaved }: { item: Project | Task; kind: 'projects' | 'tasks'; onClose: () => void; onSaved: () => Promise<void> }) {
  const [status, setStatus] = useState<WorkStatus>(item.status ?? 'planned');
  const [note, setNote] = useState(item.statusNote ?? '');
  const [next, setNext] = useState(item.nextStep ?? '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  return <Modal title={`Update ${item.name}`} onClose={onClose}><form className={styles.form} onSubmit={async (e) => {
    e.preventDefault(); setSaving(true); setError('');
    try { await updateWorkStatus(kind, item.id, { status, statusNote: note, nextStep: next }); await onSaved(); }
    catch (err) { setError(message(err)); } finally { setSaving(false); }
  }}>
    <label>Status<select value={status} onChange={(e) => setStatus(e.target.value as WorkStatus)}>{['planned', 'active', 'blocked', 'done'].map((s) => <option key={s} value={s}>{statusLabels[s]}</option>)}</select></label>
    <label>Status note<textarea maxLength={2000} rows={4} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What has been done? What evidence or blockers matter?" /></label>
    <label>Next step<input maxLength={1000} value={next} onChange={(e) => setNext(e.target.value)} /></label>
    {error && <p role="alert" className={styles.error}>{error}</p>}<button className={styles.primary} disabled={saving}>{saving ? 'Saving…' : 'Save status'}</button>
  </form></Modal>;
}

function CreateTask({ projectId, onClose, onCreated }: { projectId: string; onClose: () => void; onCreated: (id: string) => Promise<void> }) {
  const [name, setName] = useState(''); const [description, setDescription] = useState(''); const [error, setError] = useState(''); const [saving, setSaving] = useState(false);
  return <Modal title="New task" onClose={onClose}><form className={styles.form} onSubmit={async (e) => {
    e.preventDefault(); setSaving(true);
    try { const result = await createTask(projectId, name, description); await onCreated(result.id); }
    catch (err) { setError(message(err)); } finally { setSaving(false); }
  }}><label>Name<input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} /></label><label>Description<textarea maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
    {error && <p role="alert">{error}</p>}<button className={styles.primary} disabled={saving}>Create task</button></form></Modal>;
}

function CodingLaunch({ projects, projectId: initialProject, taskId: initialTask, onClose, onCreated }: { projects: WorkspaceOverviewData['projects']; projectId: string; taskId: string; onClose: () => void; onCreated: (id: string) => void }) {
  const [executor, setExecutor] = useState<TaskExecutor>('syndatis');
  const [settings, setSettings] = useState<ExecutionSettings>({});
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [connectionId, setConnectionId] = useState('');
  useEffect(() => { let alive = true; getConnections().then((rows) => { if (alive) setConnections(usableTextConnections(rows)); }).catch((err) => { if (alive) setError(message(err)); }); return () => { alive = false; }; }, []);
  const [projectId, setProjectId] = useState(initialProject || GENERAL_PROJECT_ID);
  const [taskId, setTaskId] = useState(initialTask || defaultTaskId(initialProject || GENERAL_PROJECT_ID));
  const [directory, setDirectory] = useState(''); const [prompt, setPrompt] = useState('');
  const [access, setAccess] = useState<'read-only' | 'workspace-write'>('read-only');
  const [error, setError] = useState(''); const [starting, setStarting] = useState(false);
  const [createdId, setCreatedId] = useState<string>();
  const tasks = projects.find((p) => p.id === projectId)?.tasks.filter((t) => !t.archived) ?? [];
  return <Modal title="Launch task" onClose={onClose}><form className={styles.form} onSubmit={async (e) => {
    e.preventDefault(); setStarting(true); setError('');
    try {
      const common = { projectId, taskId, projectDirectory: directory, ...settings, title: prompt.trim().slice(0, 100) };
      const id = createdId ?? await createAgentSession(executor === 'syndatis'
        ? { ...common, type: 'chat', connectionId: connectionId || undefined, nativePlugins: ['knowledge-base', 'file-system', 'shell-exec'] }
        : { ...common, type: 'coding', provider: executor, access });
      setCreatedId(id);
      await sendSessionMessage(id, prompt); onCreated(id);
    } catch (err) { setError(message(err)); } finally { setStarting(false); }
  }}>
    <p className={styles.caption}>Runs on the Syndatis server using its installed provider and login. Files are read or edited in the directory you choose.</p>
    <fieldset disabled={starting || !!createdId}>
    <ExecutionSelector executor={executor} onExecutorChange={setExecutor} settings={settings} onChange={setSettings} connections={connections} connectionId={connectionId} onConnectionChange={setConnectionId} />
    {executor !== 'syndatis' && <label>Access<select value={access} onChange={(e) => setAccess(e.target.value as typeof access)}><option value="read-only">Read only</option><option value="workspace-write">Allow workspace changes</option></select></label>}
    <div className={styles.fields}><label>Project<select value={projectId} onChange={(e) => { setProjectId(e.target.value); setTaskId(defaultTaskId(e.target.value)); }}>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
    <label>Task<select value={taskId} onChange={(e) => setTaskId(e.target.value)}>{tasks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label></div>
    <label htmlFor="coding-directory">Working directory on server</label><DirectoryPicker id="coding-directory" value={directory} onChange={setDirectory} />
    </fieldset>
    <label>Assignment<textarea required rows={5} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Describe the task, success criteria, and constraints…" /></label>
    <p className={styles.caption}>{executor === 'syndatis' ? 'Syndatis uses its native knowledge, file, and shell tools in the selected working directory.' : CODING_CAPTIONS[executor]}</p>
    <p className={styles.caption}>Shared knowledge is connected automatically. The agent can consult global knowledge and this project’s and task’s findings, and record what it learns.</p>
    {error && <p role="alert" className={styles.error}>{error}{createdId && <button type="button" onClick={() => onCreated(createdId)}>Open created session</button>}</p>}
    <button className={styles.primary} disabled={starting || !directory.trim() || !prompt.trim()}>{starting ? 'Starting…' : createdId ? 'Retry assignment' : 'Launch task'}</button>
  </form></Modal>;
}

/**
 * A response's opening lines as plain text: the list shows two lines of it, and
 * markdown marks (`**`, backticks, `#`, link targets) read as noise there.
 */
function plainSummary(text: string | undefined): string {
  if (!text) return '';
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/(\*\*|`)/g, '');
}

function formatTime(value: string): string {
  const date = serverDate(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
