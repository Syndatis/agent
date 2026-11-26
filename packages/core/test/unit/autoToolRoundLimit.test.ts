import StateMachineAgent from '../../src/agents/StateMachineAgent';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import type { Response, StreamingChunk } from '../../src/classes/LLMExecutor';

class EndlessProvider extends BaseLLMExecutor {
  providerResponses = 0;
  toolExecutions = 0;

  protected async performExecute(): Promise<Response> {
    return this.followUpForever();
  }

  protected async performExecuteStreaming(
    _prompt: string,
    _chunkHandler: (chunk: StreamingChunk) => void,
  ): Promise<Response> {
    return this.followUpForever();
  }

  private async followUpForever(): Promise<Response> {
    this.providerResponses += 1;
    const toolCall = { id: `t-${this.providerResponses}`, name: 'work', arguments: {} };
    const limited = this.beginAutoToolRound([toolCall]);
    if (limited) return limited;
    await this.executeTool(toolCall);
    return this.followUpForever();
  }

  async registerToolResponse(): Promise<Response> {
    return { content: '' };
  }

  async toResponse(response: unknown): Promise<Response> {
    return response as Response;
  }
}

describe('automatic tool round budget', () => {
  it('terminates a provider that keeps issuing tool calls in one execute()', async () => {
    const executor = new EndlessProvider();
    executor.setAutoPerformTool(true);
    executor.setAutoToolRoundLimit(4);
    executor.addTool({
      name: 'work',
      parameters: [],
      executor: async () => {
        executor.toolExecutions += 1;
        return 'still working';
      },
    });

    const result = await executor.execute('go');

    expect(result.autoToolRoundLimitReached).toBe(true);
    expect(result.content).toMatch(/Stopped after 4 automatic tool round/);
    expect(executor.getAutoToolRoundState().count).toBe(4);
    expect(executor.toolExecutions).toBe(4);
    expect(executor.providerResponses).toBe(5);
    expect(executor.getMessages().at(-1)).toMatchObject({
      role: 'tool',
      tool_call_id: 't-5',
      content: expect.stringContaining('[AUTO_TOOL_LIMIT]'),
    });
  });

  it('still permits finalize after the work budget is exhausted', () => {
    const executor = new EndlessProvider();
    executor.restoreAutoToolRoundState({ limit: 4, count: 4 });
    const limited = (executor as any).beginAutoToolRound([
      { id: 'done', name: 'finalize', arguments: { report: 'done' } },
    ]);
    expect(limited).toBeNull();
  });

  it('snapshots and restores the exact limit and count', () => {
    const executor = new EndlessProvider();
    executor.restoreAutoToolRoundState({ limit: 40, count: 17 });

    expect(executor.getAutoToolRoundState()).toEqual({ limit: 40, count: 17 });

    executor.setAutoToolRoundLimit(2000);
    expect(executor.getAutoToolRoundState()).toEqual({ limit: 2000, count: 0 });

    executor.restoreAutoToolRoundState({ limit: 40, count: 17 });
    expect(executor.getAutoToolRoundState()).toEqual({ limit: 40, count: 17 });
  });

  it('terminates a workflow immediately when its own budget is exhausted', async () => {
    class LimitedExecutor extends BaseLLMExecutor {
      calls = 0;
      override async execute(): Promise<Response> {
        this.calls += 1;
        return {
          content: '[AUTO_TOOL_LIMIT] Stopped after 4 automatic tool round(s).',
          autoToolRoundLimitReached: true,
        };
      }
    }

    const executor = new LimitedExecutor();
    const agent = new StateMachineAgent([
      {
        name: 'prove',
        description: 'submit proof',
        type: 'llm',
        prompt: 'Call submit_proof',
        tools: [],
        transitions: [],
      },
    ], 'prove', 2000, [], executor, 'BudgetedWorkflow');

    await expect(agent.execute()).rejects.toThrow(
      /Automatic tool round limit reached in workflow state 'prove'/,
    );
    expect(executor.calls).toBe(1);
  });
});
