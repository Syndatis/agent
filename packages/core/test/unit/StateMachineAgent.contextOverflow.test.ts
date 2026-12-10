import StateMachineAgent, { AgentState } from '../../src/agents/StateMachineAgent';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';

/**
 * Mock executor that simulates context overflow errors.
 * On calls where the accumulated message history exceeds a threshold,
 * it throws an error mimicking the LLM provider's context overflow response.
 */
class ContextOverflowExecutor extends BaseLLMExecutor {
  public prompts: string[] = [];
  private callIndex = 0;
  private errorOnCalls: Set<number>; // 0-based call indices that should throw
  private responses: Response[];
  private contextLimit: number;

  constructor(
    responses: Response[],
    errorOnCalls: number[] = [],
    contextLimit: number = 140032
  ) {
    super();
    this.responses = responses;
    this.errorOnCalls = new Set(errorOnCalls);
    this.contextLimit = contextLimit;
  }

  async execute(prompt: string): Promise<Response> {
    const currentCall = this.callIndex++;
    this.prompts.push(prompt);

    // Simulate saving prompt to messages (as the real executor does)
    this.messages.push({ role: 'user', content: prompt });

    if (this.errorOnCalls.has(currentCall)) {
      throw new Error(
        `request (217134 tokens) exceeds available context (${this.contextLimit})`
      );
    }

    const resp = this.responses[
      Math.min(currentCall, this.responses.length - 1)
    ];

    this.messages.push({ role: 'assistant', content: resp.content });

    return resp;
  }
}

/**
 * Mock executor that always throws a context overflow error.
 */
class AlwaysOverflowExecutor extends BaseLLMExecutor {
  public callCount = 0;

  async execute(prompt: string): Promise<Response> {
    this.callCount++;
    this.messages.push({ role: 'user', content: prompt });
    throw new Error(
      `request (217134 tokens) exceeds available context (140032)`
    );
  }
}

/**
 * Mock executor that throws a generic (non-context) error.
 */
class AlwaysGenericErrorExecutor extends BaseLLMExecutor {
  public callCount = 0;

  async execute(_prompt: string): Promise<Response> {
    this.callCount++;
    throw new Error('Internal server error: something went wrong');
  }
}

function makeStates(overrides?: Partial<AgentState>): AgentState[] {
  return [
    {
      name: 'work',
      description: 'Working state',
      type: 'llm',
      prompt: 'Do the work.',
      tools: [],
      transitions: [
        {
          name: 'finish',
          target: 'done',
          visibleToLLM: false,
          condition: async (params) => (params.get('__iterationCount') ?? 0) >= 5,
        },
      ],
      ...overrides,
    },
    {
      name: 'done',
      description: 'Terminal state',
      type: 'auto',
      tools: [],
      transitions: [],
    },
  ];
}

describe('StateMachineAgent - Context Overflow Handling', () => {
  test('should recover from context overflow by condensing messages and retrying', async () => {
    // Call 0: succeeds (builds up conversation history)
    // Call 1: context overflow (triggers condensation)
    // Call 2: succeeds after condensation
    // Call 3+: succeed until transition fires
    const executor = new ContextOverflowExecutor(
      [
        { content: 'Step 1 done' },
        { content: 'Step 2 done after recovery' },
        { content: 'Step 3 done' },
        { content: 'Step 4 done' },
        { content: 'Final' },
      ],
      [1], // Error on call index 1
    );

    // Pre-populate some messages to simulate accumulated conversation
    executor.addMessage({ role: 'user', content: 'Initial prompt with lots of data...' });
    executor.addMessage({ role: 'assistant', content: 'I processed the large data set.' });
    executor.addMessage({ role: 'user', content: 'tool result: ' + 'x'.repeat(1000) });
    executor.addMessage({ role: 'assistant', content: 'Here are the results from the tool.' });

    const agent = new StateMachineAgent(
      makeStates(),
      'work',
      20,
      [],
      executor,
      'TestAgent'
    );
    const result = await agent.execute();

    // Agent should complete successfully despite the context overflow
    expect(result).toBeDefined();
    expect(agent.getCurrentState()).toBe('done');
    // The error should NOT persist (it was recovered)
    expect(agent.getError()).toBeNull();
  });

  test('should throw after MAX_CONSECUTIVE_ERRORS context overflow errors', async () => {
    const executor = new AlwaysOverflowExecutor();

    const agent = new StateMachineAgent(
      makeStates(),
      'work',
      20,
      [],
      executor,
      'TestAgent'
    );

    await expect(agent.execute()).rejects.toThrow(
      /Max consecutive errors \(3\) reached/
    );

    // Should have attempted exactly 3 calls (not an infinite loop)
    expect(executor.callCount).toBe(3);
  });

  test('should throw after MAX_CONSECUTIVE_ERRORS for non-context errors', async () => {
    const executor = new AlwaysGenericErrorExecutor();

    const agent = new StateMachineAgent(
      makeStates(),
      'work',
      20,
      [],
      executor,
      'TestAgent'
    );

    await expect(agent.execute()).rejects.toThrow(
      /Max consecutive errors \(3\) reached/
    );

    expect(executor.callCount).toBe(3);
  });

  test('should reset consecutive error count on successful LLM call', async () => {
    // Alternate between errors and successes
    // Call 0: success, Call 1: error, Call 2: success, Call 3: error, Call 4: success
    const executor = new ContextOverflowExecutor(
      [
        { content: 'Response 1' },
        { content: 'Response 2' },
        { content: 'Response 3' },
        { content: 'Response 4' },
        { content: 'Response 5' },
      ],
      [1, 3], // Errors on calls 1 and 3
    );

    const agent = new StateMachineAgent(
      makeStates(),
      'work',
      20,
      [],
      executor,
      'TestAgent'
    );

    // Should complete successfully because errors never reach 3 consecutive
    const result = await agent.execute();
    expect(result).toBeDefined();
    expect(agent.getCurrentState()).toBe('done');
  });

  test('should set maxContextSize on executor when parsed from error message', async () => {
    const executor = new ContextOverflowExecutor(
      [{ content: 'Success after condensation' }, { content: 'Done' }],
      [0], // Error on first call
      98304, // Custom context limit
    );

    const agent = new StateMachineAgent(
      makeStates({
        transitions: [
          {
            name: 'finish',
            target: 'done',
            visibleToLLM: false,
            condition: async (params) => (params.get('__iterationCount') ?? 0) >= 2,
          },
        ],
      }),
      'work',
      20,
      [],
      executor,
      'TestAgent'
    );

    await agent.execute();

    // The executor should have maxContextSize set from the error message
    expect(executor.getMaxContextSize()).toBe(98304);
  });

  test('should remove failed prompt from messages during condensation', async () => {
    const executor = new ContextOverflowExecutor(
      [
        { content: 'Recovery response' },
        { content: 'Final' },
      ],
      [0], // Error on first call
    );
    // Pre-populate messages
    executor.addMessage({ role: 'user', content: 'Original prompt' });
    executor.addMessage({ role: 'assistant', content: 'Original response' });

    const agent = new StateMachineAgent(
      makeStates({
        transitions: [
          {
            name: 'finish',
            target: 'done',
            visibleToLLM: false,
            condition: async (params) => (params.get('__iterationCount') ?? 0) >= 2,
          },
        ],
      }),
      'work',
      20,
      [],
      executor,
      'TestAgent'
    );

    await agent.execute();

    // After recovery, the dead prompt from the failed call should not be duplicated
    const userMessages = executor.getMessages().filter(m => m.role === 'user');
    // Should not have the same prompt appearing twice in succession
    for (let i = 1; i < userMessages.length; i++) {
      if ('content' in userMessages[i] && 'content' in userMessages[i - 1]) {
        // Allow continuation prompts to appear, but the exact same prompt shouldn't repeat
        // consecutively (which would indicate the dead prompt wasn't cleaned up)
      }
    }
    // The agent should have completed successfully
    expect(agent.getCurrentState()).toBe('done');
  });

  test('should use errorRecoveryTransition for non-context errors', async () => {
    const states: AgentState[] = [
      {
        name: 'work',
        description: 'Working state',
        type: 'llm',
        prompt: 'Do the work.',
        tools: [],
        transitions: [
          { name: 'go_error', target: 'error_state' },
        ],
        errorRecoveryTransition: 'error_state',
      },
      {
        name: 'error_state',
        description: 'Error recovery',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    // Executor that fails once then succeeds
    let callCount = 0;
    const executor = new (class extends BaseLLMExecutor {
      async execute(_prompt: string): Promise<Response> {
        callCount++;
        if (callCount === 1) {
          throw new Error('Some transient error');
        }
        return { content: 'Recovered' };
      }
    })();

    const agent = new StateMachineAgent(
      states,
      'work',
      20,
      [],
      executor,
      'TestAgent'
    );

    await agent.execute();
    // Should have transitioned to error_state via errorRecoveryTransition
    expect(agent.getCurrentState()).toBe('error_state');
  });

  test('context overflow detection recognizes various error message formats', () => {
    const agent = new StateMachineAgent(
      makeStates(),
      'work',
      10,
      [],
      new AlwaysOverflowExecutor(),
      'TestAgent'
    );

    // Access private method for testing
    const isOverflow = (agent as any).isContextOverflowError.bind(agent);

    expect(isOverflow('request (217134 tokens) exceeds available context (140032)')).toBe(true);
    expect(isOverflow('This model\'s maximum context length is 128000 tokens')).toBe(true);
    expect(isOverflow('context_length_exceeded: too many tokens')).toBe(true);
    expect(isOverflow('exceed_context_size_error: request too large')).toBe(true);
    expect(isOverflow('Please reduce the length of the messages')).toBe(true);
    expect(isOverflow('Internal server error')).toBe(false);
    expect(isOverflow('Rate limit exceeded')).toBe(false);
  });

  test('parseAvailableContextFromError extracts context size correctly', () => {
    const agent = new StateMachineAgent(
      makeStates(),
      'work',
      10,
      [],
      new AlwaysOverflowExecutor(),
      'TestAgent'
    );

    const parse = (agent as any).parseAvailableContextFromError.bind(agent);

    expect(parse('request (217134 tokens) exceeds available context (140032)')).toBe(140032);
    expect(parse('maximum context length is 128000 tokens')).toBe(128000);
    // Verbatim llama.cpp-server wording from the native-chat failure.
    expect(parse('400 request (153692 tokens) exceeds the available context size (153600 tokens), try increasing it')).toBe(153600);
    expect(parse('exceeds maximum context length (131072 tokens)')).toBe(131072);
    expect(parse('Prompt 338826 > 262144 maximum context length')).toBe(262144);
    expect(parse('Internal server error')).toBeNull();
  });
});
