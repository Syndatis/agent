/**
 * Project and task commands: create, rename, archive, delete, and moving a
 * session between tasks.
 *
 * Deleting is the operation with teeth, and the two things hanging off a
 * project or task meet opposite fates: knowledge filed under it is destroyed,
 * while its sessions are re-filed by the server. The confirmations below say
 * so in those words, because "delete project" otherwise reads as "delete my
 * conversations" and the user has no way to find out which it was until
 * afterwards.
 */
import * as vscode from 'vscode';

import type { SyndatisClient } from '../api/client';
import { ApiError, type ProjectWithTasks, type Task, type WorkspaceScope } from '../api/types';
import { logInfo, showError } from '../log';
import type { ServerLink } from '../server-link';
import { GENERAL_PROJECT_ID, defaultTaskId } from '../views/session-grouping';
import { ProjectItem, SessionItem, TaskItem } from '../views/sessions-tree';

import { projectForFolders } from './folder-project';
import { pickDirectory } from './server-files';

/** Where the last scope a session was started in is remembered. */
const LAST_SCOPE_KEY = 'syndatis.lastWorkspaceScope';

/**
 * The project/task a new chat defaults to.
 *
 * Remembering it is what keeps the scope out of the way: a user working
 * through one task starts several chats in a row, and a picker that resets to
 * General each time would file half of them in the wrong place.
 */
export class ScopeMemory {
  constructor(private readonly store: vscode.Memento) {}

  get(): WorkspaceScope {
    const saved = this.store.get<WorkspaceScope>(LAST_SCOPE_KEY);
    return saved?.projectId && saved.taskId
      ? saved
      : { projectId: GENERAL_PROJECT_ID, taskId: defaultTaskId(GENERAL_PROJECT_ID) };
  }

  async remember(scope: WorkspaceScope): Promise<void> {
    await this.store.update(LAST_SCOPE_KEY, scope);
  }
}

export interface WorkspaceCommandDeps {
  link: ServerLink;
  refresh: () => void;
  memory: ScopeMemory;
}

// ---- creating --------------------------------------------------------------

export async function createProject({ link, refresh }: WorkspaceCommandDeps): Promise<void> {
  const client = await link.requireClient();
  if (!client) return;
  const name = await askName('New project', 'A name for this body of work');
  if (!name) return;
  const description = await askDescription('What this project is');
  if (description === undefined) return;
  // Where a chat filed under it opens. Optional, and changeable later.
  const directory = await pickDirectory(client, {
    title: `Default directory of ${name} (optional)`,
    emptyChoice: 'No default directory',
  });
  if (directory === undefined) return;
  await run('create the project', refresh, async () => {
    const project = await client.createProject(name, description || undefined, directory || undefined);
    logInfo(`Created project '${project.id}'.`);
  });
}

/**
 * Set or clear the directory a chat filed under the project opens in. A
 * project is not a directory, and this does not make it one: it is only the
 * default a new chat starts from.
 */
export async function setProjectDirectory({ link, refresh }: WorkspaceCommandDeps, item: ProjectItem | undefined): Promise<void> {
  const client = await link.requireClient();
  if (!client || !item) return;
  const { project } = item.node;
  const current = project.defaultDirectory?.trim() || undefined;
  const directory = await pickDirectory(client, {
    title: `Default directory of ${project.name}`,
    current,
    emptyChoice: current ? 'No default directory' : undefined,
  });
  if (directory === undefined || directory === (current ?? '')) return;
  await run('set the default directory', refresh, async () => {
    const saved = await client.setProjectDirectory(project.id, directory);
    vscode.window.setStatusBarMessage(
      saved.defaultDirectory ? `New chats in ${project.name} open in ${saved.defaultDirectory}.` : `${project.name} has no default directory now.`,
      5_000,
    );
  });
}

/**
 * New task, from a project row, a task row (a sibling), or from the command
 * palette, where no row is given and the user is asked which project.
 */
export async function createTask(
  { link, refresh }: WorkspaceCommandDeps,
  item: ProjectItem | TaskItem | undefined,
): Promise<void> {
  const client = await link.requireClient();
  if (!client) return;
  const target = await resolveProjectFor(client, item);
  if (!target) return;
  const name = await askName(
    `New task in ${target.name}`,
    'A subject that spans more than one session — a PR, a feature, a question',
  );
  if (!name) return;
  const description = await askDescription('What this task covers');
  if (description === undefined) return;
  await run('create the task', refresh, async () => {
    const task = await client.createTask(target.id, name, description || undefined);
    logInfo(`Created task '${task.id}'.`);
  });
}

/** Which project a new task belongs to: the row's, or one the user picks. */
async function resolveProjectFor(
  client: SyndatisClient,
  item: ProjectItem | TaskItem | undefined,
): Promise<{ id: string; name: string } | undefined> {
  if (item instanceof ProjectItem) {
    return { id: item.projectId, name: item.node.project.name };
  }
  if (item instanceof TaskItem) {
    return { id: item.node.task.projectId, name: item.projectName };
  }
  const projects = await loadProjects(client);
  if (projects.length === 0) {
    vscode.window.showWarningMessage('Could not read the project list, so there is nothing to add a task to.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    projects.map((project) => ({
      label: project.name,
      description: project.archived ? 'archived' : undefined,
      id: project.id,
    })),
    { title: 'New task', placeHolder: 'Which project does this task belong to?' },
  );
  return picked ? { id: picked.id, name: picked.label } : undefined;
}

// ---- renaming and archiving ------------------------------------------------

export async function rename(
  { link, refresh }: WorkspaceCommandDeps,
  item: ProjectItem | TaskItem | undefined,
): Promise<void> {
  const client = await link.requireClient();
  if (!client || !item) return;
  const scope = scopeOf(item);
  const name = await vscode.window.showInputBox({
    title: `Rename ${scope.kind}`,
    prompt: `A name for this ${scope.kind}`,
    value: scope.name,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : 'A name is required.'),
  });
  if (name === undefined || name.trim() === scope.name) return;
  await run(`rename the ${scope.kind}`, refresh, () =>
    scope.kind === 'project'
      ? client.updateProject(scope.id, { name: name.trim() })
      : client.updateTask(scope.id, { name: name.trim() }),
  );
}

export async function setArchived(
  { link, refresh }: WorkspaceCommandDeps,
  item: ProjectItem | TaskItem | undefined,
  archived: boolean,
): Promise<void> {
  const client = await link.requireClient();
  if (!client || !item) return;
  const scope = scopeOf(item);
  await run(`${archived ? 'archive' : 'unarchive'} the ${scope.kind}`, refresh, () =>
    scope.kind === 'project'
      ? client.updateProject(scope.id, { archived })
      : client.updateTask(scope.id, { archived }),
  );
  if (archived) {
    vscode.window.setStatusBarMessage(
      `Archived “${scope.name}” — turn on Show Archived to see it again.`,
      5_000,
    );
  }
}

// ---- deleting --------------------------------------------------------------

/**
 * Whether a refused deletion can be forced: the knowledge base could not be
 * reached (refused up front, or its purge was the step that failed with
 * nothing removed yet). `force=1` skips the knowledge base and nothing else,
 * so a 503 from the rules file or the TODO store is not offered it.
 */
export function knowledgeBlocksDeletion(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 503) return false;
  const body = (err.body ?? {}) as { error?: unknown; deletion?: { failed?: { step?: unknown } } };
  if (body.deletion?.failed?.step === 'knowledge') return true;
  return typeof body.error === 'string' && body.error.startsWith('The knowledge base is unavailable');
}

/**
 * Delete a project or task after a modal confirmation that spells out what
 * goes and what stays.
 *
 * When the knowledge base cannot be reached its entries would outlive the
 * scope and be inherited by the next project of the same name. The server
 * refuses rather than deleting quietly, and the only way past it is a SECOND
 * confirmation naming that consequence — forcing silently would make the
 * server's caution pointless.
 */
export async function remove(
  { link, refresh }: WorkspaceCommandDeps,
  item: ProjectItem | TaskItem | undefined,
): Promise<void> {
  const client = await link.requireClient();
  if (!client || !item) return;
  const scope = scopeOf(item);
  if (scope.builtin) {
    vscode.window.showWarningMessage(`“${scope.name}” is built in and cannot be deleted.`);
    return;
  }

  const sessions = plural(scope.sessionCount, 'session');
  const detail =
    item instanceof ProjectItem
      ? `Its ${plural(item.node.tasks.length, 'task')} go with it, and every knowledge entry ` +
        `filed under the project or those tasks is destroyed. Its ${sessions} are NOT deleted — ` +
        `the server moves them to General / Default.`
      : `Every knowledge entry filed under this task is destroyed. Its ${sessions} are NOT ` +
        `deleted — the server moves them to the project's Default task.`;

  const confirmed = await vscode.window.showWarningMessage(
    `Delete the ${scope.kind} “${scope.name}”?`,
    { modal: true, detail },
    'Delete',
  );
  if (confirmed !== 'Delete') return;

  const del = (force: boolean) =>
    scope.kind === 'project'
      ? client.deleteProject(scope.id, { force })
      : client.deleteTask(scope.id, { force });

  try {
    report(scope.kind, scope.name, await del(false));
    refresh();
    return;
  } catch (err) {
    if (!(err instanceof ApiError) || !knowledgeBlocksDeletion(err)) {
      showError(`delete the ${scope.kind}`, err);
      return;
    }
    // The server's own message names the engine and why it failed, which is
    // more use here than anything we could compose.
    const forced = await vscode.window.showWarningMessage(
      `Could not delete the knowledge filed under “${scope.name}”.`,
      {
        modal: true,
        detail:
          `${err.message}\n\nDeleting anyway removes the ${scope.kind} and leaves its knowledge ` +
          `entries behind. A later ${scope.kind} with the same name would inherit them.`,
      },
      'Delete Anyway',
    );
    if (forced !== 'Delete Anyway') return;
    await run(`delete the ${scope.kind}`, refresh, async () =>
      report(scope.kind, scope.name, await del(true)),
    );
  }
}

// ---- moving a session ------------------------------------------------------

export async function moveSession(
  { link, refresh, memory }: WorkspaceCommandDeps,
  item: SessionItem | undefined,
): Promise<void> {
  const client = await link.requireClient();
  if (!client || !item?.snapshot) return;
  const scope = await pickScope(client, {
    title: `Move “${String(item.label)}”`,
    current: currentScopeOf(item),
  });
  if (!scope) return;
  await run('move the session', refresh, async () => {
    await client.setChatScope(item.snapshot.id, scope);
    await memory.remember(scope);
  });
}

/**
 * Pick a project, then one of its tasks. Two steps rather than one flat list
 * of every task: the task names only mean anything inside their project, and
 * a single list of "Default" rows would be unreadable.
 *
 * Returns undefined when the user escapes either step.
 */
async function pickScope(
  client: SyndatisClient,
  opts: { title: string; current?: Partial<WorkspaceScope> } = { title: 'Project' },
): Promise<WorkspaceScope | undefined> {
  return pickScopeFrom(await loadProjects(client), opts);
}

/**
 * The scope step of the New Chat flow: one pick in the common case.
 *
 * Offering the remembered scope as a row rather than opening the project list
 * straight away is what keeps this from taxing every new chat with two extra
 * confirmations — a user working through one task starts several chats in a
 * row and wants all of them filed the same way.
 */
export async function pickChatScope(
  client: SyndatisClient,
  memory: ScopeMemory,
): Promise<WorkspaceScope | undefined> {
  const projects = await loadProjects(client);
  const last = resolveScope(projects, memory.get());
  // The project whose directory this editor has open comes first: a chat
  // started here is almost always about it. The last-used task is kept when
  // it is in that project.
  const here = projectForFolders(projects, openFolders());
  const suggested = here
    ? resolveScope(projects, last.scope.projectId === here.id ? last.scope : { projectId: here.id, taskId: defaultTaskId(here.id) })
    : last;

  const rows = [
    { label: `$(check) ${suggested.label}`, description: here ? 'this folder' : undefined, pick: 'suggested' as const },
    ...(here && last.scope.projectId !== here.id ? [{ label: `$(history) ${last.label}`, description: 'last used', pick: 'last' as const }] : []),
    { label: '$(folder-library) Choose project…', description: undefined, pick: 'choose' as const },
  ];
  const gate = await vscode.window.showQuickPick(rows, { title: 'Project', placeHolder: 'Which body of work is this chat part of?' });
  if (!gate) return undefined;
  if (gate.pick === 'suggested') return suggested.scope;
  if (gate.pick === 'last') return last.scope;
  return pickScopeFrom(projects, { title: 'New chat', current: suggested.scope });
}

/**
 * The scope a session started without a picker (a workflow run) is filed
 * under: the project whose directory this editor has open, when exactly one
 * is; otherwise none, and the server files it under General.
 */
export async function folderScope(client: SyndatisClient): Promise<WorkspaceScope | undefined> {
  const here = projectForFolders(await loadProjects(client), openFolders());
  return here ? { projectId: here.id, taskId: defaultTaskId(here.id) } : undefined;
}

/** The local folders this editor has open. */
function openFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
}

/**
 * The directory a chat filed under `projectId` opens in: the project's own
 * default, when it has one. Undefined otherwise, so the caller falls back to
 * the configured directory or the workspace folder — which is this editor's
 * checkout, and wrong for any project that lives elsewhere.
 */
export async function projectDefaultDirectory(client: SyndatisClient, projectId: string): Promise<string | undefined> {
  const project = (await loadProjects(client)).find((p) => p.id === projectId);
  return project?.defaultDirectory?.trim() || undefined;
}

/** Projects with their tasks, or nothing if the list cannot be read. */
async function loadProjects(client: SyndatisClient): Promise<ProjectWithTasks[]> {
  return client.listProjects().catch((): ProjectWithTasks[] => []);
}

/**
 * A remembered scope, checked against the projects that still exist. A user
 * can delete the project they last worked in, and a stale id would otherwise
 * be sent as the default on every later chat — the server resolves it to
 * General anyway, but the picker would keep offering a name that is gone.
 */
function resolveScope(
  projects: ProjectWithTasks[],
  scope: WorkspaceScope,
): { scope: WorkspaceScope; label: string } {
  const fallback = {
    scope: { projectId: GENERAL_PROJECT_ID, taskId: defaultTaskId(GENERAL_PROJECT_ID) },
    label: 'General / Default',
  };
  // An empty list means the fetch failed rather than that nothing exists (the
  // server always has General), so keep the remembered ids and say so plainly.
  if (projects.length === 0) return { scope, label: `${scope.projectId} / ${scope.taskId}` };

  const project = projects.find((p) => p.id === scope.projectId);
  if (!project) return fallback;
  const task = (project.tasks ?? []).find((t) => t.id === scope.taskId);
  return {
    scope: { projectId: project.id, taskId: task?.id ?? defaultTaskId(project.id) },
    label: `${project.name} / ${task?.name ?? 'Default'}`,
  };
}

async function pickScopeFrom(
  projects: ProjectWithTasks[],
  opts: { title: string; current?: Partial<WorkspaceScope> },
): Promise<WorkspaceScope | undefined> {
  if (projects.length === 0) {
    // The server always has General, so an empty list means the fetch failed;
    // filing under General is what the server would do with no ids at all.
    return { projectId: GENERAL_PROJECT_ID, taskId: defaultTaskId(GENERAL_PROJECT_ID) };
  }

  const project = await vscode.window.showQuickPick(
    projects.map((p) => ({
      label: `$(folder-library) ${p.name}`,
      description: p.id === opts.current?.projectId ? 'current' : undefined,
      detail: p.description,
      project: p,
    })),
    { title: opts.title, placeHolder: 'Which project does this belong to?', matchOnDetail: true },
  );
  if (!project) return undefined;

  const tasks = project.project.tasks ?? [];
  if (tasks.length <= 1) {
    return {
      projectId: project.project.id,
      taskId: tasks[0]?.id ?? defaultTaskId(project.project.id),
    };
  }

  const task = await vscode.window.showQuickPick(
    tasks.map((t: Task) => ({
      label: `$(checklist) ${t.name}`,
      description: t.id === opts.current?.taskId ? 'current' : undefined,
      detail: t.description,
      task: t,
    })),
    { title: opts.title, placeHolder: `Which task in ${project.project.name}?`, matchOnDetail: true },
  );
  if (!task) return undefined;
  return { projectId: project.project.id, taskId: task.task.id };
}

// ---- helpers ---------------------------------------------------------------

interface ScopeFacts {
  kind: 'project' | 'task';
  id: string;
  name: string;
  builtin: boolean;
  archived: boolean;
  sessionCount: number;
}

function scopeOf(item: ProjectItem | TaskItem): ScopeFacts {
  if (item instanceof ProjectItem) {
    const { project } = item.node;
    return {
      kind: 'project',
      id: project.id,
      name: project.name,
      builtin: project.builtin,
      archived: project.archived,
      sessionCount: item.node.sessionCount,
    };
  }
  const { task } = item.node;
  return {
    kind: 'task',
    id: task.id,
    name: task.name,
    builtin: task.builtin,
    archived: task.archived,
    sessionCount: item.node.sessions.length,
  };
}

function currentScopeOf(item: SessionItem): Partial<WorkspaceScope> {
  const meta = item.snapshot.metadata as { projectId?: unknown; taskId?: unknown } | undefined;
  return {
    ...(typeof meta?.projectId === 'string' ? { projectId: meta.projectId } : {}),
    ...(typeof meta?.taskId === 'string' ? { taskId: meta.taskId } : {}),
  };
}

function report(kind: string, name: string, result: Awaited<ReturnType<SyndatisClient['deleteProject']>>): void {
  logInfo(
    `Deleted ${kind} '${name}': ${result.knowledgeDeleted} knowledge entr(ies) removed, ` +
      `${result.sessionsReassigned} session(s) moved to ` +
      `${result.movedTo.projectId}/${result.movedTo.taskId}.`,
  );
  vscode.window.setStatusBarMessage(
    `Deleted ${kind} “${name}” — ${result.sessionsReassigned} session(s) moved, ` +
      `${result.knowledgeDeleted} knowledge entr(ies) removed.`,
    5_000,
  );
}

async function askName(title: string, prompt: string): Promise<string | undefined> {
  const name = await vscode.window.showInputBox({
    title,
    prompt,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : 'A name is required.'),
  });
  return name?.trim() || undefined;
}

/** Undefined means the user escaped; the empty string means "no description". */
async function askDescription(prompt: string): Promise<string | undefined> {
  const value = await vscode.window.showInputBox({
    title: 'Description (optional)',
    prompt,
    ignoreFocusOut: true,
  });
  return value === undefined ? undefined : value.trim();
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

async function run(action: string, refresh: () => void, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
    refresh();
  } catch (err) {
    showError(action, err);
  }
}
