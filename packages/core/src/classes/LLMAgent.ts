import type { Instrumentation } from '../lib/instrumentation.js';
import { InstrumentationEventType } from '../lib/instrumentation.js';

import type { LLMExecutor, Message, Response } from './LLMExecutor.js';

export type RateLimits = {
  perSecond?: number,
  perMinute?: number,
  perHour?: number,
  perDay?: number,
  gracePeriod?: number,
  repeatOnRateLimit?: number,
}

export abstract class LLMAgent {
  private executor: LLMExecutor;
  private rateLimit: RateLimits = {};
  private executionTimes: number[] = [];
  protected instrumentation: Instrumentation | null = null;
  protected name: string;

  constructor(executor: LLMExecutor, name: string) {
    this.executor = executor;
    this.name = name;
    executor.setAutoPerformTool(true);
  }

  getExecutor(): LLMExecutor {
    return this.executor;
  }

  reset() {
    this.executor.clearMessages();
    this.instrumentation?.emit({ type: InstrumentationEventType.AgentReset, data: {}, emitter: this.name });
  }

  limits(rateLimit: RateLimits) {
    this.rateLimit = rateLimit;
  }

  setInstrumentation(instrumentation: Instrumentation | null): void {
    this.instrumentation = instrumentation;
    this.executor.setInstrumentation(instrumentation); // Pass down to executor
  }

  abstract execute(input: Record<string, unknown>): Promise<Response>;

  /** Wait until fewer than `limit` executions fall within the last `windowMs` (plus the grace period). */
  private async waitForWindow(windowMs: number, limit: number | undefined): Promise<void> {
    if (!limit) return;
    const now = Date.now();
    const gracePeriod = this.rateLimit.gracePeriod ?? 0;
    const inWindow = this.executionTimes.filter(time => time > now - windowMs - gracePeriod).length;
    if (inWindow < limit) return;
    const waitTime = windowMs - (now - this.executionTimes[this.executionTimes.length - limit]) + gracePeriod;
    await new Promise(resolve => setTimeout(resolve, waitTime));
  }

  async performUntilTrue(
    promptgen: ((messages: Message[]) => string) | string,
    test: (response: string) => boolean,
    repeats?: number
  ): Promise<string | null> {
    let executionCount = 0;
    let lastResponseContent: string | null = null;

    this.instrumentation?.emit({
      type: InstrumentationEventType.AgentStart,
      data: {
        type: "performUntilTrue",
      }, 
      emitter: this.name
    });
    while (!test(lastResponseContent ?? '')) {
      const prompt = (typeof promptgen === 'string') ? promptgen : promptgen(this.executor.getMessages());
      if (repeats !== undefined && executionCount >= repeats) {
        return null;
      }
      await this.waitForWindow(1000, this.rateLimit.perSecond);
      await this.waitForWindow(60_000, this.rateLimit.perMinute);
      await this.waitForWindow(3_600_000, this.rateLimit.perHour);
      await this.waitForWindow(86_400_000, this.rateLimit.perDay);

      const maxAttempts = this.rateLimit.repeatOnRateLimit ?? 1;
      let response : Response | null = null;
      let attemptNo = 0;
      while (attemptNo < maxAttempts) {
        try {
          response = await this.executor.execute(prompt);
          this.instrumentation?.emit({
            type: InstrumentationEventType.AgentProgress,
            data: { attemptAnswer: response.content, attempt: attemptNo + 1 },
            emitter: this.name,
          });
          break;
        } catch (error) {
          this.instrumentation?.emit({
            type: InstrumentationEventType.PromptExecutionError,
            data: { error: error instanceof Error ? error.message : String(error), attempt: attemptNo + 1 },
            emitter: this.name,
          });
          attemptNo++;
          if (attemptNo >= maxAttempts) throw error;
          await new Promise(resolve => setTimeout(resolve, 1000)); // wait 1 second before retrying
        }
      }
      this.executionTimes.push(Date.now());
      // Only the longest window's executions matter.
      const oldest = Date.now() - 86_400_000 - (this.rateLimit.gracePeriod ?? 0);
      while (this.executionTimes.length > 0 && this.executionTimes[0] < oldest) this.executionTimes.shift();
      lastResponseContent = response?.content ?? null; // Update with content from the current execution

      // Test condition using the content from the current execution
      if (test(lastResponseContent || "")) {
        this.instrumentation?.emit({ type: InstrumentationEventType.AgentResponse, data: { response: lastResponseContent }, emitter: this.name });
        return lastResponseContent;
      }
      executionCount++;
    }
    // If the loop was exited due to the check at the beginning (test(lastResponseContent || "") was true),
    // lastResponseContent holds the content from the iteration that satisfied the condition.
    return lastResponseContent;
  }
}