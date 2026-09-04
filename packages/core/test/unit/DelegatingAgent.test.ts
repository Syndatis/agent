import { describe, expect, test, vi } from 'vitest';

import DelegatingAgent from '../../src/agents/DelegatingAgent.js';
import type { Tool } from '../../src/classes/LLMExecutor.js';

class FakeExecutor {
  tools: Tool[] = [];
  prompts: string[] = [];
  systemPrompt = '';

  constructor(private readonly executeImpl: (prompt: string, tools: Tool[]) => Promise<{ content: string }>) {}

  setName(): void {}
  setAutoPerformTool(): void {}
  setInstrumentation(): void {}
  addTool(tool: Tool): void { this.tools.push(tool); }
  setSystemPrompt(prompt: string): void { this.systemPrompt = prompt; }
  async execute(prompt: string): Promise<{ content: string }> {
    this.prompts.push(prompt);
    return this.executeImpl(prompt, this.tools);
  }
}

describe('DelegatingAgent', () => {
  test('rejects an invocation with no query before calling either model', async () => {
    const execute = vi.fn(async () => ({ content: 'unused' }));
    const supervisor = new FakeExecutor(execute);
    const delegate = new FakeExecutor(execute);
    const agent = new DelegatingAgent(supervisor as any, delegate as any);

    await expect(agent.execute({})).resolves.toEqual({
      success: false,
      content: 'No query provided in the input.',
    });
    expect(execute).not.toHaveBeenCalled();
  });

  test('returns the supervisor finish result without leaking review text', async () => {
    const delegate = new FakeExecutor(async () => ({ content: 'raw researched answer' }));
    const supervisor = new FakeExecutor(async (_prompt, tools) => {
      const finish = tools.find((tool) => tool.name === 'finish');
      await finish!.executor({ result: 'Clean final answer' });
      return { content: 'internal review complete' };
    });
    const agent = new DelegatingAgent(supervisor as any, delegate as any, 'Be concise.');

    await expect(agent.execute({ instruction: 'Research this' })).resolves.toEqual({
      success: true,
      content: 'Clean final answer',
    });
    expect(supervisor.systemPrompt).toContain('Be concise.');
    expect(delegate.prompts).toEqual(['Research this']);
  });
});
