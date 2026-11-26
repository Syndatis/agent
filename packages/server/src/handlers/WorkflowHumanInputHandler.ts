import type { HitlCachedResponse, HumanInputHandler } from '@syndatis-agent/core/agents/StateBasedAgentFactory';

type InputOption = {
  name: string;
  label: string;
  description?: string;
  requiredParams?: Array<{ name: string; type: string; label: string; required?: boolean }>;
};

type InputResult = { option: string; params?: Record<string, unknown> };

export interface PendingHumanInput {
  executionId: string;
  prompt: string;
  options: InputOption[];
  timeout?: number;
  defaultOption?: string;
  cachedResponses?: HitlCachedResponse[];
  resolve: (result: InputResult) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

/** Where a request for input or a notification is sent: the viewers of one run. */
export interface HumanInputSink {
  emitToRun(executionId: string, event: { type: string; data: Record<string, unknown> }): void;
}

/**
 * Human input for server-side workflow runs. A request pauses the run until
 * the user answers through the input route (or the timeout passes).
 *
 * Every request belongs to one run: each run's agent gets its own
 * {@link forExecution} handler, with the run's id closed over. One handler
 * shared by every run filed each request under whichever run started last.
 */
export class WorkflowHumanInputHandler {
  private pendingInput: Map<string, PendingHumanInput> = new Map();

  constructor(private readonly sink: HumanInputSink) {}

  /** The handler a run's agent (and the child agents it spawns) asks through. */
  forExecution(executionId: string): HumanInputHandler {
    return {
      requestInput: (prompt, options, timeout, defaultOption, cachedResponses) =>
        this.requestInput(executionId, prompt, options, timeout, defaultOption, cachedResponses),
      notify: (channel, message) => this.notify(executionId, channel, message),
    };
  }

  /**
   * Ask the user. Resolves when they answer through `resolveInput`, or with
   * `defaultOption` when the timeout passes. A request still open for the
   * same run is rejected rather than replaced, so its caller never waits on
   * an answer that can no longer arrive.
   */
  requestInput(
    executionId: string,
    prompt: string,
    options: InputOption[],
    timeout?: number,
    defaultOption?: string,
    cachedResponses?: HitlCachedResponse[],
  ): Promise<InputResult> {
    return new Promise((resolve, reject) => {
      this.settle(executionId, (earlier) => earlier.reject(new Error('A newer input request for this run replaced this one.')));

      const pending: PendingHumanInput = {
        executionId,
        prompt,
        options,
        timeout,
        defaultOption,
        cachedResponses,
        resolve,
        reject,
      };
      if (timeout) {
        pending.timer = setTimeout(() => {
          if (this.pendingInput.get(executionId) !== pending) return;
          this.pendingInput.delete(executionId);
          if (defaultOption) resolve({ option: defaultOption });
          else reject(new Error('Human input timeout'));
        }, timeout * 1000);
      }
      this.pendingInput.set(executionId, pending);

      // `cachedResponses` lets the UI offer the answers given last time as a
      // picker that pre-fills the form; the answer still comes through the
      // input route.
      this.sink.emitToRun(executionId, {
        type: 'human_input_required',
        data: {
          prompt,
          options,
          executionId,
          cachedResponses: cachedResponses ?? [],
        },
      });
    });
  }

  /** Answer a run's open request. False when it has none. */
  resolveInput(executionId: string, result: InputResult): boolean {
    return this.settle(executionId, (pending) => pending.resolve(result));
  }

  /** Fail a run's open request. False when it has none. */
  rejectInput(executionId: string, error: Error): boolean {
    return this.settle(executionId, (pending) => pending.reject(error));
  }

  hasPendingInput(executionId: string): boolean {
    return this.pendingInput.has(executionId);
  }

  getPendingInput(executionId: string): PendingHumanInput | undefined {
    return this.pendingInput.get(executionId);
  }

  /** Release a run's open request when the run ends or is stopped. */
  cancelAllForExecution(executionId: string): void {
    this.rejectInput(executionId, new Error('Workflow execution ended'));
  }

  async notify(executionId: string, channel: string, message: string): Promise<void> {
    this.sink.emitToRun(executionId, {
      type: 'notification',
      data: { channel, message },
    });
  }

  private settle(executionId: string, finish: (pending: PendingHumanInput) => void): boolean {
    const pending = this.pendingInput.get(executionId);
    if (!pending) return false;
    if (pending.timer) clearTimeout(pending.timer);
    this.pendingInput.delete(executionId);
    finish(pending);
    return true;
  }
}
