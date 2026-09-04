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
      if (this.rateLimit.perSecond) {
        const now = new Date().getTime();
        const gracePeriod = this.rateLimit.gracePeriod ?? 0;
        const oneSecondAgo = now - 1000 - gracePeriod;
        const executionsInLastSecond = this.executionTimes.filter(time => time > oneSecondAgo).length;
        if (executionsInLastSecond >= this.rateLimit.perSecond) {
          const waitTime = 1000 - (now - this.executionTimes[this.executionTimes.length - this.rateLimit.perSecond]) + gracePeriod;
          await new Promise(resolve => setTimeout(resolve, waitTime));
        }
      }
      if (this.rateLimit.perMinute) {
        const now = new Date().getTime();
        const gracePeriod = this.rateLimit.gracePeriod ?? 0;
        const oneMinuteAgo = now - 60000 - gracePeriod;
        const executionsInLastMinute = this.executionTimes.filter(time => time > oneMinuteAgo).length;
        if (executionsInLastMinute >= this.rateLimit.perMinute) {
          const waitTime = 60000 - (now - this.executionTimes[this.executionTimes.length - this.rateLimit.perMinute]) + gracePeriod;
          await new Promise(resolve => setTimeout(resolve, waitTime));
        }
      }
      if (this.rateLimit.perHour) {
        const now = new Date().getTime();
        const gracePeriod = this.rateLimit.gracePeriod ?? 0;
        const oneHourAgo = now - 3600000 - gracePeriod;
        const executionsInLastHour = this.executionTimes.filter(time => time > oneHourAgo).length;
        if (executionsInLastHour >= this.rateLimit.perHour) {
          const waitTime = 3600000 - (now - this.executionTimes[this.executionTimes.length - this.rateLimit.perHour]) + gracePeriod;
          await new Promise(resolve => setTimeout(resolve, waitTime));
        }
      }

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
          if (attemptNo >= maxAttempts) {
            throw error;
          } else {
            attemptNo++;
            await new Promise(resolve => setTimeout(resolve, 1000)); // wait 1 second before retrying
          }
        }
      }
      this.executionTimes.push(new Date().getTime());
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