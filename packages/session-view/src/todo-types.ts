/**
 * The TODO wire contract (`/api/todos`), as the server sends it: core's
 * `services/todo/types.ts` for the elements, and the snapshot, scope and
 * invalidation shapes of the routes. api-client re-exports them.
 */

export type TodoStatus =
  | 'new'
  | 'scoped'
  | 'planned'
  | 'in_progress'
  | 'postponed'
  | 'rejected'
  | 'cancelled'
  | 'finished';

export interface TodoActor {
  kind: 'user' | 'agent' | 'system';
  id: string;
  label: string;
  runId?: string;
}

export interface TodoNote {
  id: string;
  seq: number;
  at: string;
  by: TodoActor;
  kind: 'status' | 'note' | 'system';
  text: string;
  from?: TodoStatus;
  to?: TodoStatus;
}

export interface TodoPrerequisite {
  id: string;
  target: string;
  by: TodoActor;
}

export interface TodoElement {
  id: string;
  title: string;
  status: TodoStatus;
  parent: string | null;
  position: number;
  details?: string;
  doneWhen?: string;
  outcome?: string;
  requires: TodoPrerequisite[];
  notes: TodoNote[];
  owner?: TodoActor;
  committed: boolean;
  origin: 'agent' | 'user' | 'system';
  createdBy: TodoActor;
  createdAt: string;
  updatedAt: string;
  statusSince: string;
}

/** What the server derives for an element; only the flags that are set are sent. */
export interface TodoFlags {
  blocked?: boolean;
  /** Ids of the open prerequisites, in the same list. */
  blockers?: string[];
  onHold?: boolean;
  allChildrenClosed?: boolean;
  stale?: boolean;
}

/** Which list of a session: the one it works in, its task's, or its project's. */
export type TodoScopeKind = 'session' | 'task' | 'project';

/**
 * One of the lists a session can look at, as the server names it: the
 * address, the task's or project's name, and the list's revision and counts
 * when the answer was made. The client never builds an address.
 */
export interface TodoScopeEntry {
  scope: TodoScopeKind;
  list: string;
  name?: string;
  rev: number;
  open: number;
  total: number;
}

/**
 * The task list a working directory kept before the TODO (`.synagent/tasks.json`),
 * frozen where it was: its absolute path, and how many entries it holds when
 * the server could count them. Nothing is imported from it.
 */
export interface TodoLegacyTasks {
  path: string;
  entries?: number;
}

/**
 * One TODO list as the server read it: its elements (each with all its
 * notes), what is derived from them, and the revision it was read at.
 * `focus` is the assignment element of a delegate's session, whose list is
 * its caller's. `derived[id].blockers` are element ids of the same list.
 * `scopes` comes with a session's own list only (`getTodoSnapshot`): the
 * lists that session can look at, its own first. So does `legacyTasks`, and
 * only while that file exists in the session's working directory.
 */
export interface TodoSnapshot {
  list: string;
  scope: TodoScopeKind;
  ownerId: string;
  rev: number;
  counts: { total: number; open: number; finished: number; blocked: number };
  elements: TodoElement[];
  derived: Record<string, TodoFlags>;
  focus?: string;
  scopes?: TodoScopeEntry[];
  legacyTasks?: TodoLegacyTasks;
}

/** A list moved on: its address and the revision it reached. Nothing else is sent. */
export interface TodoInvalidation {
  list: string;
  rev: number;
}
