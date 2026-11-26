import { Instrumentation, InstrumentationEvent } from '@syndatis-agent/core/lib/instrumentation';

import type { EventJournalPort } from '../sessions/event-journal.js';
import type { ReplayOutline } from '../sessions/replay-outline.js';

import type { BufferedEvent, SessionWireEvent } from './event-log.js';

/** A session's buffered events stay under this many serialized bytes (32 MiB). */
export const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

interface SSEClient {
  executionId: string;
  res: any; // express.Response
  /** Being replayed history: live events wait in `queue` so they cannot overtake it. */
  replaying?: boolean;
  queue?: BufferedEvent[];
}

/** Stored events read per round trip while replaying the part no longer in memory. */
const REPLAY_PAGE = 2_000;

/** An Express response that can take no more writes (its socket is gone, or it was ended). */
/**
 * The event with the time it was emitted, unless it has one: a workflow run's
 * events come from instrumentation with none, and a log replayed after a
 * restart would otherwise show every row at the time of the replay. Token
 * deltas go out unstamped: they are never stored.
 */
function stamped(event: SessionWireEvent): SessionWireEvent {
  if (event.timestamp || event.type === 'token' || event.type === 'reasoning_token') return event;
  return { ...event, timestamp: new Date().toISOString() };
}

function responseClosed(res: { destroyed?: boolean; writableEnded?: boolean }): boolean {
  return Boolean(res.destroyed || res.writableEnded);
}

/** Options for replaying buffered events to a (re)connecting client. */
export interface RegisterClientOptions {
  /**
   * Replay buffered events with seq greater than this (0 = everything
   * still in the buffer). Wire the browser's `Last-Event-ID` reconnect
   * header here so a dropped connection resumes where it left off.
   */
  replaySince?: number;
  /** Only events passing this predicate are replayed. No filter = no replay. */
  replayFilter?: (event: SessionWireEvent) => boolean;
  /** Replay an outline: collapsed subagent runs, cut tool results (see replay-outline.ts). */
  outline?: ReplayOutline;
  /**
   * The session's status as the replay ends, sent with `replay_complete`. A
   * replayed log cannot say it: a failed turn's error is not stored, and a
   * client that reduced the replay before its snapshot arrived showed a
   * running chat as idle (composer open, no stop button).
   */
  replayStatus?: () => string | undefined;
  /**
   * Replay from this seq instead of the start (a fresh open only, not a
   * reconnect): the client is told with a `replay_window` event first, and
   * loads what comes before on demand.
   */
  windowFrom?: number;
  /** More of the session's present state for `replay_complete` (goal, queued messages); its `status` wins over replayStatus. */
  replayState?: () => Record<string, unknown> | undefined;
}

/**
 * Instrumentation that streams events to clients via Server-Sent Events (SSE).
 * Each workflow execution gets its own SSE connection and event history.
 *
 * Every event is written with an `id: <seq>` line (monotonic per instance),
 * and a bounded history of recent events is kept so a client that (re)opens
 * the stream can be caught up on what it missed — the sub-workflow
 * sub-window has no other persistence, so without replay a re-entered
 * session rendered its attached run as an empty box that only grew from
 * that moment on. Token deltas are excluded from the buffer: they arrive
 * thousands per turn and would evict everything replay-worthy.
 */
export class SSEStreamInstrumentation implements Instrumentation {
  /**
   * ALL live clients per executionId. Previously a single slot per id —
   * any new subscriber silently REPLACED the existing one, so opening a
   * session in a second tab (or a diagnostic browser) froze the first
   * tab's stream without any error. Every registered client receives
   * every event now.
   */
  private clients: Map<string, Set<SSEClient>> = new Map();
  /**
   * The buffered events, oldest first, from {@link head} on. Dropping the
   * oldest moves `head` instead of copying the array: at the cap, copying the
   * whole buffer on every event made a burst of tool calls quadratic.
   */
  private eventHistory: BufferedEvent[] = [];
  /** Serialized size of each entry of {@link eventHistory}, aligned with it. */
  private eventSizes: number[] = [];
  private head = 0;
  private bufferedBytes = 0;
  private maxHistory: number;
  private maxBytes: number;
  /**
   * Where the session's events are stored, when they are. With one attached,
   * the buffer is only a recent tail: it drops an old event only once the
   * store has it, and a client is replayed the older part from the store.
   */
  private journal?: EventJournalPort;
  /** Every recorded seq up to here is in the store (see {@link markPersisted}). */
  private persistedThrough = 0;
  private seq = 0;
  private onEventCallback?: (event: InstrumentationEvent) => void;

  /**
   * @param maxHistory most events kept for replay and the stored log
   * @param maxBytes most serialized bytes kept. Every loaded session holds its
   *   buffer in memory: the count alone let one chat that mirrored its coding
   *   delegates reach 105 MB of events, and the server ran out of heap.
   */
  constructor(maxHistory: number = 500, maxBytes: number = DEFAULT_MAX_BYTES) {
    this.maxHistory = maxHistory;
    this.maxBytes = maxBytes;
  }

  /** The live part of the buffer, oldest first. */
  private buffered(): BufferedEvent[] {
    return this.head === 0 ? this.eventHistory : this.eventHistory.slice(this.head);
  }

  /** Append one entry, then drop the oldest past either limit (always keeping the newest). */
  private keep(entry: BufferedEvent): void {
    let size = 0;
    try {
      size = JSON.stringify(entry.event)?.length ?? 0;
    } catch {
      size = 0;
    }
    this.eventHistory.push(entry);
    this.eventSizes.push(size);
    this.bufferedBytes += size;
    this.trim();
  }

  /** Drop the oldest past either limit: always keeping the newest, and never one the store lacks. */
  private trim(): void {
    while (
      this.eventHistory.length - this.head > 1 &&
      (this.eventHistory.length - this.head > this.maxHistory || this.bufferedBytes > this.maxBytes) &&
      (!this.journal || this.eventHistory[this.head].seq <= this.persistedThrough)
    ) {
      this.bufferedBytes -= this.eventSizes[this.head];
      this.head++;
    }
    // Reclaim the dropped prefix now and then, not per event.
    if (this.head > 1024 && this.head * 2 > this.eventHistory.length) {
      this.eventHistory = this.eventHistory.slice(this.head);
      this.eventSizes = this.eventSizes.slice(this.head);
      this.head = 0;
    }
  }

  /** Store this session's events through `journal` (see {@link journal}). */
  public attachJournal(journal: EventJournalPort): void {
    this.journal = journal;
  }

  /** The store now has every event up to `seq`; older ones may leave memory. */
  public markPersisted(seq: number): void {
    if (seq <= this.persistedThrough) return;
    this.persistedThrough = seq;
    this.trim();
  }

  /** How many clients are attached to `executionId` (an idle session with none may be unloaded). */
  public clientCount(executionId: string): number {
    return this.clients.get(executionId)?.size ?? 0;
  }

  /** The buffer's current size, for diagnostics and tests. */
  public bufferStats(): { events: number; bytes: number } {
    return { events: this.eventHistory.length - this.head, bytes: this.bufferedBytes };
  }

  /**
   * Set a callback to be invoked on every emitted event.
   * Useful for tracking state changes.
   */
  public setOnEventCallback(callback: (event: InstrumentationEvent) => void): void {
    this.onEventCallback = callback;
  }

  /**
   * Get recent events from the history.
   * @param limit Maximum number of events to return (default 100)
   */
  public getRecentEvents(limit: number = 100): SessionWireEvent[] {
    const start = Math.max(this.head, this.eventHistory.length - limit);
    return this.eventHistory.slice(start).map((b) => b.event);
  }

  /**
   * Snapshot the full buffered event log (seq + event), for persistence.
   * Token deltas are never buffered, so this is exactly the renderable
   * transcript — the single source of truth a client rebuilds the tree from.
   */
  public exportLog(): BufferedEvent[] {
    return this.buffered().map((b) => ({ seq: b.seq, event: b.event }));
  }

  /**
   * Restore a previously-persisted event log, replacing the buffer and moving
   * the sequence counter past the highest restored id so newly emitted events
   * keep climbing. Used on resume so `/stream` replays the full historical
   * tree with its original ids — making replay deterministic across restarts.
   */
  public importLog(entries: BufferedEvent[], options: { persisted?: boolean } = {}): void {
    this.eventHistory = [];
    this.eventSizes = [];
    this.head = 0;
    this.bufferedBytes = 0;
    // Through the same limits as live events: a stored log written before
    // the byte budget existed must not bring its whole size back into memory.
    const last = entries.reduce((max, b) => Math.max(max, b.seq), 0);
    // Loaded from the store: all of it is there already.
    if (options.persisted) this.persistedThrough = Math.max(this.persistedThrough, last);
    for (const b of entries) this.keep({ seq: b.seq, event: b.event });
    if (last > this.seq) this.seq = last;
  }

  /**
   * Register a client for a specific executionId. When `opts.replayFilter`
   * is provided, buffered events newer than `opts.replaySince` that pass
   * the filter are written to the client immediately (with their original
   * ids), before any live events.
   */
  /**
   * Attach a client and, with `replayFilter`, replay what it has not seen:
   * the part no longer in memory from the store (with a journal attached),
   * then the buffer, then anything recorded meanwhile, in order, before live
   * events flow. Without a replay the client is live at once.
   */
  public async registerClient(executionId: string, res: any, opts?: RegisterClientOptions): Promise<void> {
    // A client that left while the route was still reading the store would
    // otherwise be added after its `close` had fired, and stay counted.
    if (responseClosed(res)) return;
    const client: SSEClient = { executionId, res };
    let set = this.clients.get(executionId);
    if (!set) {
      set = new Set();
      this.clients.set(executionId, set);
    }
    set.add(client);
    if (typeof res.once === 'function') res.once('close', () => this.unregisterClient(executionId, res));
    if (!opts?.replayFilter) return;
    const filter = opts.replayFilter;
    const windowed = (opts.replaySince ?? 0) === 0 && opts.windowFrom !== undefined && opts.windowFrom > 1;
    const since = windowed ? opts.windowFrom! - 1 : opts.replaySince ?? 0;
    client.replaying = true;
    client.queue = [];
    let last = since;
    if (windowed) {
      // No `id:` line: not part of the log.
      try { res.write(`data: ${JSON.stringify({ type: 'replay_window', data: { fromSeq: opts.windowFrom } })}\n\n`); } catch { set.delete(client); return; }
    }
    let replayed = 0;
    const outline = opts.outline;
    const write = (buffered: BufferedEvent): boolean => {
      if (responseClosed(res)) {
        this.unregisterClient(executionId, res);
        return false;
      }
      if (buffered.seq <= last) return true;
      last = buffered.seq;
      if (!filter(buffered.event)) return true;
      const out = outline ? outline.transform(buffered) : buffered.event;
      if (!out) return true;
      try {
        res.write(`id: ${buffered.seq}\ndata: ${JSON.stringify(out)}\n\n`);
        replayed++;
        return true;
      } catch {
        set!.delete(client);
        return false;
      }
    };
    if (this.journal) {
      // The part memory no longer holds, page by page; the buffer keeps
      // everything the store does not have, so there is no gap.
      for (;;) {
        const firstInMemory = this.eventHistory[this.head]?.seq ?? this.seq + 1;
        if (last + 1 >= firstInMemory) break;
        let older: BufferedEvent[];
        try {
          older = await this.journal.readOlder(last, firstInMemory, REPLAY_PAGE, outline?.filter);
        } catch (err) {
          console.warn(`[SSE→client ${executionId}] could not read stored events:`, err);
          break;
        }
        for (const b of older) if (!write(b)) return;
        if (older.length < REPLAY_PAGE) break;
      }
    }
    if (responseClosed(res)) { this.unregisterClient(executionId, res); return; }
    for (const buffered of this.buffered()) if (!write(buffered)) return;
    // Recorded while the store was being read: also in the buffer, so mostly already written.
    for (const queued of client.queue) if (!write(queued)) return;
    client.queue = undefined;
    client.replaying = false;
    if (replayed > 0) {
      console.log(`[SSE→client ${executionId}] replayed ${replayed} event(s) (since #${since})`);
    }
    // Mark where the replay ends and live events begin. Replayed entries
    // arrive exactly as they did live — bubbles open, delegations in flight —
    // so without this a client cannot tell a history being replayed from a
    // run in progress. No `id:` line: it is not part of the log.
    try {
      const status = opts.replayStatus?.();
      const present = opts.replayState?.() ?? {};
      res.write(`data: ${JSON.stringify({ type: 'replay_complete', data: { replayed, since, ...(status ? { status } : {}), ...present } })}\n\n`);
    } catch {
      set.delete(client);
    }
  }

  public unregisterClient(executionId: string, res?: any): void {
    if (res === undefined) {
      this.clients.delete(executionId);
      return;
    }
    const set = this.clients.get(executionId);
    if (!set) return;
    for (const client of set) {
      if (client.res === res) set.delete(client);
    }
    if (set.size === 0) this.clients.delete(executionId);
  }

  /**
   * Emit an event to a specific client (by executionId).
   * If the client connection is broken, it will be automatically unregistered.
   */
  public emitToClient(executionId: string, wire: SessionWireEvent): void {
    const event = stamped(wire);
    // Surface targeted SSE events in the server log. These bypass the
    // ConsoleInstrumentation (which only sees `instrumentation.emit`), so
    // without this, important lifecycle events — most notably
    // `human_input_required` when a workflow pauses at a HumanInTheLoop
    // state — were completely invisible in the console. Skip the
    // high-frequency streaming deltas (`token` / `reasoning_token`) so the
    // log stays readable; everything else (state_changed, snapshots,
    // workflow_*, human_input_*, error) is worth a one-liner.
    const evType = (event as unknown as { type?: string })?.type;
    if (evType && evType !== 'token' && evType !== 'reasoning_token') {
      console.log(`[SSE→client ${executionId}] ${evType}`);
    }

    const seq = this.recordEvent(event);
    const set = this.clients.get(executionId);
    if (!set || set.size === 0) {
      return;
    }
    for (const client of set) {
      this.writeToClient(client, seq, event);
    }
  }

  /**
   * Emit to all registered clients (useful for global events).
   */
  public emitToAll(wire: SessionWireEvent): void {
    const event = stamped(wire);
    // Record event once (not per client)
    const seq = this.recordEvent(event);
    for (const [, set] of this.clients) {
      for (const client of set) {
        this.writeToClient(client, seq, event);
      }
    }
  }

  /** Write one framed SSE event; unregister the client on a broken pipe. */
  private writeToClient(client: SSEClient, seq: number, event: SessionWireEvent): void {
    if (client.replaying) {
      client.queue?.push({ seq, event });
      return;
    }
    // A broken connection does not make `write` throw: it returns false on a
    // destroyed socket. Both mean the client is gone.
    if (responseClosed(client.res)) {
      this.unregisterClient(client.executionId, client.res);
      return;
    }
    try {
      client.res.write(`id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`);
    } catch (error) {
      // Connection likely closed — unregister ONLY this client.
      console.log(`SSE connection closed for execution ${client.executionId}:`, error);
      this.unregisterClient(client.executionId, client.res);
    }
  }

  /**
   * Record an event in the history buffer and return its sequence id.
   * Token deltas get an id (the counter is monotone across ALL events)
   * but are not buffered — see class doc.
   */
  private recordEvent(event: SessionWireEvent): number {
    const seq = ++this.seq;
    const evType = (event as unknown as { type?: string })?.type;
    if (evType !== 'token' && evType !== 'reasoning_token') {
      this.keep({ seq, event });
      this.journal?.record({ seq, event });
    }
    // Invoke callback if set
    if (this.onEventCallback) {
      try {
        this.onEventCallback(event as InstrumentationEvent);
      } catch (err) {
        console.error('Error in onEvent callback:', err);
      }
    }
    return seq;
  }

  /**
   * Implement the Instrumentation interface.
   * This emits to all clients (use emitToClient for targeted delivery).
   */
  emit(event: InstrumentationEvent): void {
    // By default, broadcast to all clients
    this.emitToAll(event);
  }

  /**
   * Close all client connections and cleanup.
   */
  public closeAll(): void {
    for (const [, set] of this.clients) {
      for (const client of set) {
        try {
          client.res.end();
        } catch {
          // Ignore errors during cleanup
        }
      }
    }
    this.clients.clear();
  }
}
