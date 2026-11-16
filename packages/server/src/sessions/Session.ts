import type { Instrumentation } from '@syndatis-agent/core/lib/instrumentation';

import type { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';

import type { SessionAttachment, SessionEvent, SessionMessage, SessionSnapshot, SessionStatus, SessionType } from './types.js';

/**
 * Per-token streaming events, excluded from transcripts.
 *
 * They are two orders of magnitude more numerous than everything else — a
 * single short turn produced 285 of them against 9 real records — and carry
 * nothing the assembled `message_assistant` does not. Transcripts exist to be
 * read and grepped after the fact; burying the tool calls and state
 * transitions under token spam defeats that.
 */
const STREAM_DELTA_EVENTS = new Set(['token', 'reasoning_token']);

/**
 * Abstract base for all session types. Subclasses own the executor /
 * workflow reference and implement sendMessage + provideInput; this
 * base tracks id/type/status and exposes the SSE instrumentation so
 * the route layer can attach clients uniformly.
 */
export abstract class Session {
  public readonly id: string;
  public readonly type: SessionType;
  public readonly createdAt: Date;
  public readonly sseInstrumentation: SSEStreamInstrumentation;

  protected _status: SessionStatus = 'idle';
  protected _updatedAt: Date;

  /**
   * Optional transcript sink. Mirrors every event that reaches the client
   * into the run's text log.
   *
   * The executor's own instrumentation only ever sees the TOP-LEVEL agent, so
   * a transcript built from that alone stops at the first delegation — a
   * subagent or sub-workflow could run for an hour and leave nothing behind
   * but the parent's single tool call. Those nested events reach the session
   * through `emit`, which is why the sink hangs here rather than on the
   * executor.
   */
  protected transcriptSink?: Instrumentation;

  constructor(id: string, type: SessionType, sseInstrumentation: SSEStreamInstrumentation) {
    this.id = id;
    this.type = type;
    this.sseInstrumentation = sseInstrumentation;
    this.createdAt = new Date();
    this._updatedAt = new Date();
  }

  get status(): SessionStatus {
    return this._status;
  }

  /**
   * Why a free-text message cannot be taken now, or null when it can: a turn
   * in flight or a pending question refuses it. Asked by the message route and
   * the coordinator's `workspace_send`.
   */
  messageRefusal(): string | null {
    return this.status === 'running' || this.status === 'waiting-input' ? 'Session is busy or awaiting input.' : null;
  }

  /** When it last did anything. */
  get lastActivityAt(): Date {
    return this._updatedAt;
  }

  /**
   * Nothing in flight: no turn, no pending question, no delegate running, no
   * save scheduled. Such a session can leave memory and be rebuilt from the
   * store when next used (SessionManager.unloadIdleSessions). Off unless a
   * session type opts in.
   */
  isQuiescent(): boolean {
    return false;
  }

  /** Save whatever is not saved yet, before the session leaves memory. */
  async flush(): Promise<void> {}

  protected touch(status?: SessionStatus): void {
    if (status) this._status = status;
    this._updatedAt = new Date();
  }

  /**
   * Record a transcript sink for this session. Safe to call with `undefined`
   * (logging disabled); safe to call before or after the session starts.
   */
  protected setTranscriptSink(sink: Instrumentation | undefined): void {
    this.transcriptSink = sink;
  }

  protected emit(event: SessionEvent): void {
    const stamped: SessionEvent = {
      ...event,
      timestamp: event.timestamp ?? new Date().toISOString(),
    };
    this.sseInstrumentation.emitToClient(this.id, stamped as unknown as never);
    if (this.transcriptSink && !STREAM_DELTA_EVENTS.has(stamped.type)) {
      try {
        // A failed transcript write must never cost the client its event.
        this.transcriptSink.emit({
          type: stamped.type as never,
          data: (stamped as { data?: unknown }).data as never,
        });
      } catch {
        /* the sink logs its own failures and self-silences */
      }
    }
  }

  abstract getSnapshot(): SessionSnapshot;

  /**
   * The session as a list shows it: the snapshot without `messages`. The
   * session list used to send every live session's whole history (13.5 MB
   * for seven sessions).
   */
  getHead(): SessionSnapshot {
    const { messages: _messages, ...head } = this.getSnapshot();
    return head;
  }

  /**
   * The last `limit` messages, for in-process readers: the snapshot no longer
   * carries them once the session has an event log.
   */
  recentMessages(_limit: number): SessionMessage[] {
    return [];
  }

  /** The text of the latest assistant message, if any. */
  lastAssistantText(): string | undefined {
    return undefined;
  }
  abstract sendMessage(
    content: string,
    attachments?: SessionAttachment[],
    options?: Record<string, unknown>,
  ): Promise<void>;
  abstract interrupt(reason?: string): void;
  abstract shutdown(): Promise<void>;

  /**
   * Provide a human-in-the-loop response. Default implementation is a
   * no-op that returns false — only WorkflowSession uses this.
   */
  provideInput(_option: string, _params?: Record<string, unknown>): boolean {
    return false;
  }
}

export class SessionConflictError extends Error {}
