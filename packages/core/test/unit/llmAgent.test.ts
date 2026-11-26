import { describe, expect, it } from 'vitest';

import { LLMAgent } from '../../src/classes/LLMAgent.js';
import type { LLMExecutor, Response } from '../../src/classes/LLMExecutor.js';

class Agent extends LLMAgent {
  async execute(): Promise<Response> { return { content: '' }; }
}

describe('LLMAgent.performUntilTrue', () => {
  it('rethrows the error once its attempts are used up', async () => {
    let calls = 0;
    const executor = {
      setAutoPerformTool() {}, setInstrumentation() {}, getMessages: () => [],
      execute: async () => { calls++; throw new Error('401 invalid api key'); },
    } as unknown as LLMExecutor;
    const agent = new Agent(executor, 'a');
    await expect(agent.performUntilTrue('hi', (s) => s.includes('x'), 3)).rejects.toThrow('401 invalid api key');
    expect(calls).toBe(1);
  });
});
