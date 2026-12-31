/**
 * Workflow runs take turns on a connection: as many run at once as its
 * `maxParallel` allows, the rest wait in the order they came. More runs than
 * the model can serve only slow one another down.
 */

/** How many runs the connection takes now. Read at every admission, so a changed setting applies to runs already waiting. */
type WidthReader = () => Promise<number>;

/** Nothing tells the queue that a connection's setting was raised, so it looks again while runs wait. */
const RECHECK_MS = 5_000;

interface Lane {
  active: Set<WorkflowSlot>;
  queue: WorkflowSlot[];
  timer?: NodeJS.Timeout;
}

/** One run's place on its connection, from its start (or resume) until it comes to rest. */
export class WorkflowSlot {
  /** Settles once the first attempt to admit the run is over: `waiting` says how it went. */
  ready: Promise<void> = Promise.resolve();
  /** True when the run may go ahead, false when it was stopped while it waited. */
  granted!: Promise<boolean>;
  /** The connection's limit when it was last read. */
  width = 1;
  /** Has run before and gave its place up for the user's answer: goes ahead of runs that have not started. */
  returning = false;
  private settle?: (granted: boolean) => void;
  private parks = 0;
  private stopped = false;

  constructor(
    private readonly slots: WorkflowSlots,
    readonly connectionId: string,
    readonly readWidth: WidthReader,
  ) {
    this.enqueue();
  }

  get waiting(): boolean {
    return this.settle !== undefined;
  }

  /** The run's place in the line, from 1. */
  get position(): number {
    return this.slots.lane(this.connectionId).queue.indexOf(this) + 1;
  }

  /** The run waits for the user and uses no model: another may run meanwhile. */
  park(): void {
    this.parks += 1;
    if (this.parks === 1) this.slots.leave(this);
  }

  /**
   * The user answered: take a place again. `waiting` is accurate once `ready`
   * settles; `granted` resolves when the run may go on.
   */
  unpark(): void {
    this.parks -= 1;
    if (this.parks > 0 || this.stopped) return;
    this.returning = true;
    this.enqueue();
  }

  /** The run was stopped: it leaves the line and does not join it again. A place it holds is kept until `release`. */
  stop(): void {
    this.stopped = true;
    if (this.waiting) this.release();
  }

  /** The run came to rest: its place goes to the next one. */
  release(): void {
    this.stopped = true;
    this.slots.leave(this);
    this.admit(false);
  }

  /** Called by the queue with true when the run gets its place. */
  admit(granted: boolean): void {
    const settle = this.settle;
    this.settle = undefined;
    settle?.(granted);
  }

  private enqueue(): void {
    this.granted = new Promise((resolve) => { this.settle = resolve; });
    this.ready = this.slots.join(this);
  }
}

export class WorkflowSlots {
  /** One per connection that ever ran a workflow. */
  private readonly lanes = new Map<string, Lane>();
  private closed = false;

  constructor(private readonly recheckMs = RECHECK_MS) {}

  take(connectionId: string, readWidth: WidthReader): WorkflowSlot {
    return new WorkflowSlot(this, connectionId, readWidth);
  }

  lane(connectionId: string): Lane {
    let lane = this.lanes.get(connectionId);
    if (!lane) this.lanes.set(connectionId, lane = { active: new Set(), queue: [] });
    return lane;
  }

  join(slot: WorkflowSlot): Promise<void> {
    const { queue } = this.lane(slot.connectionId);
    const firstNew = slot.returning ? queue.findIndex((other) => !other.returning) : -1;
    queue.splice(firstNew === -1 ? queue.length : firstNew, 0, slot);
    return this.fill(slot.connectionId);
  }

  leave(slot: WorkflowSlot): void {
    const lane = this.lane(slot.connectionId);
    lane.active.delete(slot);
    const at = lane.queue.indexOf(slot);
    if (at !== -1) lane.queue.splice(at, 1);
    void this.fill(slot.connectionId);
  }

  /** Stop admitting runs: the server is going down. */
  close(): void {
    this.closed = true;
    for (const lane of this.lanes.values()) clearInterval(lane.timer);
  }

  private async fill(connectionId: string): Promise<void> {
    const lane = this.lane(connectionId);
    const width = await (lane.queue[0]?.readWidth() ?? 1);
    if (this.closed) return;
    // No await from here on, so fills at once cannot admit too many.
    while (lane.queue.length > 0 && lane.active.size < width) {
      const next = lane.queue.shift()!;
      lane.active.add(next);
      next.admit(true);
    }
    for (const slot of lane.queue) slot.width = width;
    if (lane.queue.length === 0) {
      clearInterval(lane.timer);
      lane.timer = undefined;
    } else if (!lane.timer) {
      lane.timer = setInterval(() => void this.fill(connectionId), this.recheckMs);
      lane.timer.unref?.();
    }
  }
}
