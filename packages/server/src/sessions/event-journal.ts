/**
 * A session's events, written to the store as they happen.
 *
 * Every recorded event (bar the ephemeral ones: live errors, restart notices)
 * is appended to `session_events` in small batches, and the session's buffer
 * is told how far the store has it, so the buffer can drop old events without
 * losing them: memory holds a recent tail, the store the whole history, and a
 * client opening the session is replayed the older part from the store.
 *
 * Before this, the whole log was one JSON column, serialized again on every
 * save, and kept whole in memory to be serialized: the server ran out of heap.
 */
import type { BufferedEvent } from '../instrumentation/event-log.js';
import { isEphemeralEvent } from '../instrumentation/event-log.js';
import type { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';
import type { ChatHistoryStore } from '../services/ChatHistoryStore.js';

import type { OutlineFilter } from './replay-outline.js';

/** How long new events wait before they are written (they are batched). */
export const JOURNAL_FLUSH_MS = 500;

/**
 * What a session with a journal keeps in memory: the newest events, at most
 * this many and this many serialized bytes. The rest is in the store.
 */
export const SESSION_MEMORY_EVENTS = 5_000;
export const SESSION_MEMORY_BYTES = 16 * 1024 * 1024;

export interface EventJournalPort {
  /** A newly recorded event. */
  record(entry: BufferedEvent): void;
  /** Stored events with `afterSeq < seq < beforeSeq`, oldest first, at most `limit`; an outline leaves out collapsed runs' steps. */
  readOlder(afterSeq: number, beforeSeq: number, limit: number, outline?: OutlineFilter): Promise<BufferedEvent[]>;
}

export class EventJournal implements EventJournalPort {
  private pending: BufferedEvent[] = [];
  /** The highest seq recorded so far, ephemeral events included. */
  private recordedThrough = 0;
  private timer?: NodeJS.Timeout;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: ChatHistoryStore,
    private readonly sessionId: string,
    private readonly sse: SSEStreamInstrumentation,
    private readonly delayMs = JOURNAL_FLUSH_MS,
  ) {}

  record(entry: BufferedEvent): void {
    this.recordedThrough = Math.max(this.recordedThrough, entry.seq);
    if (!isEphemeralEvent(entry.event)) this.pending.push(entry);
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush().catch(() => {});
      }, this.delayMs);
      this.timer.unref?.();
    }
  }

  /**
   * Write what is pending. Writes are serialized; a failed one keeps its
   * events pending for the next flush (they stay in the buffer meanwhile,
   * since the buffer never drops what the store does not have).
   */
  flush(): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      const batch = this.pending;
      const through = this.recordedThrough;
      if (batch.length === 0) {
        this.sse.markPersisted(through);
        return;
      }
      this.pending = [];
      try {
        await this.store.appendEvents(this.sessionId, batch);
        this.sse.markPersisted(through);
      } catch (err) {
        this.pending = [...batch, ...this.pending];
        console.warn(`[EventJournal ${this.sessionId}] could not store ${batch.length} event(s):`, err);
        throw err;
      }
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }

  /** Store entries that were never recorded live (a log synthesized for a legacy chat). */
  async writeAll(entries: BufferedEvent[]): Promise<void> {
    for (const entry of entries) this.record(entry);
    await this.flush();
  }

  readOlder(afterSeq: number, beforeSeq: number, limit: number, outline?: OutlineFilter): Promise<BufferedEvent[]> {
    return this.store.readEvents(this.sessionId, { afterSeq, beforeSeq, limit, outline });
  }
}
