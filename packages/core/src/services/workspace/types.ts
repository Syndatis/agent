/**
 * Projects and tasks: the user's own grouping of their work, and the scopes
 * the knowledge base is filed under.
 *
 * A **project** is a body of work the user names — "My RPG engine", "Syndatis
 * agent". It is NOT a directory: several projects can share a checkout and one
 * project can span several. A **task** is a subject inside a project that
 * spans more than one session: a pull request, a feature, a research question.
 *
 * Both exist so knowledge can be filed where it is actually valid. Knowledge
 * *about* a public project (how llama.cpp's allocator works) is global — true
 * for anyone who reads that code. Knowledge *for* a project (the conventions
 * of the user's own engine, its private decisions) is only valid inside it.
 */

export type WorkStatus = 'planned' | 'active' | 'blocked' | 'done';

export interface WorkStatusFields {
  status?: WorkStatus;
  statusNote?: string;
  nextStep?: string;
}

export type KnowledgeScope = 'global' | 'project' | 'task';

export interface Project extends WorkStatusFields {
  /** Stable slug, used as the knowledge scope id and in session rows. */
  id: string;
  name: string;
  description?: string;
  /**
   * Absolute path a chat/task filed under this project opens in by default —
   * a project is usually tied to one repository. A project is still NOT a
   * directory (`projectDirectory` is per-session and can differ), but a chat
   * started for the project uses this before falling back to the global
   * PROJECT_ROOT. Empty/unset means "no default, use PROJECT_ROOT".
   */
  defaultDirectory?: string;
  /** Hidden from the default view; its knowledge stays readable. */
  archived: boolean;
  /**
   * Sessions filed here may message only sessions of this project
   * (session_send_message). Off by default: a project is open unless the user
   * closes it.
   */
  restricted?: boolean;
  /** The General project and each project's Default task cannot be removed. */
  builtin: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Task extends WorkStatusFields {
  /** `<projectId>:<slug>` — unique across projects, and readable in a log. */
  id: string;
  projectId: string;
  name: string;
  description?: string;
  archived: boolean;
  builtin: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceSnapshot {
  projects: Project[];
  tasks: Task[];
}

/** What a session (and every tool call in it) is filed under. */
export interface WorkspaceScope {
  projectId: string;
  taskId: string;
}

export interface ProjectInput {
  name: string;
  description?: string;
  defaultDirectory?: string;
  restricted?: boolean;
}

export interface ProjectChanges extends WorkStatusFields {
  name?: string;
  description?: string;
  /** Empty string clears the default directory. */
  defaultDirectory?: string;
  archived?: boolean;
  restricted?: boolean;
}

export interface TaskInput extends ProjectInput {
  projectId: string;
}

export type TaskChanges = ProjectChanges;

/**
 * What a deletion removed. The caller uses it to purge the knowledge filed
 * under those scopes — the registry owns the grouping, not the knowledge.
 */
export interface DeletionResult {
  projectIds: string[];
  taskIds: string[];
}
