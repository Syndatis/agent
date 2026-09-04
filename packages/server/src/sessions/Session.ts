import type { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';

import type { SessionEvent, SessionSnapshot, SessionStatus, SessionType } from './types.js';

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

  protected touch(status?: SessionStatus): void {
    if (status) this._status = status;
    this._updatedAt = new Date();
  }

  protected emit(event: SessionEvent): void {
    const stamped: SessionEvent = {
      ...event,
      timestamp: event.timestamp ?? new Date().toISOString(),
    };
    this.sseInstrumentation.emitToClient(this.id, stamped as unknown as never);
  }

  abstract getSnapshot(): SessionSnapshot;
  abstract sendMessage(content: string, options?: Record<string, unknown>): Promise<void>;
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
