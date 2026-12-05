import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { writeFileAtomicSync } from '@syndatis-agent/core/lib/atomic-write';
import { getWorkspaceRegistry, type DeletionResult, type WorkspaceScope } from '@syndatis-agent/core/services';
import { createGraphIndex } from '@syndatis-agent/core/services/todo/graph';
import {
  delegateTodoRun, derive, getTodoRun, isClosed, openTodoStore, readOnlyTodoRun, sessionTodoList, setTodoHost, getTodoHost, topLevelTodoRun, trackedTodoRuns,
  type TodoBinding, type TodoDerived, type TodoElement, type TodoHost, type TodoList, type TodoOperation, type TodoRun, type TodoScope, type TodoStore,
} from '@syndatis-agent/core/services/todo/index';

/** One list as a client loads it: the elements, what is derived from them, and the revision it was read at. */
export interface TodoSnapshot {
  list: string;
  scope: TodoList['scope'];
  ownerId: string;
  rev: number;
  counts: { total: number; open: number; finished: number; blocked: number };
  elements: TodoElement[];
  /** Per element id, only the flags that are set. `blockers` are element ids. */
  derived: Record<string, Partial<TodoDerived>>;
}

export interface TodoInvalidation { list: string; rev: number }
type Listener = (change: TodoInvalidation) => void;
interface Subscriber { notify: Listener; end?: () => void }

export type TodoScopeKind = TodoList['scope'];

/**
 * One of the lists a session can look at: the one it works in, its task's
 * and its project's. The server names the address; a client never builds one.
 */
export interface TodoScopeEntry {
  scope: TodoScopeKind;
  list: string;
  /** The task's or the project's name. */
  name?: string;
  /** The list's revision and counts when this was read, so a client can tell whether an invalidation is news. */
  rev: number;
  open: number;
  total: number;
}

/** A list kept on file after its session, task or project was deleted, because `neededBy` were still bound into it. */
export interface DetachedList { list: string; at: string; neededBy: string[] }

/** What deleting a task or project did to its TODO lists. */
export interface TodoScopePurge {
  /** How many lists were removed. */
  deleted: number;
  purged: string[];
  /** Lists kept whole because a surviving run is bound into them; the name now has a new address. */
  kept: DetachedList[];
}

/** Where a session's directory keeps the retired task-list plugin's file, which is pointed at and never imported. */
export interface LegacyTasks { path: string; entries?: number }

/**
 * A project or task whose list is being removed with it. While one is on file
 * no run is given that name's list: the registry still names the project or
 * task until its deletion finishes, and a run minted in between would write
 * the removed list back. `incarnation` is the registry entry's `createdAt`
 * when the removal began (absent when the entry had already gone): a project
 * or task created under the name later has another, and lifts the tombstone.
 */
export interface ScopeTombstone { at: string; incarnation?: string }

/** A list on file whose owner is gone: what the startup sweep reports. Nothing is deleted for it. */
export interface TodoOrphan {
  list: string;
  scope: TodoScopeKind;
  /** What is missing: the session that owned the list, or the task or project it was filed under. */
  missing: 'session' | 'task' | 'project';
  /** Kept on purpose when its owner was deleted, for the runs in `neededBy`; `retireDetached` is its purge. */
  detached: boolean;
  neededBy?: string[];
}

/** What the startup sweep found. `error` when it could not look. */
export interface TodoOrphanReport { at: string; lists: number; orphans: TodoOrphan[]; error?: string }

/**
 * What outlives the store's own rows: detached lists, the address in use for
 * a name that was taken again, and the names whose list is being removed.
 */
interface Lifetimes { version: 1; detached: DetachedList[]; addresses: Record<string, string>; tombstones: Record<string, ScopeTombstone> }

function readLifetimes(path: string): Lifetimes {
  const empty: Lifetimes = { version: 1, detached: [], addresses: {}, tombstones: {} };
  if (!existsSync(path)) return empty;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<Lifetimes>;
    const detached = (Array.isArray(raw.detached) ? raw.detached : []).filter((d): d is DetachedList =>
      !!d && typeof d.list === 'string' && typeof d.at === 'string' && Array.isArray(d.neededBy) && d.neededBy.every((id) => typeof id === 'string'));
    const addresses = Object.fromEntries(Object.entries(raw.addresses ?? {}).filter(([base, address]) => typeof address === 'string' && address.startsWith(`${base}~`)));
    const tombstones = Object.fromEntries(Object.entries(raw.tombstones ?? {})
      .filter((entry): entry is [string, ScopeTombstone] => !!entry[1] && typeof entry[1].at === 'string')
      .map(([base, t]) => [base, { at: t.at, ...(typeof t.incarnation === 'string' ? { incarnation: t.incarnation } : {}) }]));
    return { version: 1, detached, addresses, tombstones };
  } catch (error) {
    // Kept aside, never overwritten: what it listed can still be read by hand.
    try { copyFileSync(path, `${path}.unreadable`); } catch { /* the copy is a courtesy */ }
    console.warn(`[TodoService] ${path} could not be read (${error instanceof Error ? error.message : String(error)}); a copy is at ${path}.unreadable.`);
    return empty;
  }
}

function writeLifetimes(path: string, lifetimes: Lifetimes): void {
  writeFileAtomicSync(path, `${JSON.stringify(lifetimes, null, 2)}\n`, { mode: 0o600 });
}

/** The retired task list's file in `directory`, when it is there. */
export function legacyTasksIn(directory: string | undefined): LegacyTasks | undefined {
  if (!directory) return undefined;
  const path = join(directory, '.synagent', 'tasks.json');
  if (!existsSync(path)) return undefined;
  let entries: number | undefined;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    const tasks = Array.isArray(raw) ? raw : (raw as { tasks?: unknown } | null)?.tasks;
    if (Array.isArray(tasks)) entries = tasks.length;
  } catch { /* unreadable: the pointer stands without a count */ }
  return { path, ...(entries !== undefined ? { entries } : {}) };
}

/** What a session is filed under, as far as the TODO needs it. `undefined` from a source means "no such session". */
export type SessionScopeSource = (sessionId: string) => Promise<Partial<WorkspaceScope> | undefined> | Partial<WorkspaceScope> | undefined;

export const projectTodoList = (projectId: string): string => `project:${projectId}`;

/** A task's list. A task id is `<projectId>:<slug>`, and so is the address after `task:`. */
export function taskTodoList(taskId: string, projectId?: string): string {
  return taskId.includes(':') || !projectId ? `task:${taskId}` : `task:${projectId}:${taskId}`;
}

/** The list names (before any `~N` re-address) of the projects and tasks a deletion takes. */
export function scopeListBases(doomed: DeletionResult): string[] {
  return [...doomed.projectIds.map(projectTodoList), ...doomed.taskIds.map((id) => taskTodoList(id))];
}

/** The name a scope list's address stands for: `project:x~2` is the second list under `project:x`. Ids are slugs, so a name holds no `~`. */
const baseOfAddress = (list: string): string => list.replace(/~\d+$/, '');

/** Which project or task the registry holds under a scope list's name now: its `createdAt`, or nothing when there is none. */
function incarnationOf(base: string): string | undefined {
  try {
    const registry = getWorkspaceRegistry();
    if (base.startsWith('project:')) return registry.getProject(base.slice('project:'.length))?.createdAt;
    if (base.startsWith('task:')) return registry.getTask(base.slice('task:'.length))?.createdAt;
  } catch { /* no registry: nothing is known under the name */ }
  return undefined;
}

/** Take `list` out of everything a run's scope holds for it: what it may write, what it may read, and its operation limit. */
function withdraw(scope: TodoScope, list: string): void {
  scope.writableLists = scope.writableLists.filter((name) => name !== list);
  if (scope.readableLists) scope.readableLists = scope.readableLists.filter((name) => name !== list);
  if (scope.operations && Object.hasOwn(scope.operations, list)) {
    scope.operations = Object.fromEntries(Object.entries(scope.operations).filter(([name]) => name !== list));
  }
}

/**
 * The task's and the project's lists around a session filed under `scope`.
 * The registry decides: a project or task that no longer exists resolves to
 * General / Default, so a session whose project was deleted is never handed
 * the address of a purged list. A project or task that is being deleted is
 * still in the registry until its deletion finishes: its list is left out
 * (`task` or `project` absent), since a run given it now would write the
 * removed list back. `lists` is what is left, the task's first.
 */
export function widerTodoLists(scope: Partial<WorkspaceScope> | undefined): { scope: WorkspaceScope; task?: string; project?: string; lists: string[] } | undefined {
  try {
    const resolved = getWorkspaceRegistry().resolveScope(scope);
    const host = getTodoHost();
    const service = host instanceof TodoService ? host : undefined;
    const granted = (base: string): string | undefined => service && !service.mintable(base) ? undefined : service ? service.addressFor(base) : base;
    const taskBase = taskTodoList(resolved.taskId, resolved.projectId);
    const projectBase = projectTodoList(resolved.projectId);
    if (!isTodoListAddress(taskBase) || !isTodoListAddress(projectBase)) return undefined;
    const task = granted(taskBase);
    const project = granted(projectBase);
    if ((task !== undefined && !isTodoListAddress(task)) || (project !== undefined && !isTodoListAddress(project))) return undefined;
    return { scope: resolved, ...(task ? { task } : {}), ...(project ? { project } : {}), lists: [task, project].filter((list): list is string => !!list) };
  } catch {
    return undefined;
  }
}

/**
 * What a top-level session may do in its task's and its project's list to an
 * element it did not add itself: add (beside or beneath it) and note. Status,
 * outcome, parent, position, prerequisites and fields of such an element stay
 * its author's. On what it added itself, everything.
 *
 * Core enforces it per list (`TodoScope.operations`), for a run with no
 * binding. A writable list that `operations` does not name is writable
 * without limit, so {@link sessionTodoRun} names both lists in both.
 */
export const SHARED_LIST_OPERATIONS: readonly TodoOperation[] = ['add', 'note'];

/**
 * A top-level session's run. It owns and writes `session:<id>` without
 * limit. Its task's and its project's lists it reads, and writes within
 * {@link SHARED_LIST_OPERATIONS}. The run is registered with the service, so
 * a list removed with its task or project is taken out of it at once.
 */
export function sessionTodoRun(sessionId: string, label: string, scope?: Partial<WorkspaceScope>): TodoRun {
  const base = topLevelTodoRun(sessionId, label);
  const wider = widerTodoLists(scope);
  if (!wider?.lists.length) return base;
  const shared = wider.lists;
  const run: TodoRun = {
    ...base,
    scope: {
      ...base.scope,
      writableLists: [base.scope.defaultList, ...shared],
      readableLists: [base.scope.defaultList, ...shared],
      // Built from the same names as the writable lists: one cannot be writable and unnamed here.
      operations: Object.fromEntries(shared.map((list) => [list, SHARED_LIST_OPERATIONS])),
    },
  };
  const host = getTodoHost();
  if (host instanceof TodoService) host.minted(run, shared);
  return run;
}

/**
 * One fixed line for a run's system prompt naming the wider lists it was
 * given, since a model cannot guess an address. Fixed for as long as the
 * session stays filed where it is, so it does not disturb the prompt cache.
 */
export function todoWiderListsLine(run: TodoRun | undefined): string | undefined {
  if (!run) return undefined;
  const wider = (run.scope.readableLists ?? []).filter((list) => list !== run.scope.defaultList && /^(task|project):/.test(list));
  if (!wider.length) return undefined;
  const named = wider.map((list) => `${list} (${list.startsWith('task:') ? "this task's" : "this project's"})`).join(' and ');
  const head = `Wider TODO lists, shared by every session filed there: ${named}.`;
  if (wider.every((list) => run.scope.writableLists.includes(list) && run.scope.operations?.[list]?.includes('add'))) {
    return `${head} Read one with todo_list and its \`list\`. Write to one only by naming \`list\`, and only for work that belongs to the whole task or project. There you may add elements and put a note on any element. The status, outcome, title, details, position, parent and prerequisites of an element another session added are that session's: a change to them is refused. What you added there yourself is yours to change. A parent or a prerequisite must be in the same list as its element: links and moves between lists are not supported.`;
  }
  return run.scope.requireBinding === true
    ? `${head} You can read one with todo_list and its \`list\`. They are read-only for this run: the list you write is your caller's, and you may change any element of it.`
    : `${head} Read one with todo_list and its \`list\`. They are read-only for this run: keep your own work in your own list.`;
}

/**
 * A binding keeps the operations it was stored with: the store has no way to
 * change one, and nothing here widens one. `outcome` became an operation of
 * its own after `note` had covered it, so a binding stored before that has
 * `note` and no `outcome`, and core refuses its run an outcome. That refusal
 * stands. What is added is the reason, in the two places the server sees such
 * a run: {@link explainOutcomeRefusal} (a coding delegate's tool answers) and
 * the notice a resumed workflow run gets (`WorkflowManager.todoRunFor`).
 */
export const bindingLacksOutcome = (binding: Pick<TodoBinding, 'ops'> | undefined): boolean =>
  !!binding && !binding.ops.includes('outcome');

/** Said to a delegate whose binding has no `outcome`, after the refusal core worded. */
export const OUTCOME_NOT_GRANTED = 'Nothing was written. This assignment was made before `outcome` became a permission of its own, and an assignment keeps the '
  + 'permissions it was made with, so `outcome` is refused here and the rest of the batch with it. Send the change again without `outcome`: '
  + 'put the result in `note` and in your report, and your caller records the outcome.';

const OPERATION = '(?:add|update|status|note|outcome|move|prerequisite)';
const REFUSED_OPERATIONS = new RegExp(`^Unauthorized operation on ".*": (${OPERATION}(?:, ${OPERATION})*)$`, 's');

/**
 * `answer` (the JSON a `todo_*` tool returned to `run`) with
 * {@link OUTCOME_NOT_GRANTED} after each refusal of an outcome, when `run` is
 * a delegate whose binding has none. Core names every operation of the
 * refused change ("status, outcome"), which does not say that the outcome
 * alone is the one refused. Any other answer comes back as it was.
 */
export async function explainOutcomeRefusal(run: TodoRun | undefined, answer: string): Promise<string> {
  const runId = run?.actor.runId;
  if (!runId || run.scope.requireBinding !== true || !answer.includes('Unauthorized operation on ')) return answer;
  try {
    const result = JSON.parse(answer) as { ok?: unknown; errors?: Array<{ error?: unknown }> };
    if (result.ok !== false || !Array.isArray(result.errors)) return answer;
    const refused = result.errors.filter((e) => typeof e.error === 'string' && REFUSED_OPERATIONS.exec(e.error)?.[1].split(', ').includes('outcome'));
    if (!refused.length) return answer;
    const host = getTodoHost();
    const binding = await (host instanceof TodoService ? host.bindingOf(runId) : (await host?.store())?.binding(runId));
    if (!bindingLacksOutcome(binding)) return answer;
    for (const e of refused) e.error = `${String(e.error)}. ${OUTCOME_NOT_GRANTED}`;
    return JSON.stringify(result);
  } catch {
    return answer;
  }
}

const LIST_ADDRESS = /^(session:[^\s:]{1,200}|project:[^\s:]{1,200}|task:[^\s:]{1,200}:[^\s]{1,200})$/;

/** Whether `value` is a list address the store accepts. */
export function isTodoListAddress(value: unknown): value is string {
  return typeof value === 'string' && LIST_ADDRESS.test(value);
}

/**
 * The server's side of the TODO: the one store this process opens, who is
 * running (for the derived "stale" flag), and the invalidations clients
 * subscribe to. Core holds the rules; this names the runs and tells the
 * clients that a list moved on.
 *
 * Invalidations carry `{list, rev}` and nothing else. They are not session
 * events: they are neither stored nor replayed, so a client subscribes, then
 * loads the snapshot, and refetches when a newer revision is announced.
 */
export class TodoService implements TodoHost {
  private opening?: Promise<TodoStore>;
  private readonly listeners = new Map<string, Set<Subscriber>>();
  private runningSessions: () => Iterable<string> = () => [];
  private sessionScopes: SessionScopeSource = () => undefined;
  private storedSessions: (ids: string[]) => Promise<string[]> | string[] = () => [];
  private sessionDirectories: (sessionId: string) => Promise<string | undefined> | string | undefined = () => undefined;
  private resolvedPath?: string;
  /** Session lists whose session was deleted in this process: see {@link admit}. */
  private readonly closed = new Set<string>();
  /** The top-level runs that name a task's or a project's list, by that list, so a removal can take it out of them. */
  private readonly runsNaming = new Map<string, Set<WeakRef<TodoRun>>>();
  /** How many times each task's or project's list was removed in this process: a grant is good for the count it was minted at. */
  private readonly epochs = new Map<string, number>();
  /** What each minted scope was given, with the removal count of each list then. Checked in {@link settle}. */
  private readonly grants = new WeakMap<TodoScope, Map<string, number>>();
  private knownSessions: (ids: string[]) => Promise<string[]> | string[] = () => [];
  private lifetimes?: Lifetimes;
  private orphans?: TodoOrphanReport;

  /** `path` overrides the default (`SYNDATIS_TODO_DB`, else `~/.synagent/todos.sqlite`). */
  constructor(private readonly path?: string) {}

  /** The one file this service's store is opened on. */
  private databasePath(): string {
    this.resolvedPath ??= this.path ?? process.env.SYNDATIS_TODO_DB ?? join(homedir(), '.synagent', 'todos.sqlite');
    return this.resolvedPath;
  }

  /** The store, for the service's own reads and removals. */
  private open(): Promise<TodoStore> {
    this.opening ??= openTodoStore(this.databasePath()).catch((error) => {
      // Not cached: a store that could not open (a full disk) is tried again.
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }

  /**
   * The store, for a `todo_*` tool call or a host write (core asks for it
   * before each one, inside the calling run). This is where a run's lifetime
   * is checked: a run whose own list went with its session is refused here,
   * so nothing it still has in flight can write the list back.
   */
  async store(): Promise<TodoStore> {
    const run = getTodoRun();
    const store = await this.open();
    await this.admit(run, store);
    // Last, with nothing awaited after it: core reads the run's scope next.
    if (run) this.settle(run);
    return store;
  }

  /**
   * The second check of a run's task and project lists, at the store, after
   * the one made when the run was minted ({@link mintable}). A list whose
   * name is being removed, or that was removed since the run was given it,
   * is taken out of the run here, whether or not {@link revoke} reached it.
   */
  private settle(run: TodoRun): void {
    const scope = run.scope;
    const minted = this.grants.get(scope);
    const named = new Set([...scope.writableLists, ...(scope.readableLists ?? []), ...Object.keys(scope.operations ?? {})]);
    for (const list of named) {
      if (list.startsWith('session:')) continue;
      const removedSince = minted?.has(list) === true && minted.get(list) !== (this.epochs.get(list) ?? 0);
      if (removedSince || this.record().tombstones[baseOfAddress(list)]) withdraw(scope, list);
    }
    // A scope nobody told the service about (core hands a delegate its caller's readable lists) is
    // remembered from its first call on, so a removal after that is noticed here.
    if (!minted) {
      const held = [...named].filter((list) => !list.startsWith('session:') && (scope.writableLists.includes(list) || scope.readableLists?.includes(list)));
      if (held.length) this.grants.set(scope, new Map(held.map((list) => [list, this.epochs.get(list) ?? 0])));
    }
  }

  /**
   * Refuse a run whose list was removed with its session. A delegate still
   * bound into that list is let through: the list was kept for it. The
   * binding is read from the store, behind any removal already queued there,
   * so a delegate whose list has just gone finds no binding and is refused.
   *
   * A delegate also writes only a list that is there: one that was purged (or
   * never created) has no row, and writing it would bring it back. A binding
   * on the list is proof enough that it exists.
   */
  private async admit(run: TodoRun | undefined, store: TodoStore): Promise<void> {
    const list = run?.scope.defaultList;
    if (!run || !list) return;
    const delegate = run.scope.requireBinding === true;
    if (this.closed.has(list)) {
      // A delegate still bound into the kept list is let through: the list was
      // kept for it.
      if (delegate && run.actor.runId) {
        const binding = await store.binding(run.actor.runId);
        if (binding?.list === list) return;
      }
      throw new Error(`${list} was removed with its session; nothing was read or written`);
    }
  }

  /** Make this the store every `todo_*` tool in the process uses. */
  install(): this {
    setTodoHost(this);
    return this;
  }

  /** The ids of the sessions that are running now; persona runs are tracked in core. */
  setRunningSessions(source: () => Iterable<string>): void {
    this.runningSessions = source;
  }

  /** What a session is filed under (its project and task); `undefined` for a session nobody knows. */
  setSessionScopes(source: SessionScopeSource): void {
    this.sessionScopes = source;
  }

  /**
   * Which of these run ids can still come back: a session that exists
   * (loaded or stored) or a workflow run that is stored and not finished
   * (running, paused or interrupted).
   */
  setStoredSessions(source: (ids: string[]) => Promise<string[]> | string[]): void {
    this.storedSessions = source;
  }

  /**
   * Which of these ids are sessions the server still has: loaded, stored as
   * a chat or coding session, or a workflow run on file in any state. Asked
   * by the startup sweep ({@link sweepOrphans}), which reports and removes
   * nothing, so a finished run still counts as its list's owner.
   */
  setKnownSessions(source: (ids: string[]) => Promise<string[]> | string[]): void {
    this.knownSessions = source;
  }

  /** The directory a session works in, for the pointer to its frozen `.synagent/tasks.json`. */
  setSessionDirectories(source: (sessionId: string) => Promise<string | undefined> | string | undefined): void {
    this.sessionDirectories = source;
  }

  runningRunIds(): ReadonlySet<string> {
    const ids = new Set<string>(trackedTodoRuns());
    try { for (const id of this.runningSessions()) ids.add(id); } catch { /* no session list: only tracked runs count */ }
    return ids;
  }

  /** A write was acknowledged: tell whoever watches that list. */
  changed(list: string, rev: number): void {
    for (const subscriber of [...(this.listeners.get(list) ?? [])]) {
      try { subscriber.notify({ list, rev }); } catch { /* one broken client does not cost the others their update */ }
    }
  }

  /**
   * `end` is called when the list is removed. Its revisions start over, so an
   * invalidation could not say so (a client drops one that is not newer than
   * what it holds); the stream is ended instead, and the client's reconnect
   * loads whatever is there now.
   */
  subscribe(list: string, listener: Listener, end?: () => void): () => void {
    const set = this.listeners.get(list) ?? new Set<Subscriber>();
    const subscriber: Subscriber = { notify: listener, ...(end ? { end } : {}) };
    set.add(subscriber);
    this.listeners.set(list, set);
    return () => {
      set.delete(subscriber);
      if (set.size === 0 && this.listeners.get(list) === set) this.listeners.delete(list);
    };
  }

  /** A list was removed: end the streams that follow it. */
  private removed(list: string): void {
    const set = this.listeners.get(list);
    if (!set) return;
    this.listeners.delete(list);
    for (const subscriber of [...set]) {
      try { subscriber.end?.(); } catch { /* a stream that will not end is its client's to drop */ }
    }
  }

  /** @internal How many streams follow `list` (tests). */
  subscriberCount(list: string): number {
    return this.listeners.get(list)?.size ?? 0;
  }

  async revision(list: string): Promise<number> {
    return (await (await this.open()).read(list)).rev;
  }

  async snapshot(list: string): Promise<TodoSnapshot> {
    const read = await (await this.open()).read(list);
    const graph = createGraphIndex(read.elements);
    const running = this.runningRunIds();
    const now = Date.now();
    const derived: TodoSnapshot['derived'] = {};
    let blocked = 0;
    for (const element of read.elements) {
      const flags = derive(read.elements, element, now, running, graph);
      if (flags.blocked) blocked += 1;
      const set: Partial<TodoDerived> = {
        ...(flags.blocked ? { blocked: true, blockers: flags.blockers } : {}),
        ...(flags.onHold ? { onHold: true } : {}),
        ...(flags.allChildrenClosed ? { allChildrenClosed: true } : {}),
        ...(flags.stale ? { stale: true } : {}),
      };
      if (Object.keys(set).length) derived[element.id] = set;
    }
    return {
      list: read.id, scope: read.scope, ownerId: read.ownerId, rev: read.rev,
      counts: {
        total: read.elements.length,
        open: read.elements.filter((e) => !isClosed(e.status)).length,
        finished: read.elements.filter((e) => e.status === 'finished').length,
        blocked,
      },
      elements: read.elements,
      derived,
    };
  }

  /** The binding of a run, read outside any run (the service's own question, not a tool call's). */
  async bindingOf(runId: string) {
    return (await this.open()).binding(runId);
  }

  /**
   * The list a session works in. A delegate (a coding session started by
   * `run_coding_agent`) has a binding: its list is its caller's, and `focus`
   * is its assignment element. Any other session owns `session:<id>`.
   */
  async listFor(sessionId: string): Promise<{ list: string; focus?: string }> {
    const binding = await (await this.open()).binding(sessionId);
    return binding ? { list: binding.list, focus: binding.elementId } : { list: sessionTodoList(sessionId) };
  }

  /**
   * The lists a session can look at, each with its counts: the one it works
   * in (a delegate's is its caller's), then its task's and its project's.
   * A session nobody knows gets the first only: the server cannot say what
   * encloses it. `known` carries counts already read, by list address.
   */
  async scopesFor(sessionId: string, known: Record<string, Pick<TodoScopeEntry, 'rev' | 'open' | 'total'>> = {}): Promise<{ list: string; focus?: string; scopes: TodoScopeEntry[] }> {
    const target = await this.listFor(sessionId);
    const entries: Array<Omit<TodoScopeEntry, 'rev' | 'open' | 'total'>> = [{ scope: 'session', list: target.list }];
    let filed: Partial<WorkspaceScope> | undefined;
    try { filed = await this.sessionScopes(sessionId); } catch { filed = undefined; }
    const wider = filed ? widerTodoLists(filed) : undefined;
    if (wider) {
      let taskName: string | undefined;
      let projectName: string | undefined;
      try {
        const registry = getWorkspaceRegistry();
        taskName = registry.getTask(wider.scope.taskId)?.name;
        projectName = registry.getProject(wider.scope.projectId)?.name;
      } catch { /* the addresses stand without the names */ }
      // A task or project that is being deleted has no list to show.
      if (wider.task) entries.push({ scope: 'task', list: wider.task, ...(taskName ? { name: taskName } : {}) });
      if (wider.project) entries.push({ scope: 'project', list: wider.project, ...(projectName ? { name: projectName } : {}) });
    }
    const store = await this.open();
    const scopes: TodoScopeEntry[] = [];
    for (const entry of entries) {
      let counts = known[entry.list];
      if (!counts) {
        const read = await store.read(entry.list);
        counts = { rev: read.rev, total: read.elements.length, open: read.elements.filter((e) => !isClosed(e.status)).length };
      }
      scopes.push({ ...entry, rev: counts.rev, open: counts.open, total: counts.total });
    }
    return { ...target, scopes };
  }

  /**
   * The list a session works in, as a snapshot, with the lists it can look at
   * beside it and, when the session's directory still holds the retired
   * task list's file, where that file is.
   */
  async snapshotFor(sessionId: string): Promise<TodoSnapshot & { focus?: string; scopes: TodoScopeEntry[]; legacyTasks?: LegacyTasks }> {
    const { list, focus } = await this.listFor(sessionId);
    const snapshot = await this.snapshot(list);
    const { scopes } = await this.scopesFor(sessionId, { [list]: { rev: snapshot.rev, open: snapshot.counts.open, total: snapshot.counts.total } });
    let legacyTasks: LegacyTasks | undefined;
    try { legacyTasks = legacyTasksIn(await this.sessionDirectories(sessionId)); } catch { legacyTasks = undefined; }
    return { ...snapshot, ...(focus ? { focus } : {}), scopes, ...(legacyTasks ? { legacyTasks } : {}) };
  }

  // ---- lifetimes: removal, revocation and the lists that outlive their owner ----

  private lifetimesPath(): string {
    return `${this.databasePath()}.lifetimes.json`;
  }

  /** The record of detached lists and of the addresses in use where a name was taken again. */
  private record(): Lifetimes {
    if (!this.lifetimes) {
      this.lifetimes = readLifetimes(this.lifetimesPath());
      if (this.lifetimes.detached.length) {
        console.log(`[TodoService] ${this.lifetimes.detached.length} detached TODO list(s) on file: ${this.lifetimes.detached.map((d) => d.list).join(', ')}.`);
      }
    }
    return this.lifetimes;
  }

  private saveRecord(): void {
    if (this.lifetimes) writeLifetimes(this.lifetimesPath(), this.lifetimes);
  }

  /** The lists kept on file after their session, task or project was deleted, with the runs that needed them then. */
  detachedLists(): DetachedList[] {
    return this.record().detached.map((d) => ({ ...d, neededBy: [...d.neededBy] }));
  }

  /**
   * The startup sweep: which lists on file have lost their
   * owner. A session's list whose session the server no longer has (loaded,
   * stored, or a workflow run on file); a task's or a project's list whose
   * task or project the registry no longer names, or whose name has moved on
   * to another address. A list kept on purpose (detached, for the runs bound
   * into it) is among them, marked.
   *
   * It reports and removes nothing: to the log, and through
   * {@link orphanReport} to the health routes. Removal stays with the
   * deletion of the owner and with {@link retireDetached}. A database that
   * was never written is not created to be looked at.
   */
  async sweepOrphans(): Promise<TodoOrphanReport> {
    const at = new Date().toISOString();
    let report: TodoOrphanReport;
    try {
      if (!existsSync(this.databasePath())) {
        report = { at, lists: 0, orphans: [] };
      } else {
        // Every list on file has a change row: both are written, and removed, in one transaction.
        const lists = [...new Set((await (await this.open()).changes()).map((change) => change.list))].sort();
        const owners = lists.filter((list) => list.startsWith('session:')).map((list) => list.slice('session:'.length));
        const known = new Set(owners.length ? await this.knownSessions(owners) : []);
        const detached = new Map(this.record().detached.map((d) => [d.list, d]));
        const orphans: TodoOrphan[] = [];
        for (const list of lists) {
          const scope: TodoScopeKind = list.startsWith('session:') ? 'session' : list.startsWith('task:') ? 'task' : 'project';
          const base = baseOfAddress(list);
          const orphaned = scope === 'session'
            ? !known.has(list.slice('session:'.length))
            : incarnationOf(base) === undefined || this.addressFor(base) !== list;
          if (!orphaned) continue;
          const kept = detached.get(list);
          orphans.push({ list, scope, missing: scope, detached: !!kept, ...(kept ? { neededBy: [...kept.neededBy] } : {}) });
        }
        report = { at, lists: lists.length, orphans };
      }
    } catch (error) {
      report = { at, lists: 0, orphans: [], error: error instanceof Error ? error.message : String(error) };
    }
    this.orphans = report;
    if (report.error) {
      console.warn(`[TodoService] The TODO lists on file could not be checked for lost owners: ${report.error}`);
    } else if (report.orphans.length) {
      const shown = report.orphans.slice(0, 50).map((o) => `${o.list} (${o.missing} gone${o.detached ? `; kept for ${o.neededBy?.join(', ') || 'a bound run'}` : ''})`);
      console.warn(`[TodoService] ${report.orphans.length} of ${report.lists} TODO list(s) on file have lost their owner; nothing was removed: `
        + `${shown.join(', ')}${report.orphans.length > shown.length ? `, and ${report.orphans.length - shown.length} more` : ''}.`);
    } else {
      console.log(`[TodoService] ${report.lists} TODO list(s) on file, each with its owner.`);
    }
    return report;
  }

  /** What the last {@link sweepOrphans} found; undefined before the first one has finished. */
  orphanReport(): TodoOrphanReport | undefined {
    const report = this.orphans;
    return report ? { ...report, orphans: report.orphans.map((o) => ({ ...o, ...(o.neededBy ? { neededBy: [...o.neededBy] } : {}) })) } : undefined;
  }

  /**
   * The address in use for the list named `base` (`project:<id>`,
   * `task:<project>:<slug>`). It is `base` itself unless a list detached
   * under that name was still on file when the name was taken again: then it
   * is `base~2`, `base~3`…, so a project created under a deleted project's
   * name never opens the old one's list.
   */
  addressFor(base: string): string {
    return this.record().addresses[base] ?? base;
  }

  /**
   * Whether the list named `base` (`project:<id>`, `task:<project>:<slug>`)
   * may be given to a run now. Not while the name carries a tombstone: its
   * project or task is being deleted, and the registry names it until that
   * finishes. A tombstone left by a deletion that never finished is lifted
   * here once the registry holds another project or task under the name.
   */
  mintable(base: string): boolean {
    const tombstone = this.record().tombstones[base];
    if (!tombstone) return true;
    const now = incarnationOf(base);
    if (now === undefined || now === tombstone.incarnation) return false;
    this.lift([base]);
    return true;
  }

  /** Mark `bases` as being removed, on file before anything is removed. Throws when it cannot be written: then nothing is removed. */
  private entomb(bases: readonly string[]): void {
    const record = this.record();
    const at = new Date().toISOString();
    for (const base of bases) {
      const incarnation = incarnationOf(base);
      // A deletion being finished after its registry entry went keeps what it knew.
      if (incarnation === undefined && record.tombstones[base]) continue;
      record.tombstones[base] = { at, ...(incarnation ? { incarnation } : {}) };
    }
    this.saveRecord();
  }

  /** Forget the tombstones of `bases`. Kept in memory when the file cannot be written; {@link mintable} lifts one again after a restart. */
  private lift(bases: readonly string[]): void {
    const record = this.record();
    const carried = bases.filter((base) => record.tombstones[base]);
    if (!carried.length) return;
    for (const base of carried) delete record.tombstones[base];
    try { this.saveRecord(); } catch (error) {
      console.warn(`[TodoService] The lifted tombstone(s) of ${carried.join(', ')} could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The names whose list is being removed, with when the removal began. */
  tombstones(): Record<string, ScopeTombstone> {
    return Object.fromEntries(Object.entries(this.record().tombstones).map(([base, t]) => [base, { ...t }]));
  }

  /**
   * The registry no longer names these projects and tasks: their deletion
   * got that far, so no session resolves to them and their tombstones go. A
   * project or task created under one of the names starts on its own list.
   */
  scopesDeleted(doomed: DeletionResult): void {
    this.lift(scopeListBases(doomed));
  }

  /** A top-level run was given `lists` (its task's and its project's): remember it, so a removal reaches it. */
  minted(run: TodoRun, lists: readonly string[]): void {
    this.grants.set(run.scope, new Map(lists.map((list) => [list, this.epochs.get(list) ?? 0])));
    for (const list of lists) {
      const set = this.runsNaming.get(list) ?? new Set<WeakRef<TodoRun>>();
      if (set.size >= 256) for (const ref of [...set]) if (!ref.deref()) set.delete(ref);
      set.add(new WeakRef(run));
      this.runsNaming.set(list, set);
    }
  }

  /**
   * Take `list` away from every run that was given it, before the list is
   * removed. The run objects are the ones the turns in flight carry, and core
   * reads a run's scope on each call, so the next call naming the list is
   * refused as outside the run's scope. Nothing of the list stays in the
   * run: not in what it may write or read, and not its operation limit.
   */
  private revoke(list: string): void {
    if (list.startsWith('session:')) this.closed.add(list);
    else this.epochs.set(list, (this.epochs.get(list) ?? 0) + 1);
    for (const ref of this.runsNaming.get(list) ?? []) {
      const scope = ref.deref()?.scope;
      if (scope) withdraw(scope, list);
    }
    this.runsNaming.delete(list);
  }

  /** A session is being deleted: close its list to its own runs now, ahead of stopping its turn and removing the list. */
  revokeSession(sessionId: string): void {
    this.revoke(sessionTodoList(sessionId));
  }

  /** Which of `runIds` still need a list: running now, or able to come back (a stored session, an unfinished workflow run). */
  private async references(runIds: string[]): Promise<string[]> {
    if (!runIds.length) return [];
    const running = this.runningRunIds();
    const rest = runIds.filter((id) => !running.has(id));
    const stored = new Set(rest.length ? await this.storedSessions(rest) : []);
    return runIds.filter((id) => running.has(id) || stored.has(id));
  }

  /**
   * Remove whole lists through the store, in one transaction. Each is
   * revoked first; a list a surviving run is bound into is kept whole and
   * comes back under `kept`. `owner` is the run whose own deletion this is:
   * it does not keep its own list. Throws with nothing removed when the
   * store cannot do it, or when the reference check itself fails.
   */
  private async remove(lists: readonly string[], owner?: string): Promise<{ purged: string[]; kept: DetachedList[] }> {
    const wanted = [...new Set(lists)];
    if (!wanted.length) return { purged: [], kept: [] };
    const store = await this.open();
    for (const list of wanted) this.revoke(list);
    // A call admitted before the revocation queues its write within the same
    // turn of the event loop; one turn later the removal queues behind it.
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    const { purged, kept } = await store.removeLists(wanted, {
      neededBy: (_list, bound) => this.references(bound.filter((id) => id !== owner)),
    });
    for (const list of purged) this.removed(list);
    const at = new Date().toISOString();
    return { purged, kept: kept.map((k) => ({ list: k.list, at, neededBy: k.neededBy })) };
  }

  /** Note lists that were kept, and forget those that are gone. */
  private detach(kept: DetachedList[], purged: string[] = []): void {
    if (!kept.length && !purged.length) return;
    const record = this.record();
    const gone = new Set(purged);
    record.detached = record.detached.filter((d) => !gone.has(d.list) && !kept.some((k) => k.list === d.list));
    record.detached.push(...kept);
    this.saveRecord();
  }

  /**
   * The explicit purge: remove the detached lists nothing
   * needs any more (the run a list was kept for has since been deleted, or
   * has finished for good), by the same reference check. Nothing calls it on
   * its own: a deletion elsewhere and a startup only report what is detached.
   */
  async retireDetached(): Promise<string[]> {
    const lists = this.record().detached.map((d) => d.list);
    if (!lists.length) return [];
    const { purged, kept } = await this.remove(lists);
    this.detach(kept, purged);
    return purged;
  }

  /** Whether the store can be opened and read: asked before a deletion destroys anything elsewhere. */
  async preflight(lists: readonly string[] = []): Promise<void> {
    const store = await this.open();
    for (const list of lists) await store.read(list);
    this.record();
  }

  /**
   * A workspace project or task is being deleted: its list goes with it (a
   * project's takes its tasks'), for the reason its knowledge, rules and
   * artifacts do. Session lists are not touched: the sessions are re-filed.
   *
   * A list a surviving run is bound into is not destroyed. It is kept whole
   * under its address, recorded as detached, and the name gets a new address
   * (see {@link addressFor}), so a project or task created under the same
   * name starts with an empty list and never opens this one.
   */
  async purgeScopes(doomed: DeletionResult): Promise<TodoScopePurge> {
    const bases = scopeListBases(doomed).filter(isTodoListAddress);
    // The record of lifetimes is a file beside the database: the store is opened (and its directory made) first.
    await this.open();
    // Then, on file before anything is revoked or removed: from here no run
    // is given one of these lists, until the registry stops naming the
    // project or task ({@link scopesDeleted}). Revoking alone covered the
    // runs that existed; one minted while the removal waited on the store
    // wrote the list back.
    this.entomb(bases);
    const current = new Map(bases.map((base) => [this.addressFor(base), base]));
    const { purged, kept } = await this.remove([...current.keys()]);
    const record = this.record();
    this.detach(kept, purged);
    for (const base of bases) {
      // The lowest address under this name that no detached list holds.
      let next = base;
      for (let n = 2; record.detached.some((d) => d.list === next); n += 1) next = `${base}~${n}`;
      if (next === base) delete record.addresses[base]; else record.addresses[base] = next;
    }
    this.saveRecord();
    return { deleted: purged.length, purged, kept };
  }

  /**
   * A session was deleted. Its own list goes with it, unless a run bound to
   * an element of it can still come back: a delegate that is running, a
   * delegate's session that still exists, or a workflow run that is stored
   * and unfinished. Then the list is detached, not destroyed: it stays whole
   * on file, closed to the deleted session, and those runs still write
   * inside their bindings. A delegate's own deletion removes nothing of its
   * caller's: a list kept for it stays on file, detached, until
   * {@link retireDetached} is asked for.
   */
  async sessionDeleted(sessionId: string): Promise<{ list: string; removed: boolean; neededBy: string[] }> {
    const list = sessionTodoList(sessionId);
    const { purged, kept } = await this.remove([list], sessionId);
    this.detach(kept, purged);
    return { list, removed: purged.includes(list), neededBy: kept.find((k) => k.list === list)?.neededBy ?? [] };
  }

  async close(): Promise<void> {
    if (getTodoHost() === this) setTodoHost(undefined);
    this.listeners.clear();
    this.runsNaming.clear();
    const opening = this.opening;
    this.opening = undefined;
    if (opening) await opening.then((store) => store.close()).catch(() => {});
  }
}

/**
 * What a coding session writes as: its own list at the top level (with its
 * task's and project's lists as any top-level session has them, see
 * {@link sessionTodoRun}), its caller's list inside its binding when
 * delegated. A delegate reads the wider lists and writes none of them.
 *
 * `delegated` is what the session itself remembers (stored with it): it was
 * started by a delegation. Such a session never becomes a top-level run. With
 * no binding, or with a store that cannot say, it gets a run every write of
 * which is refused. A session that cannot read its binding is treated the
 * same way whatever it remembers: nothing shows it owns a list.
 */
export async function codingTodoRun(sessionId: string, label: string, delegated: boolean, parentSessionId?: string, scope?: Partial<WorkspaceScope>): Promise<TodoRun | undefined> {
  const host = getTodoHost();
  if (!host) return undefined;
  const wider = widerTodoLists(scope);
  const readable = (list: string): string[] | undefined => wider ? [list, ...wider.lists] : undefined;
  const confined = (list: string, assignment?: string): TodoRun => {
    const run = delegateTodoRun(list, { id: sessionId, label, runId: sessionId }, assignment, readable(list));
    // It reads the wider lists and writes none: a removal takes them out of it as out of any run.
    if (wider?.lists.length && host instanceof TodoService) host.minted(run, wider.lists);
    return run;
  };
  let binding;
  try {
    binding = await (host instanceof TodoService ? host.bindingOf(sessionId) : (await host.store()).binding(sessionId));
  } catch {
    // The binding cannot be read. The parent's list is the run's to write; a
    // list derived from the run's own id is not, or a failed read would mint
    // one nobody owns.
    const parent = delegated ? parentSessionId : undefined;
    return parent
      ? confined(sessionTodoList(parent))
      : readOnlyTodoRun(sessionTodoList(sessionId), { id: sessionId, label, runId: sessionId }, readable(sessionTodoList(sessionId)));
  }
  if (binding) return confined(binding.list, binding.elementId);
  // A delegated run without an element of its own works in its caller's list:
  // that list is the plan it was started for.
  if (delegated) {
    return parentSessionId
      ? confined(sessionTodoList(parentSessionId))
      : readOnlyTodoRun(sessionTodoList(sessionId), { id: sessionId, label, runId: sessionId }, readable(sessionTodoList(sessionId)));
  }
  return sessionTodoRun(sessionId, label, scope);
}
