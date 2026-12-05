/**
 * Messages a busy session accepted: queued until it comes to rest, or
 * steered into the running turn. Native chats deliver them themselves
 * (ChatSession: a steer rides the next tool result); Claude Code and Codex
 * get them through their own mechanisms (CodingSession). Either way the
 * session keeps the list here, so clients see what is waiting
 * (`message_queued` / `message_unqueued`), the replay can name it, and a
 * delivered message enters the transcript once, where it was delivered.
 */
import { randomUUID } from 'node:crypto';

import type { DeliveryMode, QueuedMessage, SessionAttachment } from '@syndatis-agent/session-view';

import type { SessionEvent } from './types.js';

export type { DeliveryMode, QueuedMessage } from '@syndatis-agent/session-view';

export function isDeliveryMode(value: unknown): value is DeliveryMode {
  return value === 'queue' || value === 'steer';
}

/**
 * Who a delivery came from. `session` is set only by the server's own
 * messaging service, never from a request body (see sessionsRoutes).
 */
export type DeliveryOrigin = 'user' | 'reflection' | 'session';

/** What a message sent to a busy session asks for, read from the route's `options`. */
export interface DeliveryRequest {
  mode: DeliveryMode;
  from?: DeliveryOrigin;
  /** The sending session, when `from` is `'session'`. */
  fromSessionId?: string;
  /** How many session-to-session sends it took to arrive. */
  hops?: number;
}

export function deliveryRequestOf(options: Record<string, unknown> | undefined): DeliveryRequest | undefined {
  if (!options || !isDeliveryMode(options.delivery)) return undefined;
  if (options.from === 'reflection') return { mode: options.delivery, from: 'reflection' };
  // A session origin is believed only when it names its sender and the count.
  if (options.from === 'session' && typeof options.fromSessionId === 'string' && options.fromSessionId
    && typeof options.hops === 'number') {
    return { mode: options.delivery, from: 'session', fromSessionId: options.fromSessionId, hops: options.hops };
  }
  return { mode: options.delivery };
}

export interface PendingDelivery extends QueuedMessage {
  files?: SessionAttachment[];
}

/** Why a message left the queue without being delivered. */
type UnqueueReason = 'cancelled' | 'stopped' | 'failed';

export class DeliveryQueue {
  private items: PendingDelivery[] = [];

  constructor(private readonly emit: (event: SessionEvent) => void) {}

  get size(): number {
    return this.items.length;
  }

  /** What clients are shown: everything waiting, oldest first, without the files. */
  list(): QueuedMessage[] {
    return this.items.map(({ files: _files, ...item }) => item);
  }

  add(content: string, mode: DeliveryMode, options: {
    from?: DeliveryOrigin; fromSessionId?: string; hops?: number;
    files?: SessionAttachment[]; cancellable?: boolean;
  } = {}): PendingDelivery {
    const item: PendingDelivery = {
      id: `q_${randomUUID().slice(0, 12)}`,
      content, mode, at: new Date().toISOString(),
      ...(options.from === 'reflection' ? { from: 'reflection' as const } : {}),
      ...(options.from === 'session' && options.fromSessionId
        ? { from: 'session' as const, fromSessionId: options.fromSessionId, ...(options.hops ? { hops: options.hops } : {}) }
        : {}),
      ...(options.files?.length ? { files: options.files, attachments: options.files.length } : {}),
      ...(options.cancellable === false ? { cancellable: false } : {}),
    };
    this.items.push(item);
    this.announce(item);
    return item;
  }

  get(id: string): PendingDelivery | undefined {
    return this.items.find((item) => item.id === id);
  }

  /** Change how a waiting message goes: a steer the turn ended before carrying becomes a queued one. */
  setMode(id: string, mode: DeliveryMode): void {
    const item = this.get(id);
    if (!item || item.mode === mode) return;
    item.mode = mode;
    this.announce(item);
  }

  /** The oldest message waiting to start a turn of its own. */
  nextQueued(): PendingDelivery | undefined {
    return this.items.find((item) => item.mode === 'queue');
  }

  /**
   * Take a message out as it is delivered, and the `message_user` data that
   * records it in the transcript.
   */
  take(id: string): PendingDelivery | undefined {
    const index = this.items.findIndex((item) => item.id === id);
    if (index === -1) return undefined;
    return this.items.splice(index, 1)[0];
  }

  /** Take a message out without delivering it. */
  remove(id: string, reason: UnqueueReason, error?: string): boolean {
    const item = this.take(id);
    if (!item) return false;
    this.emit({ type: 'message_unqueued', data: { id, reason, content: item.content, ...(error ? { error } : {}) } });
    return true;
  }

  /** Hand everything back (the session was stopped, or closed). */
  clear(reason: UnqueueReason): PendingDelivery[] {
    const all = [...this.items];
    for (const item of all) this.remove(item.id, reason);
    return all;
  }

  private announce(item: PendingDelivery): void {
    const { files: _files, ...shown } = item;
    this.emit({ type: 'message_queued', data: shown as unknown as Record<string, unknown> });
  }
}

/** How a reflection chat's message is introduced to the agent; the transcript keeps the text as sent. */
export const REFLECTION_NOTE = '[A note from a reflection chat the user opened on this conversation]';

/** How another session's message is introduced to the agent; the transcript keeps the text as sent. */
export function sessionMessageNote(fromSessionId: string): string {
  return `[A message from another session, id ${fromSessionId}. It sees your reply only if you send one with `
    + `session_send_message to "${fromSessionId}"; the user did not write this.]`;
}

/** What a delivered message's transcript record says of where it came from: its queue entry, and a reflection's origin. */
export function deliveryMarks(delivered: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!delivered) return {};
  return {
    ...(delivered.queueId ? { queueId: delivered.queueId, delivery: delivered.delivery } : {}),
    ...(delivered.from ? { from: delivered.from } : {}),
    ...(delivered.fromSessionId ? { fromSessionId: delivered.fromSessionId } : {}),
    ...(typeof delivered.hops === 'number' ? { hops: delivered.hops } : {}),
  };
}

/** The transcript record of a message delivered from the queue. */
export function deliveredMessage(item: PendingDelivery, mode: DeliveryMode = item.mode): Record<string, unknown> {
  return {
    content: item.content, timestamp: new Date().toISOString(), queueId: item.id, delivery: mode,
    ...(item.from === 'reflection' ? { from: 'reflection' } : {}),
    ...(item.from === 'session' && item.fromSessionId
      ? { from: 'session', fromSessionId: item.fromSessionId, ...(item.hops ? { hops: item.hops } : {}) }
      : {}),
  };
}
