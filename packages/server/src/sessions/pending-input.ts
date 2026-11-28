/**
 * The one question a chat puts to the user and waits on (a repository-skill
 * review, a CLI's permission prompt or question): `human_input_required` goes
 * out and the session reads `waiting-input` until the question is answered or
 * withdrawn; then `human_input_received`, and it is `running` again.
 * ChatSession and CodingSession share it; CodingSession asks its questions
 * one at a time on top of it.
 */
import type { HumanInputOption } from '@syndatis-agent/session-view';

import type { SessionEvent, SessionStatus } from './types.js';

export interface PendingInputHost {
  /** The session's id, which the question carries as its `executionId`. */
  readonly id: string;
  touch(status: SessionStatus): void;
  emit(event: SessionEvent): void;
  /** The question is out; `withdraw` takes back this one. */
  onAsked?(withdraw: () => void): void;
  /** After `human_input_received` went out. */
  onAnswered?(): void;
}

export type InputAnswer = (option: string, params?: Record<string, unknown>) => string | undefined;

export class PendingInput {
  private current?: { event: SessionEvent; settle: (option: string | null) => void; valid: Set<string>; answer?: InputAnswer };

  constructor(private readonly host: PendingInputHost) {}

  /** The open question's event, for a client that connects while it waits. */
  get event(): SessionEvent | undefined {
    return this.current?.event;
  }

  /** Ask and wait: the chosen option's name, or null when withdrawn (`cancel`, or `signal` aborted). */
  ask(prompt: string, options: HumanInputOption[], signal?: AbortSignal, answer?: InputAnswer): Promise<string | null> {
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      let done = false;
      const settle = (option: string | null) => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', abort);
        this.current = undefined;
        this.host.touch('running');
        this.host.emit({ type: 'human_input_received', data: {} });
        this.host.onAnswered?.();
        resolve(option);
      };
      const abort = () => settle(null);
      const event: SessionEvent = { type: 'human_input_required', data: { executionId: this.host.id, prompt, options } };
      this.current = { event, settle, valid: new Set(options.map((o) => o.name)), answer };
      signal?.addEventListener('abort', abort, { once: true });
      this.host.touch('waiting-input');
      this.host.emit(event);
      this.host.onAsked?.(() => settle(null));
    });
  }

  /** Answer the open question; false when none is open or `option` is not one of its choices. */
  provide(option: string, params?: Record<string, unknown>): boolean {
    const current = this.current;
    if (!current || !current.valid.has(option)) return false;
    const answer = current.answer ? current.answer(option, params) : option;
    if (answer === undefined) return false;
    current.settle(answer);
    return true;
  }

  /** Withdraw the open question, if any. */
  cancel(): void {
    this.current?.settle(null);
  }
}
