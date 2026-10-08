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
   */
  timeoutMs?: number;
  /** Free-form label for diagnostics (e.g. "llama-bench run 3"). */
  label?: string;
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
   */
  acquire(
    sessionId: string,
    resource: HardwareResource,
    options?: HardwareQueueAcquireOptions,
  ): Promise<HardwareGrant>;
  /** Release one grant by id. Returns false for an unknown/already-released id. */
  release(grantId: string): boolean;
  /**
   * Release everything a session holds or waits for — its grants are freed
   * and its waiters are rejected. Called when a session is deleted or the
   * server shuts down, so a dead session cannot pin a resource forever.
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
  resolve: (grant: HardwareGrant) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface ResourceState {
  capacity: number;
  /** grantId → grant, for the holders of this resource. */
  holders: Map<string, HardwareGrant>;
  /** sessionId → its waiters, oldest first. */
  waiters: Map<string, Waiter[]>;
  /** The session served most recently — the one the next grant skips past. */
  lastServed?: string;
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

  private state(resource: HardwareResource): ResourceState {
    let s = this.resources.get(resource);
    if (!s) {
      s = { capacity: DEFAULT_RESOURCE_CAPACITY, holders: new Map(), waiters: new Map() };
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
    const s = this.state(resource);
    if (slots > s.capacity) {
      return Promise.reject(
        new Error(`Requested ${slots} slot(s) of '${resource}' but its capacity is ${s.capacity}.`),
      );
    }
    const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS);

    // Fairness: when anyone is already waiting, a new request joins the back
    // of its own session's queue rather than jumping the queue.
    const hasWaiters = [...s.waiters.values()].some((list) => list.length > 0);
    if (!hasWaiters && this.freeSlots(s) >= slots) {
      const g = this.grant(s, sessionId, resource, slots, options.label);
      // The immediate grant consumes this session's turn too, so the next
      // grant skips to another session — that is what makes A(1,2,3) +
      // B(4,5) run as 1,4,2,5,3 rather than 1,2,3,4,5.
      s.lastServed = sessionId;
      return Promise.resolve(g);
    }

    return new Promise<HardwareGrant>((resolve, reject) => {
      const waiter: Waiter = {
        id: `hq_${randomUUID()}`,
        sessionId,
        resource,
        slots,
        label: options.label,
        seq: this.seq++,
        enqueuedAt: Date.now(),
        resolve,
        reject,
      };
      const list = s.waiters.get(sessionId) ?? [];
      list.push(waiter);
      s.waiters.set(sessionId, list);
      waiter.timer = setTimeout(() => {
        this.removeWaiter(s, waiter);
        reject(
          new HardwareQueueTimeoutError(
            resource,
            this.positionOf(s, sessionId),
            Date.now() - waiter.enqueuedAt,
          ),
        );
      }, timeoutMs);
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
      this.grantWaiters(s);
    }
    return true;
  }

  releaseSession(sessionId: string): number {
    let released = 0;
    for (const grant of [...this.grants.values()]) {
      if (grant.sessionId !== sessionId) continue;
      if (this.release(grant.id)) released++;
    }
    for (const s of this.resources.values()) {
      const list = s.waiters.get(sessionId);
      if (!list) continue;
      for (const waiter of list) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`Session '${sessionId}' ended while waiting for '${waiter.resource}'.`));
      }
      s.waiters.delete(sessionId);
      if (s.lastServed === sessionId) s.lastServed = undefined;
    }
    return released;
  }

  status(resource?: HardwareResource): HardwareQueueStatus[] {
    const names = resource ? [resource] : [...this.resources.keys()];
    return names.map((name) => {
      const s = this.state(name);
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
        })),
      };
    });
  }

  getGrant(grantId: string): HardwareGrant | undefined {
    return this.grants.get(grantId);
  }

  /** Test/escape hatch: drop all state. */
  reset(): void {
    for (const s of this.resources.values()) {
      for (const list of s.waiters.values()) for (const w of list) clearTimeout(w.timer);
    }
    this.resources.clear();
    this.grants.clear();
  }

  /** Reject every waiter and free every grant (server shutdown). */
  drain(): void {
    for (const s of this.resources.values()) {
      for (const list of s.waiters.values()) {
        for (const waiter of list) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error('The server is shutting down; the hardware queue was drained.'));
        }
      }
      s.waiters.clear();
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
   * is never blocked by its own previous grant).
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
      clearTimeout(waiter.timer);
      if (list.length === 0) s.waiters.delete(sid);
      const g = this.grant(s, sid, waiter.resource, waiter.slots, waiter.label);
      s.lastServed = sid;
      waiter.resolve(g);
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
    clearTimeout(waiter.timer);
  }

  /**
   * Waiters in the exact order the scheduler will grant them (capacity
   * ignored — positions are advisory). Mirrors `drain`'s rotation so the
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

  private positionOf(s: ResourceState, sessionId: string): number {
    const idx = this.flattenWaiters(s).findIndex((w) => w.sessionId === sessionId);
    return idx < 0 ? 0 : idx + 1;
  }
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
