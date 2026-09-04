import { ConsoleInstrumentation } from '../lib/ConsoleInstrumentation.js';
import { Instrumentation } from '../lib/instrumentation.js';

import { LLMAgent } from './LLMAgent.js';
import { LLMExecutor, Response } from './LLMExecutor.js';

export class ChatAgent extends LLMAgent {
  constructor(executor: LLMExecutor, name: string, instrumentation?: Instrumentation | null) { // Add optional instrumentation
    super(executor, name);
    if (instrumentation) {
      this.setInstrumentation(instrumentation);
    } else {
      this.setInstrumentation(new ConsoleInstrumentation()); // Default behavior
    }
  }

  public async execute(input: Record<string, unknown>): Promise<Response> {
    const message = input.message as string;
    return this.getExecutor().execute(message);
  }
}