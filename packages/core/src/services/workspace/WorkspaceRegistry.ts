/**
 * The registry of projects and tasks, kept in `~/.synagent/workspace.json`.
 *
 * Small, user-authored data (tens of rows), read on nearly every session
 * operation and edited by hand often enough that a text file people can open
 * beats a database. Writes go through a temp file and a rename, so a crash
 * mid-write cannot leave a half-written registry — losing the grouping would
 * orphan every session and every scoped knowledge entry.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { FileService } from '../FileService.js';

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
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!slug) throw new Error(`\`${field}\` must contain at least one letter or digit.`);
  return slug;
}

export class WorkspaceRegistry {
  private snapshot: WorkspaceSnapshot | null = null;

  constructor(private readonly filePath: string = path.join(FileService.getSynagentDir(), 'workspace.json')) {}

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

  /** The scopes a session in `scope` may read: global knowledge, its project's, its task's. */
  visibleScopeIds(scope: WorkspaceScope): { projectId: string; taskId: string } {
    return { projectId: scope.projectId, taskId: scope.taskId };
  }

  // ---- projects ------------------------------------------------------------

  createProject(input: ProjectInput): Project {
    const state = this.load();
    const name = requireName(input.name);
    const id = uniqueId(slugify(name), (candidate) => state.projects.some((p) => p.id === candidate));
    const now = new Date().toISOString();
    const project: Project = {
      id,
      name,
      description: optionalText(input.description, MAX_DESCRIPTION),
      defaultDirectory: optionalText(input.defaultDirectory, MAX_PATH),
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
    const state = this.load();
    const project = state.projects.find((p) => p.id === id);
    if (!project) throw new Error(`No project with id '${id}'.`);
    if (changes.archived === true && project.builtin) {
      throw new Error(`The ${project.name} project cannot be archived — it is where unfiled sessions go.`);
    }
    applyStatus(project, changes);
    if (changes.name !== undefined) project.name = requireName(changes.name);
    if (changes.description !== undefined) project.description = optionalText(changes.description, MAX_DESCRIPTION);
    if (changes.defaultDirectory !== undefined) project.defaultDirectory = optionalText(changes.defaultDirectory, MAX_PATH);
    if (changes.archived !== undefined) project.archived = changes.archived;
    project.updatedAt = new Date().toISOString();
    this.save(state);
    return project;
  }

  /**
   * Remove a project and every task under it. The ids come back so the caller
   * can purge the knowledge filed under them — the whole point of deleting.
   */
  deleteProject(id: string): DeletionResult {
    const state = this.load();
    const project = state.projects.find((p) => p.id === id);
    if (!project) throw new Error(`No project with id '${id}'.`);
    if (project.builtin) {
      throw new Error(`The ${project.name} project cannot be deleted — it is where unfiled sessions go.`);
    }
    const taskIds = state.tasks.filter((t) => t.projectId === id).map((t) => t.id);
    state.projects = state.projects.filter((p) => p.id !== id);
    state.tasks = state.tasks.filter((t) => t.projectId !== id);
    this.save(state);
    return { projectIds: [id], taskIds };
  }

  // ---- tasks ---------------------------------------------------------------

  createTask(input: TaskInput): Task {
    const state = this.load();
    if (!state.projects.some((p) => p.id === input.projectId)) {
      throw new Error(`No project with id '${input.projectId}'.`);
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
    const state = this.load();
    const task = state.tasks.find((t) => t.id === id);
    if (!task) throw new Error(`No task with id '${id}'.`);
    if (changes.archived === true && task.builtin) {
      throw new Error(`The ${task.name} task cannot be archived — it is where a project's unfiled sessions go.`);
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
    const state = this.load();
    const task = state.tasks.find((t) => t.id === id);
    if (!task) throw new Error(`No task with id '${id}'.`);
    if (task.builtin) {
      throw new Error(`The ${task.name} task cannot be deleted — it is where a project's unfiled sessions go.`);
    }
    state.tasks = state.tasks.filter((t) => t.id !== id);
    this.save(state);
    return { projectIds: [], taskIds: [id] };
  }

  // ---- state ---------------------------------------------------------------

  /** Create the General project, and a Default task for every project. */
  ensureDefaults(): WorkspaceSnapshot {
    const state = this.load();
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
    if (changed) this.save(state);
    return state;
  }

  /** Drop the cache so the next read picks up an edit made on disk. */
  invalidate(): void {
    this.snapshot = null;
  }

  private load(): WorkspaceSnapshot {
    if (this.snapshot) return clone(this.snapshot);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      parsed = null;
    }
    this.snapshot = normalise(parsed);
    return clone(this.snapshot);
  }

  private save(state: WorkspaceSnapshot): void {
    this.snapshot = clone(state);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }
}

// ---- helpers ---------------------------------------------------------------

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
  if (!name) throw new Error('`name` is required.');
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
    throw new Error('status must be planned, active, blocked, or done.');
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
