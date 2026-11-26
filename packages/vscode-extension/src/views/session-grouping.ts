/**
 * The Sessions view's project → task → session grouping, as plain data.
 *
 * Deliberately free of any `vscode` import. The rules below decide whether a
 * user's conversation is visible at all, and every one of them exists because
 * some session would otherwise have nowhere to go: the projects fetch can
 * fail on its own, rows predating this feature carry no scope, and a task can
 * be deleted out from under sessions that name it. A tree that silently drops
 * a session reads as lost history, so the fallbacks here are load-bearing and
 * need to be testable without an extension host.
 */
import { GENERAL_PROJECT_ID, defaultTaskId } from '@syndatis-agent/session-view';

import type { Project, ProjectWithTasks, Task } from '../api/types';

export { GENERAL_PROJECT_ID, defaultTaskId };

/** The server's built-in names; the ids come from session-view (core's WorkspaceRegistry). */
const GENERAL_PROJECT_NAME = 'General';
const DEFAULT_TASK_NAME = 'Default';

/** What the grouping needs of a session; the caller keeps the rest. */
export interface ScopedSession {
  id: string;
  projectId?: string;
  taskId?: string;
  /** Sorted newest-first on this; an unparseable value sorts last. */
  updatedAt?: string;
}

export interface TaskNode<S> {
  task: Task;
  sessions: S[];
}

export interface ProjectNode<S> {
  project: Project;
  tasks: Array<TaskNode<S>>;
  /** Sessions beneath the whole project, shown on the row. */
  sessionCount: number;
}

/**
 * Build the tree.
 *
 * `projects` is what `GET /api/projects?includeArchived=1` returned — archived
 * ones INCLUDED. Filtering happens here rather than at the fetch so that a
 * session belonging to an archived project is hidden along with it instead of
 * appearing to have moved to General, which is what happens when the grouping
 * cannot tell "archived" from "gone".
 *
 * The caller learns how many sessions were hidden by comparing its input
 * length against the returned counts.
 */
export function groupSessions<S extends ScopedSession>(
  projects: ProjectWithTasks[],
  sessions: S[],
  options: { includeArchived?: boolean } = {},
): Array<ProjectNode<S>> {
  const includeArchived = options.includeArchived === true;
  const shown = new Map<string, ProjectNode<S>>();
  const tasksById = new Map<string, TaskNode<S>>();
  const knownProjects = new Set<string>();
  const knownTasks = new Set<string>();

  for (const project of projects) {
    knownProjects.add(project.id);
    for (const task of project.tasks ?? []) knownTasks.add(task.id);
    if (project.archived && !includeArchived) continue;
    shown.set(project.id, node(project, project.tasks ?? [], includeArchived, tasksById));
  }

  // General is the home of everything unfiled, so it has to exist even when
  // the projects fetch failed outright — otherwise a server hiccup empties
  // the view of sessions that were fetched successfully.
  if (!shown.has(GENERAL_PROJECT_ID)) {
    const general = syntheticProject(GENERAL_PROJECT_ID, GENERAL_PROJECT_NAME);
    shown.set(GENERAL_PROJECT_ID, node(general, [], includeArchived, tasksById));
    knownProjects.add(GENERAL_PROJECT_ID);
  }

  for (const session of sessions) {
    const home = resolve(session, shown, tasksById, knownProjects, knownTasks);
    if (home) home.sessions.push(session);
  }

  for (const project of shown.values()) {
    for (const task of project.tasks) task.sessions.sort(newestFirst);
    project.sessionCount = project.tasks.reduce((n, t) => n + t.sessions.length, 0);
    project.tasks.sort(byTaskOrder);
  }

  return [...shown.values()].sort(byProjectOrder);
}

/**
 * Where a session goes, or undefined when it is hidden with its group.
 *
 * An id that names nothing falls back rather than being dropped: a session
 * whose task the user deleted still belongs to its project, and one whose
 * project is gone still belongs to the user.
 */
function resolve<S extends ScopedSession>(
  session: S,
  shown: Map<string, ProjectNode<S>>,
  tasksById: Map<string, TaskNode<S>>,
  knownProjects: Set<string>,
  knownTasks: Set<string>,
): TaskNode<S> | undefined {
  const named = session.projectId;
  // Known but not shown means archived-and-hidden: the session goes with it.
  if (named && !shown.has(named) && knownProjects.has(named)) return undefined;
  const project = (named ? shown.get(named) : undefined) ?? shown.get(GENERAL_PROJECT_ID)!;

  const taskId = session.taskId;
  if (taskId) {
    const task = tasksById.get(taskId);
    if (task && task.task.projectId === project.project.id) return task;
    // Same reasoning as above, one level down.
    if (knownTasks.has(taskId) && !task) return undefined;
  }
  return ensureDefaultTask(project, tasksById);
}

/**
 * The project's Default task, synthesized if the fetch did not carry it. The
 * server makes one for every project and refuses to remove it, so a missing
 * one means we are working from a partial answer, not that the task is gone.
 */
function ensureDefaultTask<S>(
  project: ProjectNode<S>,
  tasksById: Map<string, TaskNode<S>>,
): TaskNode<S> {
  const id = defaultTaskId(project.project.id);
  const existing = tasksById.get(id);
  if (existing) return existing;
  const created: TaskNode<S> = {
    task: syntheticTask(id, project.project.id, DEFAULT_TASK_NAME),
    sessions: [],
  };
  tasksById.set(id, created);
  project.tasks.push(created);
  return created;
}

function node<S>(
  project: Project,
  tasks: Task[],
  includeArchived: boolean,
  tasksById: Map<string, TaskNode<S>>,
): ProjectNode<S> {
  const visible = tasks.filter((t) => includeArchived || !t.archived);
  const created: ProjectNode<S> = {
    project,
    tasks: visible.map((task) => ({ task, sessions: [] })),
    sessionCount: 0,
  };
  for (const task of created.tasks) tasksById.set(task.task.id, task);
  return created;
}

/** General first — it is where everything unfiled lives — then by name. */
function byProjectOrder<S>(a: ProjectNode<S>, b: ProjectNode<S>): number {
  return (
    Number(b.project.id === GENERAL_PROJECT_ID) - Number(a.project.id === GENERAL_PROJECT_ID) ||
    a.project.name.localeCompare(b.project.name)
  );
}

/** Default first, then by name. */
function byTaskOrder<S>(a: TaskNode<S>, b: TaskNode<S>): number {
  return Number(b.task.builtin) - Number(a.task.builtin) || a.task.name.localeCompare(b.task.name);
}

/**
 * Newest first, so the chat you were just in is at the top. Ties break on id
 * so the order does not shuffle between refreshes, which would make the rows
 * jump under the user's cursor.
 */
function newestFirst(a: ScopedSession, b: ScopedSession): number {
  const at = Date.parse(a.updatedAt ?? '');
  const bt = Date.parse(b.updatedAt ?? '');
  if (Number.isNaN(at) && Number.isNaN(bt)) return a.id.localeCompare(b.id);
  if (Number.isNaN(at)) return 1;
  if (Number.isNaN(bt)) return -1;
  return bt - at || a.id.localeCompare(b.id);
}

function syntheticProject(id: string, name: string): Project {
  return { id, name, archived: false, builtin: true, createdAt: '', updatedAt: '' };
}

function syntheticTask(id: string, projectId: string, name: string): Task {
  return { id, projectId, name, archived: false, builtin: true, createdAt: '', updatedAt: '' };
}
