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
  private current?: {
    event: SessionEvent;
    settle: (answer: string | string[] | null) => void;
    valid: Set<string>;
    /** The option names as listed, which a several-choice answer keeps the order of. */
    order: string[];
    answer?: InputAnswer;
    multiple: boolean;
  };

  constructor(private readonly host: PendingInputHost) {}

  /** The open question's event, for a client that connects while it waits. */
  get event(): SessionEvent | undefined {
    return this.current?.event;
  }

  /** Ask and wait: the chosen option's name, or null when withdrawn (`cancel`, or `signal` aborted). */
  ask(prompt: string, options: HumanInputOption[], signal?: AbortSignal, answer?: InputAnswer): Promise<string | null> {
    return this.open(prompt, options, signal, answer, false) as Promise<string | null>;
  }

  /**
   * Ask a question that takes any number of the options, at least one: the
   * chosen names in the order the options are listed, or null when withdrawn.
   * The event says `multiple`, so a client shows checkboxes.
   */
  askMany(prompt: string, options: HumanInputOption[], signal?: AbortSignal): Promise<string[] | null> {
    return this.open(prompt, options, signal, undefined, true) as Promise<string[] | null>;
  }

  private open(
    prompt: string, options: HumanInputOption[], signal: AbortSignal | undefined, answer: InputAnswer | undefined, multiple: boolean,
  ): Promise<string | string[] | null> {
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      let done = false;
      const settle = (result: string | string[] | null) => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', abort);
        this.current = undefined;
        this.host.touch('running');
        this.host.emit({ type: 'human_input_received', data: {} });
        this.host.onAnswered?.();
        resolve(result);
      };
      const abort = () => settle(null);
      const event: SessionEvent = {
        type: 'human_input_required',
        data: { executionId: this.host.id, prompt, options, ...(multiple ? { multiple: true } : {}) },
      };
      this.current = { event, settle, valid: new Set(options.map((o) => o.name)), order: options.map((o) => o.name), answer, multiple };
      signal?.addEventListener('abort', abort, { once: true });
      this.host.touch('waiting-input');
      this.host.emit(event);
      this.host.onAsked?.(() => settle(null));
    });
  }

  /**
   * Answer the open question; false when none is open or `option` is not one of
   * its choices. A client that does not know several-choice questions answers
   * one with a single option, which counts as choosing only that one.
   */
  provide(option: string, params?: Record<string, unknown>): boolean {
    const current = this.current;
    if (!current || !current.valid.has(option)) return false;
    if (current.multiple) return this.provideMany([option]);
    const answer = current.answer ? current.answer(option, params) : option;
    if (answer === undefined) return false;
    current.settle(answer);
    return true;
  }

  /**
   * Answer the open question with several options. False when none is open, no
   * option is given, one is not a choice, or the question takes only one.
   */
  provideMany(options: string[]): boolean {
    const current = this.current;
    if (!current || options.length === 0 || !options.every((name) => current.valid.has(name))) return false;
    if (!current.multiple) return false;
    const chosen = new Set(options);
    current.settle(current.order.filter((name) => chosen.has(name)));
    return true;
  }

  /** Withdraw the open question, if any. */
  cancel(): void {
    this.current?.settle(null);
  }
}
