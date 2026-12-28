/**
 * The registry of projects and tasks, kept in `~/.synagent/workspace.json`
 * (`SYNDATIS_WORKSPACE_FILE` overrides it, as the tests do).
 *
 * Small, user-authored data (tens of rows), read on nearly every session
 * operation and edited by hand often enough that a text file people can open
 * beats a database. Writes are atomic, so a crash mid-write cannot leave a
 * half-written registry — losing the grouping would orphan every session and
 * every scoped knowledge entry. For the same reason a file that does not
 * parse is never written over: readers keep the last good registry, and
 * every change is refused until the file is fixed. A hand edit is picked up
 * at the next read.
 */
import * as path from 'node:path';

import { conflictError, invalidInput, notFoundError } from '../client-error.js';
import { FileService } from '../FileService.js';
import { slugOf } from '../ids.js';
import { JsonFileStore } from '../json-store.js';

import type {
  DeletionResult,
  Project,
  ProjectChanges,
  ProjectInput,
  Task,
  TaskChanges,
  TaskInput,
  WorkStatusFields,
  WorkspaceScope,
  WorkspaceSnapshot,
} from './types.js';

/** The project everything belongs to until the user says otherwise. */
export const GENERAL_PROJECT_ID = 'general';
export const GENERAL_PROJECT_NAME = 'General';
/** Every project has one: the sessions that are not about any particular task. */
export const DEFAULT_TASK_SLUG = 'default';
export const DEFAULT_TASK_NAME = 'Default';

const MAX_NAME = 80;
const MAX_DESCRIPTION = 500;
/** A filesystem path is kept verbatim (only trimmed); cap defensively. */
const MAX_PATH = 1024;

export function defaultTaskId(projectId: string): string {
  return `${projectId}:${DEFAULT_TASK_SLUG}`;
}

/** A readable, stable id: lowercase, dashes, no separators of its own. */
export function slugify(name: string, field = 'name'): string {
  const slug = slugOf(name, { maxLength: 48 });
  if (!slug) throw invalidInput(`\`${field}\` must contain at least one ASCII letter or digit.`);
  return slug;
}

export class WorkspaceRegistry {
  private readonly file: JsonFileStore<WorkspaceSnapshot>;

  constructor(filePath: string = process.env.SYNDATIS_WORKSPACE_FILE ?? path.join(FileService.getSynagentDir(), 'workspace.json')) {
    this.file = new JsonFileStore(filePath, { normalise, clone, action: 'changing projects or tasks' });
  }

  // ---- reading -------------------------------------------------------------

  /** Projects, newest last, General first; archived ones only when asked for. */
  listProjects(options: { includeArchived?: boolean } = {}): Project[] {
    const { projects } = this.load();
    return projects
      .filter((p) => options.includeArchived || !p.archived)
      .sort((a, b) => Number(b.id === GENERAL_PROJECT_ID) - Number(a.id === GENERAL_PROJECT_ID)
        || a.name.localeCompare(b.name));
  }

  getProject(id: string): Project | undefined {
    return this.load().projects.find((p) => p.id === id);
  }

  /** The project a user or agent named: by id, else by name in any case. Archived ones count. */
  findProject(idOrName: string): Project | undefined {
    const { projects } = this.load();
    const wanted = idOrName.trim();
    return projects.find((p) => p.id === wanted) ?? projects.find((p) => p.name.toLowerCase() === wanted.toLowerCase());
  }

  /** Tasks of one project, Default first; archived ones only when asked for. */
  listTasks(projectId: string, options: { includeArchived?: boolean } = {}): Task[] {
    const { tasks } = this.load();
    return tasks
      .filter((t) => t.projectId === projectId && (options.includeArchived || !t.archived))
      .sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
  }

  getTask(id: string): Task | undefined {
    return this.load().tasks.find((t) => t.id === id);
  }

  /**
   * Validate a session's scope, filling in what the caller left out. An
   * unknown project or task falls back to General / Default rather than
   * throwing: a session whose task the user has since deleted must still open.
   */
  resolveScope(scope: Partial<WorkspaceScope> | undefined): WorkspaceScope {
    this.ensureDefaults();
    const project = (scope?.projectId && this.getProject(scope.projectId)) || this.getProject(GENERAL_PROJECT_ID)!;
    const named = scope?.taskId ? this.getTask(scope.taskId) : undefined;
    const task = named && named.projectId === project.id ? named : this.getTask(defaultTaskId(project.id));
    return { projectId: project.id, taskId: task?.id ?? defaultTaskId(project.id) };
  }

  // ---- projects ------------------------------------------------------------

  createProject(input: ProjectInput): Project {
    const state = this.loadForWrite();
    const name = requireName(input.name);
    const id = uniqueId(slugify(name), (candidate) => state.projects.some((p) => p.id === candidate));
    const now = new Date().toISOString();
    const project: Project = {
      id,
      name,
      description: optionalText(input.description, MAX_DESCRIPTION),
      defaultDirectory: optionalText(input.defaultDirectory, MAX_PATH),
      ...(input.restricted === true ? { restricted: true } : {}),
      archived: false,
      builtin: false,
      createdAt: now,
      updatedAt: now,
    };
    state.projects.push(project);
    state.tasks.push(makeDefaultTask(id, now));
    this.save(state);
    return project;
  }

  updateProject(id: string, changes: ProjectChanges): Project {
    const state = this.loadForWrite();
    const project = state.projects.find((p) => p.id === id);
    if (!project) throw notFoundError(`No project with id '${id}'.`);
    if (changes.archived === true && project.builtin) {
      throw conflictError(`The ${project.name} project cannot be archived — it is where unfiled sessions go.`);
    }
    applyStatus(project, changes);
    if (changes.name !== undefined) project.name = requireName(changes.name);
    if (changes.description !== undefined) project.description = optionalText(changes.description, MAX_DESCRIPTION);
    if (changes.defaultDirectory !== undefined) project.defaultDirectory = optionalText(changes.defaultDirectory, MAX_PATH);
    if (changes.archived !== undefined) project.archived = changes.archived;
    // `false` clears it: an `if (changes.restricted)` here would make the flag
    // impossible to turn off again.
    if (changes.restricted !== undefined) {
      if (changes.restricted) project.restricted = true;
      else delete project.restricted;
    }
    project.updatedAt = new Date().toISOString();
    this.save(state);
    return project;
  }

  /**
   * Remove a project and every task under it. The ids come back so the caller
   * can purge the knowledge filed under them — the whole point of deleting.
   */
  deleteProject(id: string): DeletionResult {
    const state = this.loadForWrite();
    const project = state.projects.find((p) => p.id === id);
    if (!project) throw notFoundError(`No project with id '${id}'.`);
    if (project.builtin) {
      throw conflictError(`The ${project.name} project cannot be deleted — it is where unfiled sessions go.`);
    }
    const taskIds = state.tasks.filter((t) => t.projectId === id).map((t) => t.id);
    state.projects = state.projects.filter((p) => p.id !== id);
    state.tasks = state.tasks.filter((t) => t.projectId !== id);
    this.save(state);
    return { projectIds: [id], taskIds };
  }

  // ---- tasks ---------------------------------------------------------------

  createTask(input: TaskInput): Task {
    const state = this.loadForWrite();
    if (!state.projects.some((p) => p.id === input.projectId)) {
      throw notFoundError(`No project with id '${input.projectId}'.`);
    }
    const name = requireName(input.name);
    const slug = uniqueId(slugify(name), (candidate) =>
      state.tasks.some((t) => t.id === `${input.projectId}:${candidate}`),
    );
    const now = new Date().toISOString();
    const task: Task = {
      id: `${input.projectId}:${slug}`,
      projectId: input.projectId,
      name,
      description: optionalText(input.description, MAX_DESCRIPTION),
      archived: false,
      builtin: false,
      createdAt: now,
      updatedAt: now,
    };
    state.tasks.push(task);
    this.save(state);
    return task;
  }

  updateTask(id: string, changes: TaskChanges): Task {
    const state = this.loadForWrite();
    const task = state.tasks.find((t) => t.id === id);
    if (!task) throw notFoundError(`No task with id '${id}'.`);
    if (changes.archived === true && task.builtin) {
      throw conflictError(`The ${task.name} task cannot be archived — it is where a project's unfiled sessions go.`);
    }
    applyStatus(task, changes);
    if (changes.name !== undefined) task.name = requireName(changes.name);
    if (changes.description !== undefined) task.description = optionalText(changes.description, MAX_DESCRIPTION);
    if (changes.archived !== undefined) task.archived = changes.archived;
    task.updatedAt = new Date().toISOString();
    this.save(state);
    return task;
  }

  deleteTask(id: string): DeletionResult {
    const state = this.loadForWrite();
    const task = state.tasks.find((t) => t.id === id);
    if (!task) throw notFoundError(`No task with id '${id}'.`);
    if (task.builtin) {
      throw conflictError(`The ${task.name} task cannot be deleted — it is where a project's unfiled sessions go.`);
    }
    state.tasks = state.tasks.filter((t) => t.id !== id);
    this.save(state);
    return { projectIds: [], taskIds: [id] };
  }

  // ---- state ---------------------------------------------------------------

  /**
   * Create the General project, and a Default task for every project. They
   * are always there for readers; this writes them to the file, unless the
   * file cannot be read (then nothing is written).
   */
  ensureDefaults(): WorkspaceSnapshot {
    const state = this.file.read();
    const changed = addDefaults(state);
    if (changed) {
      try {
        this.file.write(state);
      } catch {
        // A registry that does not parse is left for the user to fix; readers
        // still get General and the Default tasks from memory.
      }
    }
    return state;
  }

  /** The registry as it is now, General and the Default tasks included. */
  private load(): WorkspaceSnapshot {
    const state = this.file.read();
    addDefaults(state);
    return state;
  }

  /** The registry to change and save; throws when the file cannot be read. */
  private loadForWrite(): WorkspaceSnapshot {
    const state = this.file.readForWrite();
    addDefaults(state);
    return state;
  }

  private save(state: WorkspaceSnapshot): void {
    this.file.write(state);
  }
}

// ---- helpers ---------------------------------------------------------------

/** Add General and any missing Default task; true when something was added. */
function addDefaults(state: WorkspaceSnapshot): boolean {
  let changed = false;
  const now = new Date().toISOString();
  if (!state.projects.some((p) => p.id === GENERAL_PROJECT_ID)) {
    state.projects.unshift({
      id: GENERAL_PROJECT_ID,
      name: GENERAL_PROJECT_NAME,
      description: 'Everything not filed under a project of its own.',
      archived: false,
      builtin: true,
      createdAt: now,
      updatedAt: now,
    });
    changed = true;
  }
  for (const project of state.projects) {
    if (state.tasks.some((t) => t.id === defaultTaskId(project.id))) continue;
    state.tasks.push(makeDefaultTask(project.id, now));
    changed = true;
  }
  return changed;
}

function makeDefaultTask(projectId: string, now: string): Task {
  return {
    id: defaultTaskId(projectId),
    projectId,
    name: DEFAULT_TASK_NAME,
    description: "The project's sessions that are not about one particular task.",
    archived: false,
    builtin: true,
    createdAt: now,
    updatedAt: now,
  };
}

function requireName(value: string | undefined): string {
  const name = (value ?? '').trim().replace(/\s+/g, ' ');
  if (!name) throw invalidInput('`name` is required.');
  return name.slice(0, MAX_NAME);
}

function optionalText(value: string | undefined, cap: number): string | undefined {
  const text = (value ?? '').trim();
  return text ? text.slice(0, cap) : undefined;
}

/** `foo`, then `foo-2`, `foo-3`… until nothing holds the id. */
function uniqueId(base: string, taken: (candidate: string) => boolean): string {
  if (!taken(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base}-${n}`;
    if (!taken(candidate)) return candidate;
  }
  throw new Error(`Could not find a free id for '${base}'.`);
}

function clone(state: WorkspaceSnapshot): WorkspaceSnapshot {
  return { projects: state.projects.map((p) => ({ ...p })), tasks: state.tasks.map((t) => ({ ...t })) };
}

/**
 * Accept whatever is on disk and return something usable. A hand-edited file
 * with a missing flag or a stray row must not break every session: unknown
 * shapes are dropped, and a task whose project is gone is dropped with it.
 */
function normalise(parsed: unknown): WorkspaceSnapshot {
  const raw = (parsed ?? {}) as { projects?: unknown; tasks?: unknown };
  const projects: Project[] = Array.isArray(raw.projects)
    ? raw.projects.flatMap((p) => {
        const r = p as Partial<Project>;
        if (typeof r.id !== 'string' || !r.id) return [];
        const now = new Date().toISOString();
        return [{
          id: r.id,
          name: typeof r.name === 'string' && r.name.trim() ? r.name : r.id,
          description: typeof r.description === 'string' ? r.description : undefined,
          defaultDirectory:
            typeof r.defaultDirectory === 'string' && r.defaultDirectory.trim()
              ? r.defaultDirectory.trim()
              : undefined,
          ...normaliseStatus(r),
          ...(r.restricted === true ? { restricted: true } : {}),
          archived: r.archived === true,
          builtin: r.builtin === true || r.id === GENERAL_PROJECT_ID,
          createdAt: typeof r.createdAt === 'string' ? r.createdAt : now,
          updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : now,
        }];
      })
    : [];
  const ids = new Set(projects.map((p) => p.id));
  const tasks: Task[] = Array.isArray(raw.tasks)
    ? raw.tasks.flatMap((t) => {
        const r = t as Partial<Task>;
        if (typeof r.id !== 'string' || !r.id) return [];
        if (typeof r.projectId !== 'string' || !ids.has(r.projectId)) return [];
        const now = new Date().toISOString();
        return [{
          id: r.id,
          projectId: r.projectId,
          name: typeof r.name === 'string' && r.name.trim() ? r.name : r.id,
          description: typeof r.description === 'string' ? r.description : undefined,
          ...normaliseStatus(r),
          archived: r.archived === true,
          builtin: r.builtin === true || r.id === defaultTaskId(r.projectId),
          createdAt: typeof r.createdAt === 'string' ? r.createdAt : now,
          updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : now,
        }];
      })
    : [];
  return { projects, tasks };
}

// ---- process-wide instance -------------------------------------------------

let instance: WorkspaceRegistry | null = null;

export function getWorkspaceRegistry(): WorkspaceRegistry {
  if (!instance) {
    instance = new WorkspaceRegistry();
    instance.ensureDefaults();
  }
  return instance;
}

/** Point the process at another registry (tests, a second workspace). */
export function setWorkspaceRegistry(registry: WorkspaceRegistry | null): void {
  instance = registry;
}

function applyStatus(target: Project | Task, changes: ProjectChanges): void {
  if (changes.status !== undefined && !['planned', 'active', 'blocked', 'done'].includes(changes.status)) {
    throw invalidInput('status must be planned, active, blocked, or done.');
  }
  if (changes.status !== undefined) target.status = changes.status;
  if (changes.statusNote !== undefined) target.statusNote = optionalText(changes.statusNote, 2000);
  if (changes.nextStep !== undefined) target.nextStep = optionalText(changes.nextStep, 1000);
}

function normaliseStatus(raw: WorkStatusFields): WorkStatusFields {
  return {
    status: raw.status && ['planned', 'active', 'blocked', 'done'].includes(raw.status) ? raw.status : undefined,
    statusNote: typeof raw.statusNote === 'string' ? optionalText(raw.statusNote, 2000) : undefined,
    nextStep: typeof raw.nextStep === 'string' ? optionalText(raw.nextStep, 1000) : undefined,
  };
}
