/**
 * Shared hardware-resource queue — GPU, CPU, disk, or any named resource —
 * that serialises demand ACROSS sessions with round-robin fairness.
 *
 * The queue lives behind a provider slot (the same pattern as
 * `session-history.ts`): core defines the contract and the scheduler, the
 * server registers the process-wide instance at startup, and the tools
 * degrade gracefully when nothing is registered (the CLI, tests). Every
 * session in the server process therefore shares one queue.
 *
 * Fairness rule: each session's waiters form a FIFO, and a grant goes to
 * the oldest waiter of the first session that is NOT the one served last
 * (falling back to that session only when nobody else is waiting). Session
 * A registering tasks 1,2,3 and session B registering 4,5 are granted in
 * the order 1,4,2,5,3: the first registered task runs first, but no
 * session hogs the resource.
 */

import { randomUUID } from 'crypto';

/** A resource name — `gpu`, `cpu`, `disk`, or anything the user queues on. */
export type HardwareResource = string;

export interface HardwareQueueAcquireOptions {
  /** How many slots of the resource this grant needs (default 1). */
  slots?: number;
  /**
   * How long to wait for a grant before giving up (ms). Default
   * {@link DEFAULT_ACQUIRE_TIMEOUT_MS}. On expiry the acquire REJECTS with a
   * {@link HardwareQueueTimeoutError} carrying the queue position, so the
   * tool can report "still queued at position N" instead of a bare failure.
   * The waiter keeps its place for {@link PARKED_WAITER_GRACE_MS}: the same
   * session's next acquire of the resource resumes it.
   */
  timeoutMs?: number;
  /** Free-form label for diagnostics (e.g. "llama-bench run 3"). */
  label?: string;
  /** Stops the wait: the waiter leaves the queue and the acquire rejects. */
  signal?: AbortSignal;
}

export interface RoundRobinHardwareQueueOptions {
  /** How long a timed-out waiter keeps its place (ms). Default {@link PARKED_WAITER_GRACE_MS}. */
  parkedGraceMs?: number;
}

export interface HardwareGrant {
  id: string;
  resource: HardwareResource;
  sessionId: string;
  slots: number;
  label?: string;
  /** ISO timestamp of the grant. */
  acquiredAt: string;
}

export interface HardwareQueueWaiter {
  sessionId: string;
  resource: HardwareResource;
  slots: number;
  label?: string;
  /** 1-based position in the interleaved grant order for this resource. */
  position: number;
  waitingMs: number;
  /** Its wait timed out and it keeps its place until the session asks again. */
  parked?: boolean;
}

export interface HardwareQueueStatus {
  resource: HardwareResource;
  capacity: number;
  /** Slots currently held. */
  inUse: number;
  holders: HardwareGrant[];
  waiters: HardwareQueueWaiter[];
}

export interface HardwareQueueProvider {
  /**
   * Queue demand for `resource` and resolve when the scheduler grants it.
   * Rejects with {@link HardwareQueueTimeoutError} on timeout, or with a
   * plain Error when the request can never be satisfied (slots > capacity).
   * After a timeout the same session's next acquire of the resource (same
   * slots) resumes the old place, or takes what was granted to it meanwhile.
   */
  acquire(
    sessionId: string,
    resource: HardwareResource,
    options?: HardwareQueueAcquireOptions,
  ): Promise<HardwareGrant>;
  /** Release one grant by id. Returns false for an unknown/already-released id. */
  release(grantId: string): boolean;
  /**
   * Release everything a session holds or waits for — its waiters are
   * rejected first, so none of them is handed a slot its own session frees,
   * then its grants are freed. Called when a turn or run ends and when a
   * session is deleted, so a dead session cannot pin a resource forever.
   * Returns the number of grants released.
   */
  releaseSession(sessionId: string): number;
  /** Queue depth and holders for one resource, or every known resource. */
  status(resource?: HardwareResource): HardwareQueueStatus[];
  getGrant(grantId: string): HardwareGrant | undefined;
  /** Slots available on a resource (default {@link DEFAULT_RESOURCE_CAPACITY}). */
  capacityOf(resource: HardwareResource): number;
  /** Set the slot capacity of a resource (plugin config / admin action). */
  setCapacity(resource: HardwareResource, capacity: number): void;
  /**
   * Reject every waiter and free every grant — the shutdown path. Waiters
   * are rejected rather than left hanging, so a tool blocked on `acquire`
   * unwinds instead of leaking a promise.
   */
  drain(): void;
}

export const DEFAULT_ACQUIRE_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_RESOURCE_CAPACITY = 1;
/**
 * How long a waiter whose acquire timed out keeps its place in the queue.
 * The tool answers "still queued, call again"; a bridged Codex or Claude
 * Code wait is cut at 50 s, so without this every call joined the back of
 * the queue. A slot that comes up meanwhile is held for the waiter until
 * the grace ends, then passed on.
 */
export const PARKED_WAITER_GRACE_MS = 2 * 60 * 1000;

/** Thrown by `acquire` when the wait budget expires; carries the position. */
export class HardwareQueueTimeoutError extends Error {
  readonly resource: HardwareResource;
  readonly position: number;
  readonly waitingMs: number;
  constructor(resource: HardwareResource, position: number, waitingMs: number) {
    super(
      `Still waiting for '${resource}' after ${Math.round(waitingMs / 1000)}s ` +
        `(position ${position} in the queue).`,
    );
    this.name = 'HardwareQueueTimeoutError';
    this.resource = resource;
    this.position = position;
    this.waitingMs = waitingMs;
  }
}

interface Waiter {
  id: string;
  sessionId: string;
  resource: HardwareResource;
  slots: number;
  label?: string;
  /** Monotonic enqueue sequence — the FIFO order within a session. */
  seq: number;
  enqueuedAt: number;
  /** The acquire waiting on it; none while parked. */
  pending?: PendingAcquire;
  /** Set while parked: when it gives up its place. */
  parkTimer?: ReturnType<typeof setTimeout>;
}

interface PendingAcquire {
  resolve: (grant: HardwareGrant) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** A grant made to a parked waiter, kept for its session's next acquire. */
interface Reservation {
  grant: HardwareGrant;
  timer: ReturnType<typeof setTimeout>;
}

interface ResourceState {
  capacity: number;
  /** grantId → grant, for the holders of this resource. */
  holders: Map<string, HardwareGrant>;
  /** sessionId → its waiters, oldest first. */
  waiters: Map<string, Waiter[]>;
  /** The session served most recently — the one the next grant skips past. */
  lastServed?: string;
  /** sessionId → grants made while its waiter was parked, oldest first. */
  reserved: Map<string, Reservation[]>;
}

/**
 * The round-robin scheduler. Pure in-memory state, no I/O — the server
 * owns one instance per process and registers it via
 * {@link setHardwareQueueProvider}.
 */
export class RoundRobinHardwareQueue implements HardwareQueueProvider {
  private resources = new Map<HardwareResource, ResourceState>();
  private grants = new Map<string, HardwareGrant>();
  private seq = 0;
  private readonly parkedGraceMs: number;

  constructor(options: RoundRobinHardwareQueueOptions = {}) {
    this.parkedGraceMs = Math.max(0, options.parkedGraceMs ?? PARKED_WAITER_GRACE_MS);
  }

  private state(resource: HardwareResource): ResourceState {
    let s = this.resources.get(resource);
    if (!s) {
      s = { capacity: DEFAULT_RESOURCE_CAPACITY, holders: new Map(), waiters: new Map(), reserved: new Map() };
      this.resources.set(resource, s);
    }
    return s;
  }

  capacityOf(resource: HardwareResource): number {
    return this.resources.get(resource)?.capacity ?? DEFAULT_RESOURCE_CAPACITY;
  }

  setCapacity(resource: HardwareResource, capacity: number): void {
    const s = this.state(resource);
    s.capacity = Math.max(1, Math.floor(capacity));
    // A raised capacity may unblock waiters that did not fit before.
    this.grantWaiters(s);
  }

  acquire(
    sessionId: string,
    resource: HardwareResource,
    options: HardwareQueueAcquireOptions = {},
  ): Promise<HardwareGrant> {
    const slots = Math.max(1, Math.floor(options.slots ?? 1));
    if (options.signal?.aborted) return Promise.reject(abortError(resource));
    const s = this.state(resource);
    if (slots > s.capacity) {
      return Promise.reject(
        new Error(`Requested ${slots} slot(s) of '${resource}' but its capacity is ${s.capacity}.`),
      );
    }
    const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS);

    // The session asking again after a timeout: what was granted meanwhile is
    // handed over, and a parked waiter resumes its place.
    const reservation = this.takeReservation(s, sessionId, slots);
    if (reservation) return Promise.resolve(reservation.grant);
    const parked = s.waiters.get(sessionId)?.find((w) => !w.pending && w.slots === slots);

    // Fairness: when anyone is already waiting, a new request joins the back
    // of its own session's queue rather than jumping the queue.
    const hasWaiters = [...s.waiters.values()].some((list) => list.length > 0);
    if (!parked && !hasWaiters && this.freeSlots(s) >= slots) {
      const g = this.grant(s, sessionId, resource, slots, options.label);
      // The immediate grant consumes this session's turn too, so the next
      // grant skips to another session — that is what makes A(1,2,3) +
      // B(4,5) run as 1,4,2,5,3 rather than 1,2,3,4,5.
      s.lastServed = sessionId;
      return Promise.resolve(g);
    }

    return new Promise<HardwareGrant>((resolve, reject) => {
      let waiter: Waiter;
      if (parked) {
        waiter = parked;
        clearTimeout(waiter.parkTimer);
        waiter.parkTimer = undefined;
        if (options.label) waiter.label = options.label;
      } else {
        waiter = {
          id: `hq_${randomUUID()}`,
          sessionId,
          resource,
          slots,
          label: options.label,
          seq: this.seq++,
          enqueuedAt: Date.now(),
        };
        const list = s.waiters.get(sessionId) ?? [];
        list.push(waiter);
        s.waiters.set(sessionId, list);
      }
      const pending: PendingAcquire = {
        resolve,
        reject,
        timer: setTimeout(() => this.park(s, waiter), timeoutMs),
        signal: options.signal,
      };
      if (options.signal) {
        pending.onAbort = () => {
          this.removeWaiter(s, waiter);
          reject(abortError(resource));
        };
        options.signal.addEventListener('abort', pending.onAbort, { once: true });
      }
      waiter.pending = pending;
      // A slot may have freed between the check above and the enqueue.
      this.grantWaiters(s);
    });
  }

  release(grantId: string): boolean {
    const grant = this.grants.get(grantId);
    if (!grant) return false;
    const s = this.resources.get(grant.resource);
    this.grants.delete(grantId);
    if (s) {
      s.holders.delete(grantId);
      this.dropReservation(s, grant);
      this.grantWaiters(s);
    }
    return true;
  }

  releaseSession(sessionId: string): number {
    // Waiters first: releasing a grant serves the next waiter, which could
    // otherwise be this same session's.
    for (const s of this.resources.values()) {
      const list = s.waiters.get(sessionId);
      if (!list) continue;
      s.waiters.delete(sessionId);
      for (const waiter of list) {
        this.settleWaiter(waiter)?.reject(
          new Error(`Session '${sessionId}' ended while waiting for '${waiter.resource}'.`),
        );
      }
      if (s.lastServed === sessionId) s.lastServed = undefined;
    }
    let released = 0;
    for (const grant of [...this.grants.values()]) {
      if (grant.sessionId !== sessionId) continue;
      if (this.release(grant.id)) released++;
    }
    return released;
  }

  status(resource?: HardwareResource): HardwareQueueStatus[] {
    const names = resource ? [resource] : [...this.resources.keys()];
    return names.map((name) => {
      // Asking about a resource nobody uses does not create it.
      const s = this.resources.get(name);
      if (!s) {
        return { resource: name, capacity: DEFAULT_RESOURCE_CAPACITY, inUse: 0, holders: [], waiters: [] };
      }
      return {
        resource: name,
        capacity: s.capacity,
        inUse: [...s.holders.values()].reduce((sum, g) => sum + g.slots, 0),
        holders: [...s.holders.values()],
        waiters: this.flattenWaiters(s).map((w, i) => ({
          sessionId: w.sessionId,
          resource: w.resource,
          slots: w.slots,
          label: w.label,
          position: i + 1,
          waitingMs: Date.now() - w.enqueuedAt,
          ...(w.pending ? {} : { parked: true }),
        })),
      };
    });
  }

  getGrant(grantId: string): HardwareGrant | undefined {
    return this.grants.get(grantId);
  }

  /** Reject every waiter and free every grant (server shutdown). */
  drain(): void {
    for (const s of this.resources.values()) {
      for (const list of s.waiters.values()) {
        for (const waiter of list) {
          this.settleWaiter(waiter)?.reject(new Error('The server is shutting down; the hardware queue was drained.'));
        }
      }
      for (const list of s.reserved.values()) for (const r of list) clearTimeout(r.timer);
      s.waiters.clear();
      s.reserved.clear();
      s.holders.clear();
      s.lastServed = undefined;
    }
    this.grants.clear();
  }

  // ---- internals ----

  private freeSlots(s: ResourceState): number {
    const used = [...s.holders.values()].reduce((sum, g) => sum + g.slots, 0);
    return Math.max(0, s.capacity - used);
  }

  private grant(
    s: ResourceState,
    sessionId: string,
    resource: HardwareResource,
    slots: number,
    label?: string,
  ): HardwareGrant {
    const g: HardwareGrant = {
      id: `hq_${randomUUID()}`,
      resource,
      sessionId,
      slots,
      label,
      acquiredAt: new Date().toISOString(),
    };
    s.holders.set(g.id, g);
    this.grants.set(g.id, g);
    return g;
  }

  /**
   * Grant as many waiters as the free slots allow. Candidates are the
   * sessions with waiters, ordered by their oldest waiter; the first that
   * is not `lastServed` and whose oldest waiter fits wins, falling back to
   * `lastServed` itself only when nobody else qualifies (so a lone session
   * is never blocked by its own previous grant). A parked waiter is served
   * in its turn too: the grant is kept for its session's next acquire.
   */
  private grantWaiters(s: ResourceState): void {
    for (;;) {
      const free = this.freeSlots(s);
      if (free <= 0) return;
      const sessions = this.sessionsByOldestWaiter(s);
      if (sessions.length === 0) return;
      const preferred = sessions.find(([sid, list]) => sid !== s.lastServed && list[0].slots <= free);
      const fallback = sessions.find(([, list]) => list[0].slots <= free);
      const chosen = preferred ?? fallback;
      if (!chosen) return; // nobody fits in the remaining slots
      const [sid, list] = chosen;
      const waiter = list.shift()!;
      if (list.length === 0) s.waiters.delete(sid);
      const g = this.grant(s, sid, waiter.resource, waiter.slots, waiter.label);
      s.lastServed = sid;
      const pending = this.settleWaiter(waiter);
      if (pending) pending.resolve(g);
      else this.reserve(s, waiter, g);
    }
  }

  /** Sessions with waiters, ordered by their oldest waiter's enqueue sequence. */
  private sessionsByOldestWaiter(s: ResourceState): Array<[string, Waiter[]]> {
    return [...s.waiters.entries()]
      .filter(([, list]) => list.length > 0)
      .sort((a, b) => a[1][0].seq - b[1][0].seq);
  }

  private removeWaiter(s: ResourceState, waiter: Waiter): void {
    const list = s.waiters.get(waiter.sessionId);
    if (list) {
      const idx = list.indexOf(waiter);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) s.waiters.delete(waiter.sessionId);
    }
    this.settleWaiter(waiter);
  }

  /** Detach the acquire waiting on `waiter` (timers, abort listener) and return it. */
  private settleWaiter(waiter: Waiter): PendingAcquire | undefined {
    clearTimeout(waiter.parkTimer);
    waiter.parkTimer = undefined;
    const pending = waiter.pending;
    if (!pending) return undefined;
    waiter.pending = undefined;
    clearTimeout(pending.timer);
    if (pending.onAbort) pending.signal?.removeEventListener('abort', pending.onAbort);
    return pending;
  }

  /**
   * The wait timed out: answer with the position, and keep the place for the
   * grace period, so the session's next acquire does not start at the back.
   */
  private park(s: ResourceState, waiter: Waiter): void {
    const position = this.flattenWaiters(s).indexOf(waiter) + 1;
    const pending = this.settleWaiter(waiter);
    waiter.parkTimer = setTimeout(() => this.removeWaiter(s, waiter), this.parkedGraceMs);
    waiter.parkTimer.unref?.();
    pending?.reject(new HardwareQueueTimeoutError(waiter.resource, position, Date.now() - waiter.enqueuedAt));
  }

  /** Hold a grant made to a parked waiter until its grace ends. */
  private reserve(s: ResourceState, waiter: Waiter, grant: HardwareGrant): void {
    const list = s.reserved.get(waiter.sessionId) ?? [];
    const timer = setTimeout(() => this.release(grant.id), this.parkedGraceMs);
    timer.unref?.();
    list.push({ grant, timer });
    s.reserved.set(waiter.sessionId, list);
  }

  private takeReservation(s: ResourceState, sessionId: string, slots: number): Reservation | undefined {
    const list = s.reserved.get(sessionId);
    const idx = list?.findIndex((r) => r.grant.slots === slots) ?? -1;
    if (!list || idx < 0) return undefined;
    const [reservation] = list.splice(idx, 1);
    if (list.length === 0) s.reserved.delete(sessionId);
    clearTimeout(reservation.timer);
    return reservation;
  }

  private dropReservation(s: ResourceState, grant: HardwareGrant): void {
    const list = s.reserved.get(grant.sessionId);
    const idx = list?.findIndex((r) => r.grant.id === grant.id) ?? -1;
    if (!list || idx < 0) return;
    clearTimeout(list[idx].timer);
    list.splice(idx, 1);
    if (list.length === 0) s.reserved.delete(grant.sessionId);
  }

  /**
   * Waiters in the exact order the scheduler will grant them (capacity
   * ignored — positions are advisory). Mirrors `grantWaiters`'s rotation so the
   * status view and a timeout message agree with what will happen.
   */
  private flattenWaiters(s: ResourceState): Waiter[] {
    const lists = new Map([...s.waiters.entries()].map(([sid, list]) => [sid, [...list]]));
    const out: Waiter[] = [];
    let last = s.lastServed;
    for (;;) {
      const sessions = [...lists.entries()]
        .filter(([, list]) => list.length > 0)
        .sort((a, b) => a[1][0].seq - b[1][0].seq);
      if (sessions.length === 0) break;
      const preferred = sessions.find(([sid]) => sid !== last) ?? sessions[0];
      const [sid, list] = preferred;
      out.push(list.shift()!);
      if (list.length === 0) lists.delete(sid);
      last = sid;
    }
    return out;
  }

}

function abortError(resource: HardwareResource): Error {
  const error = new Error(`The wait for '${resource}' was interrupted.`);
  error.name = 'AbortError';
  return error;
}

let provider: HardwareQueueProvider | undefined;

export function setHardwareQueueProvider(next: HardwareQueueProvider | undefined): void {
  provider = next;
}

export function getHardwareQueueProvider(): HardwareQueueProvider | undefined {
  return provider;
}

/**
 * Free what a session still holds once the turn or run that took it is over.
 * The tool asks agents to release the moment their work ends; this is the
 * net under one that does not, whose grant would otherwise pin the resource
 * until the session is deleted. Never throws; returns how many were freed.
 */
export function releaseSessionHardware(sessionId: string): number {
  try {
    return getHardwareQueueProvider()?.releaseSession(sessionId) ?? 0;
  } catch {
    return 0;
  }
}
