import StateMachineAgent from '../../src/agents/StateMachineAgent';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';

// Mock executor that returns predetermined responses
class MockStuckExecutor extends BaseLLMExecutor {
  private responses: string[];
  private responseIndex: number = 0;
  private toolCalls: boolean;
  /** Every prompt the agent dispatched, in order — lets a test assert
   * that a recovery nudge was actually delivered. */
  public readonly prompts: string[] = [];

  constructor(responses: string[], toolCalls: boolean = false) {
    super();
    this.responses = responses;
    this.toolCalls = toolCalls;
  }

  async execute(prompt: string): Promise<Response> {
    this.prompts.push(prompt);
    const response = this.responses[this.responseIndex % this.responses.length];
    this.responseIndex++;
    return {
      content: response,
      tool_calls: this.toolCalls ? [{ name: 'test_tool', arguments: {} }] : undefined,
    };
  }
}

// Executor whose reply is computed per-turn from the prompt, so a test
// can change behaviour the moment it sees the recovery nudge.
class ScriptedExecutor extends BaseLLMExecutor {
  public readonly prompts: string[] = [];
  private turn = 0;
  constructor(private readonly fn: (prompt: string, turn: number) => Response) {
    super();
  }
  async execute(prompt: string): Promise<Response> {
    this.prompts.push(prompt);
    return this.fn(prompt, this.turn++);
  }
}

// Executor that always fails, for exercising the error-summary path.
class ThrowingExecutor extends BaseLLMExecutor {
  constructor(private readonly message: string) {
    super();
  }
  async execute(): Promise<Response> {
    throw new Error(this.message);
  }
}

const RECOVERY_MARKER = '[RECOVERY]';

describe('StateMachineAgent - Stuck Detection', () => {
  const loopState = [
    {
      name: 'loop',
      description: 'Looping state',
      type: 'llm' as const,
      prompt: 'Keep responding',
      tools: [],
      transitions: [{ name: 'loop', target: 'loop' }],
    },
  ];

  test('aborts only after recovery nudges are exhausted, not on first detection', async () => {
    const executor = new MockStuckExecutor(['Same response', 'Same response', 'Same response'], false);
    // maxIterations high enough to spend both recovery attempts (≈9 turns)
    // and still reach the final abort.
    const agent = new StateMachineAgent(loopState, 'loop', 20, [], executor, 'TestAgent');

    await expect(agent.execute()).rejects.toThrow(
      /Stuck detection triggered: The last 3 LLM responses are identical and contain no tool calls/
    );

    // Recovery was attempted before giving up: the model was nudged twice
    // (MAX_STUCK_RECOVERIES) before the run was finally aborted.
    const nudges = executor.prompts.filter(p => p.includes(RECOVERY_MARKER));
    expect(nudges.length).toBe(2);
  });

  test('a single stuck episode does NOT abort the workflow (it is nudged instead)', async () => {
    // Only enough iterations to reach the first detection + one nudged
    // turn. The old behaviour threw here; the new behaviour must not.
    const executor = new MockStuckExecutor(['Same response'], false);
    const agent = new StateMachineAgent(loopState, 'loop', 5, [], executor, 'TestAgent');

    await expect(agent.execute()).rejects.toThrow(/maxIterations/);
    expect(executor.prompts.some(p => p.includes(RECOVERY_MARKER))).toBe(true);
  });

  test('the recovery nudge calls out tool calls written as text', async () => {
    const executor = new ScriptedExecutor(() => ({
      // The exact failure from the field: the tool call is emitted as XML
      // text instead of issued through the tool interface, so content is
      // empty and no tool runs.
      content: '',
      thinking: '<tool_call><function=fs_search><parameter=path>/x</parameter></function></tool_call>',
      tool_calls: undefined,
    }));
    const agent = new StateMachineAgent(loopState, 'loop', 5, [], executor, 'TestAgent');

    await expect(agent.execute()).rejects.toThrow(/maxIterations/);

    const nudge = executor.prompts.find(p => p.includes(RECOVERY_MARKER));
    expect(nudge).toBeDefined();
    expect(nudge!.toLowerCase()).toContain('never executed');
    // It should also remind the model of its escape route out of the
    // state by enumerating the state's transition tools (named 'loop' here).
    expect(nudge).toContain('transition tools');
    expect(nudge).toMatch(/-\s+loop:/);
  });

  test('recovers without aborting when the model makes progress after a nudge', async () => {
    // Empty replies until the model is nudged; from then on it issues a
    // real tool call. That is progress, so the run must NOT abort.
    let recovered = false;
    const executor = new ScriptedExecutor((prompt) => {
      if (prompt.includes(RECOVERY_MARKER)) recovered = true;
      return recovered
        ? { content: 'now working', tool_calls: [{ name: 'test_tool', arguments: {} }] }
        : { content: '', tool_calls: undefined };
    });
    const agent = new StateMachineAgent(loopState, 'loop', 10, [], executor, 'TestAgent');

    await expect(agent.execute()).rejects.toThrow(/maxIterations/);
    // Exactly one recovery nudge was needed; the budget was not exhausted.
    expect(executor.prompts.filter(p => p.includes(RECOVERY_MARKER)).length).toBe(1);
  });

  test('should not throw when responses are identical but include tool calls', async () => {
    const states = [
      {
        name: 'loop',
        description: 'Looping state',
        type: 'llm' as const,
        prompt: 'Keep responding',
        tools: [],
        transitions: [{ name: 'loop', target: 'loop' }],
      },
    ];

    const executor = new MockStuckExecutor(
      ['Same response with tool', 'Same response with tool', 'Same response with tool'],
      true
    );
    const agent = new StateMachineAgent(states, 'loop', 10, [], executor, 'TestAgent');

    await expect(agent.execute()).rejects.toThrow(/maxIterations/);
  });

  test('should not throw when responses are different', async () => {
    const states = [
      {
        name: 'loop',
        description: 'Looping state',
        type: 'llm' as const,
        prompt: 'Keep responding',
        tools: [],
        transitions: [{ name: 'loop', target: 'loop' }],
      },
    ];

    const executor = new MockStuckExecutor(['Response 1', 'Response 2', 'Response 3'], false);
    const agent = new StateMachineAgent(states, 'loop', 10, [], executor, 'TestAgent');

    await expect(agent.execute()).rejects.toThrow(/maxIterations/);
  });

  test('should not throw until 3 identical responses are accumulated', async () => {
    const states = [
      {
        name: 'loop',
        description: 'Looping state',
        type: 'llm' as const,
        prompt: 'Keep responding',
        tools: [],
        transitions: [{ name: 'loop', target: 'loop' }],
      },
    ];

    // Only 2 identical responses, then different
    const executor = new MockStuckExecutor(['Same', 'Same', 'Different'], false);
    const agent = new StateMachineAgent(states, 'loop', 10, [], executor, 'TestAgent');

    await expect(agent.execute()).rejects.toThrow(/maxIterations/);
  });

  test('should reset history when state transitions break the pattern', async () => {
    const states = [
      {
        name: 'start',
        description: 'Start state',
        type: 'llm' as const,
        prompt: 'Start',
        tools: [],
        transitions: [{ name: 'go', target: 'middle' }],
      },
      {
        name: 'middle',
        description: 'Middle state',
        type: 'llm' as const,
        prompt: 'Middle',
        tools: [],
        transitions: [{ name: 'end', target: 'end' }],
      },
      {
        name: 'end',
        description: 'End state',
        type: 'auto' as const,
        transitions: [],
        tools: [],
      },
    ];

    // First two responses in start state are same, then transition, then one more same in middle
    const responses = ['Same', 'Same', 'Same'];
    const executor: MockStuckExecutor = new MockStuckExecutor(responses, false);
    const agent = new StateMachineAgent(states, 'start', 10, [], executor, 'TestAgent');

    // Should not throw because we only get 2 same in start, then transition, then 1 same in middle
    await agent.execute();
    expect(agent.getCurrentState()).toBe('end');
  });

  test('should include errorSummary in final output when errors occur', async () => {
    const states = [
      {
        name: 'start',
        description: 'Start state',
        type: 'llm' as const,
        prompt: 'Start',
        tools: [],
        transitions: [{ name: 'go', target: 'end' }],
      },
      {
        name: 'end',
        description: 'End state',
        type: 'auto' as const,
        transitions: [],
        tools: [],
      },
    ];

    // Drive a REAL failure rather than assigning to the agent's private
    // `_error`: a turn that completes successfully deliberately clears that
    // field (so a recovered transient can't trip the next state's error
    // transition), which would wipe anything a test poked in beforehand.
    const executor = new ThrowingExecutor('MCP server is not running');
    const agent = new StateMachineAgent(states, 'start', 10, [], executor, 'TestAgent');

    const result = await agent.execute();
    const output = JSON.parse(result.content);
    expect(output.errorSummary).toContain('MCP server is not running');
  });

  test('should append error to summaryText if both exist', async () => {
    const states = [
      {
        name: 'start',
        description: 'Start state',
        type: 'llm' as const,
        prompt: 'Start',
        tools: [],
        transitions: [{ name: 'go', target: 'end' }],
      },
      {
        name: 'end',
        description: 'End state',
        type: 'auto' as const,
        transitions: [],
        tools: [],
      },
    ];

    const executor = new ThrowingExecutor('Failed to submit document: Server timeout');
    const agent = new StateMachineAgent(states, 'start', 10, [], executor, 'TestAgent');
    agent.getStateParameters().set('summaryText', 'We created a travel request.');

    const result = await agent.execute();
    const summary = String(JSON.parse(result.content).summaryText);

    // The work that did succeed is preserved; the failure is appended to it
    // rather than replacing it.
    expect(summary).toContain('We created a travel request');
    expect(summary).toContain('Failed to submit document');
  });

  test('reports a connection failure as an error rather than a summary', async () => {
    // A message the connection classifier recognises takes the
    // WorkflowConnectionError path instead: the run aborts outright, so the
    // caller sees a rejection rather than a summarised result.
    const states = [
      {
        name: 'start',
        description: 'Start state',
        type: 'llm' as const,
        prompt: 'Start',
        tools: [],
        transitions: [{ name: 'go', target: 'end' }],
      },
      {
        name: 'end',
        description: 'End state',
        type: 'auto' as const,
        transitions: [],
        tools: [],
      },
    ];

    const executor = new ThrowingExecutor('Connection refused');
    const agent = new StateMachineAgent(states, 'start', 10, [], executor, 'TestAgent');

    await expect(agent.execute()).rejects.toThrow(/Connection refused/);
  });
});
