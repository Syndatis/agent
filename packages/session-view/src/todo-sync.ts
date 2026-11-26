/**
 * Keeps one session's TODO lists current, with no React, DOM or Node in it.
 * The client hands in the transport (`TodoTransport`): how to load a
 * snapshot and how to open the invalidation stream.
 *
 * The server sends a snapshot carrying `rev` and, on a stream of its own,
 * `{list, rev}` invalidations and nothing else. There are no patches to
 * replay, so the rule is: be subscribed before the snapshot that counts is
 * loaded, drop an invalidation at or below the revision held for its list,
 * load again on a newer one, and load again after every (re)connection.
 *
 * Every address comes from the server. The first load asks by session
 * (`?sessionId=`), which is how a delegate's session finds its caller's list;
 * the answer also names the lists the session can look at (`scopes`: its own,
 * its task's, its project's). That load only names them. The stream is then
 * opened on those addresses, one connection for all of them, and each time it
 * connects, the first time included, everything is loaded again. That load,
 * made with the subscription already in place, is the one invalidations are
 * compared against.
 *
 * The session's own snapshot also says whether the working directory still
 * holds the task list kept before the TODO (`legacyTasks`); it is held with
 * that snapshot and read with `legacyTodoTasks`.
 *
 * The session's own list is always held. A task's or a project's list is
 * loaded only while the user has chosen to look at it (`select`), and the
 * choice lives here, in memory: it is `session` again whenever this object is
 * made anew. The two snapshots are kept apart; nothing here looks an element
 * of one list up in the other.
 *
 * `stale` in a snapshot changes with time and no invalidation announces it,
 * so a snapshot at the revision already held still replaces what is held.
 *
 * An announced revision is never given up on. After `CHASE_LIMIT` loads in a
 * row that each came back older than what the stream had announced by then,
 * the next load waits (`RETRY_BASE_MS`, doubling to `RETRY_MAX_MS`) and is
 * tried again for as long as any list is behind its announced revision. The
 * wait ends when the lists catch up, and on `stop`.
 */
import type { TodoInvalidation, TodoLegacyTasks, TodoScopeEntry, TodoScopeKind, TodoSnapshot } from './todo-types.js';

/** The timers every runtime has; this package is compiled without DOM or Node types. */
interface Timers {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const timers = globalThis as unknown as Timers;

export interface TodoTransport {
  /** The list the session works in, by session id, with the lists it can look at. */
  snapshot(sessionId: string): Promise<TodoSnapshot>;
  /** One list by the address the server named. */
  list(address: string): Promise<TodoSnapshot>;
  /** Invalidations for `lists` on one connection; `onOpen` fires on every connection. Resolves to the function that ends it. */
  subscribe(
    lists: string[],
    onChange: (change: TodoInvalidation) => void,
    handlers: { onOpen: () => void; onError: (err: unknown) => void },
  ): Promise<() => void>;
}

export interface TodoSyncState {
  /** The session's own list: the newest snapshot loaded, kept while a later load fails. */
  snapshot?: TodoSnapshot;
  /** The lists the session can look at, as the server named them, its own first. */
  scopes: TodoScopeEntry[];
  /** Which of them is on display. `session` until the user chooses another. */
  selected: TodoScopeKind;
  /** The chosen task's or project's list, once loaded. Never set while `selected` is `session`. */
  wider?: TodoSnapshot;
  /** True until the first load settles. */
  loading: boolean;
  /** The server has no TODO routes (an older server, or the mechanism switched off). */
  unavailable: boolean;
  /** Why the last load failed, when it did. */
  error?: string;
}

export const INITIAL_TODO_STATE: TodoSyncState = { scopes: [], selected: 'session', loading: true, unavailable: false };

/**
 * The archived task list of the session's working directory, as the server
 * named it with the session's own list. Undefined when there is none, or when
 * what was sent is not a path.
 */
export function legacyTodoTasks(state: TodoSyncState): TodoLegacyTasks | undefined {
  const legacy = state.snapshot?.legacyTasks as Partial<TodoLegacyTasks> | null | undefined;
  if (!legacy || typeof legacy.path !== 'string' || !legacy.path.trim()) return undefined;
  const entries = typeof legacy.entries === 'number' && Number.isInteger(legacy.entries) && legacy.entries >= 0 ? legacy.entries : undefined;
  return { path: legacy.path, ...(entries !== undefined ? { entries } : {}) };
}

/** The list on display: the session's own, or the wider one the user chose (undefined until it is loaded). */
export function shownTodoList(state: TodoSyncState): TodoSnapshot | undefined {
  return state.selected === 'session' ? state.snapshot : state.wider;
}

/** How many loads in a row an invalidation newer than what is held may cause before waiting for the next signal. */
const CHASE_LIMIT = 3;

/** The wait before loading again once the chase limit is reached with a list still behind: the first, and the longest. */
export const RETRY_BASE_MS = 1_000;
export const RETRY_MAX_MS = 30_000;

function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

export class TodoSync {
  private state: TodoSyncState = INITIAL_TODO_STATE;
  private stopped = false;
  private inFlight = false;
  private again = false;
  /** The lists the stream is (being) opened on, and how to end it. */
  private streamLists: string[] = [];
  private streamKey?: string;
  private endStream?: () => void;
  /** The highest revision the stream has announced, per list. */
  private readonly announced = new Map<string, number>();
  private chased = 0;
  /** The load that waits while a list is behind its announced revision and nothing else will ask. */
  private retryTimer?: unknown;
  private retryDelay = RETRY_BASE_MS;

  constructor(
    private readonly sessionId: string,
    private readonly transport: TodoTransport,
    private readonly onChange: (state: TodoSyncState) => void,
  ) {}

  current(): TodoSyncState {
    return this.state;
  }

  start(): void {
    void this.load();
  }

  stop(): void {
    this.stopped = true;
    this.cancelRetry();
    this.closeStream();
  }

  /**
   * Load everything now, whatever revision is held: a TODO call finished in
   * the session, the window regained focus, or time passed (`stale`). Calls
   * made while a load is in flight are folded into one load after it.
   */
  refresh(): void {
    if (this.stopped) return;
    this.chased = 0;
    void this.load();
  }

  /**
   * Put another of the session's lists on display. The session's own list
   * stays loaded; a wider one is loaded now, and dropped when the choice
   * moves on. A scope the server did not name is ignored.
   */
  select(scope: TodoScopeKind): void {
    if (this.stopped || scope === this.state.selected) return;
    if (scope !== 'session' && !this.state.scopes.some((entry) => entry.scope === scope)) return;
    this.set({ selected: scope, wider: undefined });
    if (scope !== 'session') this.refresh();
  }

  private set(next: Partial<TodoSyncState>): void {
    this.state = { ...this.state, ...next };
    if (!this.stopped) this.onChange(this.state);
  }

  private closeStream(): void {
    const end = this.endStream;
    this.endStream = undefined;
    this.streamKey = undefined;
    this.streamLists = [];
    this.announced.clear();
    this.cancelRetry();
    end?.();
  }

  private cancelRetry(): void {
    if (this.retryTimer !== undefined) timers.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryDelay = RETRY_BASE_MS;
  }

  /**
   * After a load that asks for no other: keep a delayed load scheduled while
   * a list is behind what the stream announced for it, and none otherwise.
   * Each wait is longer than the last, up to `RETRY_MAX_MS`.
   */
  private keepUp(): void {
    if (this.stopped || !this.behind()) {
      this.cancelRetry();
      return;
    }
    if (this.retryTimer !== undefined) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(delay * 2, RETRY_MAX_MS);
    this.retryTimer = timers.setTimeout(() => {
      this.retryTimer = undefined;
      if (this.stopped) return;
      if (this.behind()) void this.load();
      else this.cancelRetry();
    }, delay);
  }

  private openStream(lists: string[]): void {
    const key = lists.join('\n');
    if (this.streamKey === key) return;
    this.closeStream();
    this.streamKey = key;
    this.streamLists = lists;
    this.transport
      .subscribe(
        lists,
        (change) => this.invalidated(change),
        {
          // Each connection, the first included: whatever was announced while
          // nobody listened is gone, so read the lists again. What an earlier
          // connection announced is forgotten: this one opens with each
          // list's revision as it is now, and a list that was removed and
          // made again starts its revisions over.
          onOpen: () => {
            this.announced.clear();
            this.refresh();
          },
          onError: () => { /* the stream reconnects itself; the next connection loads again */ },
        },
      )
      .then((end) => {
        if (this.stopped || this.streamKey !== key) end();
        else this.endStream = end;
      })
      .catch((err: unknown) => {
        if (this.stopped || this.streamKey !== key) return;
        // Not subscribed: forget the attempt so the next load opens it again.
        this.streamKey = undefined;
        this.streamLists = [];
        this.set({ error: err instanceof Error ? err.message : 'Could not follow the TODO list.' });
      });
  }

  /** The revision held for `list`: of its loaded snapshot, else the one the server gave beside its address. */
  private heldRev(list: string): number | undefined {
    const { snapshot, wider, scopes } = this.state;
    if (wider?.list === list) return wider.rev;
    if (snapshot?.list === list) return snapshot.rev;
    return scopes.find((entry) => entry.list === list)?.rev;
  }

  /** Whether the stream has announced a revision newer than what is held, for any list it follows. */
  private behind(): boolean {
    for (const [list, rev] of this.announced) {
      const held = this.heldRev(list);
      if (held === undefined || rev > held) return true;
    }
    return false;
  }

  private invalidated(change: TodoInvalidation): void {
    if (this.stopped || !this.streamLists.includes(change.list)) return;
    if (change.rev > (this.announced.get(change.list) ?? -1)) this.announced.set(change.list, change.rev);
    // While a load is in flight the frame waits in `announced` and is judged
    // against that load's revisions when it lands.
    if (this.inFlight) return;
    const held = this.heldRev(change.list);
    if (held === undefined || change.rev > held) void this.load();
  }

  private async load(): Promise<void> {
    if (this.stopped) return;
    if (this.inFlight) {
      this.again = true;
      return;
    }
    this.inFlight = true;
    this.again = false;
    const selected = this.state.selected;
    let loaded: TodoSnapshot;
    try {
      loaded = await this.transport.snapshot(this.sessionId);
    } catch (err) {
      this.inFlight = false;
      if (this.stopped) return;
      if (statusOf(err) === 404) {
        // No TODO on this server: stop asking until something asks again.
        this.closeStream();
        this.set({ loading: false, unavailable: true, error: undefined });
        return;
      }
      this.set({ loading: false, unavailable: false, error: err instanceof Error ? err.message : 'Could not load the TODO list.' });
      if (this.again) void this.load();
      else this.keepUp();
      return;
    }
    // A server that names no scopes offers the session's own list alone.
    const scopes: TodoScopeEntry[] = loaded.scopes?.length
      ? loaded.scopes
      : [{ scope: 'session', list: loaded.list, rev: loaded.rev, open: loaded.counts.open, total: loaded.counts.total }];
    const entry = selected === 'session' ? undefined : scopes.find((scope) => scope.scope === selected);
    let wider: TodoSnapshot | undefined;
    let widerError: string | undefined;
    if (entry) {
      try {
        wider = await this.transport.list(entry.list);
      } catch (err) {
        widerError = err instanceof Error ? err.message : 'Could not load the TODO list.';
      }
    }
    this.inFlight = false;
    if (this.stopped) return;

    // Loads run one at a time, so this is the newest answer there is. It
    // replaces what is held even at the same revision: `stale` moves with time.
    const next: Partial<TodoSyncState> = { snapshot: loaded, scopes, loading: false, unavailable: false, error: widerError };
    if (this.state.selected !== selected) {
      // The user chose another list while this load was on its way: what it
      // brought for the old choice is not shown as the new one.
      this.again = true;
    } else if (selected !== 'session') {
      if (wider) {
        const shown = wider;
        next.wider = shown;
        // The counts beside the address are of the list as it is shown.
        next.scopes = scopes.map((scope) => scope.list === shown.list
          ? { ...scope, rev: shown.rev, open: shown.counts.open, total: shown.counts.total }
          : scope);
      } else if (!entry) {
        // The server no longer names that list for this session (it was filed elsewhere): back to its own.
        next.selected = 'session';
        next.wider = undefined;
      } else if (this.state.wider && this.state.wider.list !== entry.list) {
        // The address moved and its list could not be read: the old list is not shown under the new name.
        next.wider = undefined;
      }
    }
    this.set(next);
    this.openStream(scopes.map((scope) => scope.list).filter((list, i, all) => all.indexOf(list) === i));

    const newer = this.behind();
    if (this.again) {
      void this.load();
    } else if (newer && this.chased < CHASE_LIMIT) {
      this.chased += 1;
      void this.load();
    } else {
      if (!newer) this.chased = 0;
      // Behind, with the chase used up: nothing else is going to ask, so a
      // delayed load is. Caught up: no load is left waiting.
      this.keepUp();
    }
  }
}
