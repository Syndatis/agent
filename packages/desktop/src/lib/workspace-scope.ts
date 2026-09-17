/**
 * Picking and displaying the project/task a session is filed under.
 *
 * Deliberately free of React and of api.ts: every rule below decides what the
 * user sees when the registry and the session disagree, and each exists
 * because some session would otherwise be mislabelled or the launcher would
 * point at a scope that no longer exists. Those cases are hard to reach
 * through the UI and trivial to cover as data.
 *
 * A DIRECTORY IS NOT A PROJECT. Nothing here reads `projectDirectory`; the
 * two are independent and the launcher keeps them so.
 */
import type { ProjectWithTasks, Task, WorkspaceScope } from './api';

/** Mirrors the server's built-in ids; see core's WorkspaceRegistry. */
export const GENERAL_PROJECT_ID = 'general';
const GENERAL_PROJECT_NAME = 'General';
const DEFAULT_TASK_NAME = 'Default';

export function defaultTaskId(projectId: string): string {
  return `${projectId}:default`;
}

/**
 * Sentinel option values for the inline "create one" entries in the pickers.
 * They are not ids: a project whose slug collided with one of these would be
 * unselectable, so they carry characters a slug cannot contain.
 */
export const NEW_PROJECT_OPTION = '__new-project__';
export const NEW_TASK_OPTION = '__new-task__';

export interface RememberedScope {
  projectId?: string;
  taskId?: string;
}

const PROJECT_KEY = 'syndatis.launcher.projectId';
const TASK_KEY = 'syndatis.launcher.taskId';

/**
 * Node 22 exposes a localStorage GLOBAL whose methods are undefined unless
 * the process was started with --localstorage-file, so the classic `typeof`
 * guard passes and the call then throws. Probe the method itself.
 */
function storage(): Storage | null {
  return typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function'
    ? localStorage
    : null;
}

export function readRememberedScope(): RememberedScope {
  const store = storage();
  if (!store) return {};
  return {
    projectId: store.getItem(PROJECT_KEY) ?? undefined,
    taskId: store.getItem(TASK_KEY) ?? undefined,
  };
}

export function rememberScope(scope: WorkspaceScope): void {
  const store = storage();
  if (!store) return;
  store.setItem(PROJECT_KEY, scope.projectId);
  store.setItem(TASK_KEY, scope.taskId);
}

/** Archived rows are hidden from every picker; the registry keeps them. */
export function visibleProjects(projects: ProjectWithTasks[]): ProjectWithTasks[] {
  return projects.filter((p) => !p.archived).sort(byProjectOrder);
}

export function visibleTasks(project: ProjectWithTasks | undefined): Task[] {
  return (project?.tasks ?? []).filter((t) => !t.archived).sort(byTaskOrder);
}

/**
 * What the launcher should start on, given the listing and what was
 * remembered from the last launch.
 *
 * Nothing here can fail: a remembered project the user has since archived or
 * deleted falls back to General rather than leaving the picker on an id the
 * server would reject, and a remembered task belonging to a DIFFERENT project
 * is dropped rather than silently filing the session across projects.
 */
export function resolveScopeSelection(
  projects: ProjectWithTasks[],
  remembered: RememberedScope = {},
): WorkspaceScope {
  const shown = visibleProjects(projects);
  const project =
    shown.find((p) => p.id === remembered.projectId) ??
    shown.find((p) => p.id === GENERAL_PROJECT_ID) ??
    shown[0];
  const projectId = project?.id ?? GENERAL_PROJECT_ID;

  const task = visibleTasks(project).find(
    (t) => t.id === remembered.taskId && t.projectId === projectId,
  );
  return { projectId, taskId: task?.id ?? defaultTaskId(projectId) };
}

/**
 * The scope to select right after creating a project or a task inline. A new
 * project arrives with its Default task, but the tasks array is trusted only
 * as far as it goes — a partial answer must still leave the launcher on a
 * usable scope rather than an empty one.
 */
export function scopeForProject(project: ProjectWithTasks): WorkspaceScope {
  const builtin = visibleTasks(project).find((t) => t.builtin);
  return { projectId: project.id, taskId: builtin?.id ?? defaultTaskId(project.id) };
}

/**
 * How a session's scope reads in a list. Unknown ids are shown verbatim
 * instead of being hidden: a session whose task the user deleted still has to
 * say where it came from, and silently relabelling it "Default" would claim
 * something untrue.
 */
export function scopeLabel(
  projects: ProjectWithTasks[],
  scope: { projectId?: string; taskId?: string },
): string {
  const projectId = scope.projectId ?? GENERAL_PROJECT_ID;
  const project = projects.find((p) => p.id === projectId);
  // General is built in and cannot be renamed or removed, so its name is
  // known even when the listing never arrived; every other id is shown raw.
  const projectName =
    project?.name ?? (projectId === GENERAL_PROJECT_ID ? GENERAL_PROJECT_NAME : projectId);

  const taskId = scope.taskId ?? defaultTaskId(projectId);
  const task = project?.tasks?.find((t) => t.id === taskId);
  const taskName = task?.name ?? (taskId === defaultTaskId(projectId) ? DEFAULT_TASK_NAME : taskId);

  return `${projectName} / ${taskName}`;
}

/**
 * A name typed into the inline "New project…" / "New task…" prompt, or null
 * when the user cancelled or entered only whitespace. The server rejects a
 * blank name with a 400, so catching it here keeps a stray Enter from
 * surfacing as a request failure.
 */
export function normalizeScopeName(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** General first — it is where everything unfiled lives — then by name. */
function byProjectOrder(a: ProjectWithTasks, b: ProjectWithTasks): number {
  return (
    Number(b.id === GENERAL_PROJECT_ID) - Number(a.id === GENERAL_PROJECT_ID) ||
    a.name.localeCompare(b.name)
  );
}

/** Default first, then by name. */
function byTaskOrder(a: Task, b: Task): number {
  return Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name);
}

/** The General project, synthesized when the listing could not be fetched. */
export function generalFallback(): ProjectWithTasks {
  return {
    id: GENERAL_PROJECT_ID,
    name: GENERAL_PROJECT_NAME,
    archived: false,
    builtin: true,
    createdAt: '',
    updatedAt: '',
    tasks: [
      {
        id: defaultTaskId(GENERAL_PROJECT_ID),
        projectId: GENERAL_PROJECT_ID,
        name: DEFAULT_TASK_NAME,
        archived: false,
        builtin: true,
        createdAt: '',
        updatedAt: '',
      },
    ],
  };
}
