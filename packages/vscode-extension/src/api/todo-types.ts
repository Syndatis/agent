/**
 * The TODO wire contract (`/api/todos`), as the server sends it.
 *
 * Mirrors core's `services/todo/types.ts` and the desktop's `lib/api.ts`.
 * The extension cannot import core, so the shapes it reads are restated here.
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

/** One of the lists a session can look at, as the server names it. The client never builds an address. */
export interface TodoScopeEntry {
  scope: TodoScopeKind;
  list: string;
  name?: string;
  rev: number;
  open: number;
  total: number;
}

/** The task list a working directory kept before the TODO, frozen where it was. */
export interface TodoLegacyTasks {
  path: string;
  entries?: number;
}

/**
 * One list as the server read it. `focus` is a delegate's assignment element;
 * `scopes` and `legacyTasks` come with a session's own list only.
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

/** A list moved on: its address and the revision it reached. */
export interface TodoInvalidation {
  list: string;
  rev: number;
}
