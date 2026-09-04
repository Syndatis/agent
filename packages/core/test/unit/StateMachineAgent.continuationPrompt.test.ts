import StateMachineAgent, { AgentState } from '../../src/agents/StateMachineAgent';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';

/**
 * Mock executor that tracks the prompts it receives and returns scripted responses.
 */
class PromptTrackingExecutor extends BaseLLMExecutor {
  public prompts: string[] = [];
  private responses: Response[];
  private responseIndex = 0;

  constructor(responses: Response[]) {
    super();
    this.responses = responses;
  }

  async execute(prompt: string): Promise<Response> {
    this.prompts.push(prompt);
    const resp = this.responses[this.responseIndex % this.responses.length];
    this.responseIndex++;
    return resp;
  }
}

describe('StateMachineAgent - Continuation prompt on re-invocation', () => {
  test('first invocation sends full state prompt; re-invocation sends continuation prompt', async () => {
    const states: AgentState[] = [
      {
        name: 'search',
        description: 'Search for documents',
        type: 'llm',
        prompt: 'Search for documents of type travel_request and display results.',
        tools: [],
        transitions: [
          {
            name: 'finish',
            target: 'done',
            visibleToLLM: false,
            // Transition only fires on 3rd iteration
            condition: async (params) => (params.get('__iterationCount') ?? 0) >= 3,
          },
        ],
      },
      {
        name: 'done',
        description: 'Terminal state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new PromptTrackingExecutor([
      { content: 'Here are 20 results. Please select a document.' },
      { content: 'Still waiting for selection.' },
      { content: 'Final response.' },
    ]);

    const agent = new StateMachineAgent(states, 'search', 20, [], executor, 'TestAgent');
    await agent.execute();

    // Should have 3 prompts (iterations 1, 2, 3 before condition fires on iteration 3)
    expect(executor.prompts.length).toBeGreaterThanOrEqual(2);

    // First prompt should be the full state prompt
    expect(executor.prompts[0]).toBe(
      'Search for documents of type travel_request and display results.'
    );

    // Second (and subsequent) prompts should be continuation prompts, NOT the state prompt
    expect(executor.prompts[1]).not.toBe(
      'Search for documents of type travel_request and display results.'
    );
    expect(executor.prompts[1]).toContain('search'); // references the state name
    expect(executor.prompts[1]).toContain('transition');
    expect(executor.prompts[1]).toContain('Do not repeat');
  });

  test('after a state transition, the new state receives its full prompt', async () => {
    const states: AgentState[] = [
      {
        name: 'step1',
        description: 'First step',
        type: 'llm',
        prompt: 'Do step 1 work.',
        tools: [],
        transitions: [
          // Default auto-transition (not visible to LLM, no condition)
          { name: 'go_step2', target: 'step2' },
        ],
      },
      {
        name: 'step2',
        description: 'Second step',
        type: 'llm',
        prompt: 'Do step 2 work.',
        tools: [],
        transitions: [
          { name: 'finish', target: 'done' },
        ],
      },
      {
        name: 'done',
        description: 'Terminal state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new PromptTrackingExecutor([
      { content: 'Step 1 done' },
      { content: 'Step 2 done' },
    ]);

    const agent = new StateMachineAgent(states, 'step1', 20, [], executor, 'TestAgent');
    await agent.execute();

    // Both prompts should be full state prompts (different states)
    expect(executor.prompts[0]).toBe('Do step 1 work.');
    expect(executor.prompts[1]).toBe('Do step 2 work.');
    expect(agent.getCurrentState()).toBe('done');
  });

  test('self-loop transition resets the continuation tracking', async () => {
    let invocationCount = 0;

    const states: AgentState[] = [
      {
        name: 'loop',
        description: 'Looping state',
        type: 'llm',
        prompt: 'Process the next item.',
        tools: [],
        transitions: [
          {
            name: 'continue',
            target: 'loop', // self-loop
            visibleToLLM: false,
            condition: async (_params) => {
              invocationCount++;
              return invocationCount <= 2; // self-loop first 2 times
            },
          },
          {
            name: 'finish',
            target: 'done',
            visibleToLLM: false,
            condition: async () => invocationCount > 2,
          },
        ],
      },
      {
        name: 'done',
        description: 'Terminal state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new PromptTrackingExecutor([
      { content: 'Item 1 processed' },
      { content: 'Item 2 processed' },
      { content: 'Item 3 processed' },
    ]);

    const agent = new StateMachineAgent(states, 'loop', 20, [], executor, 'TestAgent');
    await agent.execute();

    // Each invocation after a self-loop transition should get the full prompt
    // because handleTransition resets lastLLMInvocationState
    expect(executor.prompts[0]).toBe('Process the next item.');
    expect(executor.prompts[1]).toBe('Process the next item.');
    expect(executor.prompts[2]).toBe('Process the next item.');
    expect(agent.getCurrentState()).toBe('done');
  });

  test('re-invocation continuation prompt contains state name', async () => {
    const states: AgentState[] = [
      {
        name: 'my_custom_state',
        description: 'Custom state',
        type: 'llm',
        prompt: 'Do something custom.',
        tools: [],
        transitions: [
          {
            name: 'finish',
            target: 'done',
            visibleToLLM: false,
            condition: async (params) => (params.get('__iterationCount') ?? 0) >= 2,
          },
        ],
      },
      {
        name: 'done',
        description: 'Terminal state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new PromptTrackingExecutor([
      { content: 'Response 1' },
      { content: 'Response 2' },
    ]);

    const agent = new StateMachineAgent(states, 'my_custom_state', 20, [], executor, 'TestAgent');
    await agent.execute();

    // The continuation prompt should reference the specific state name
    expect(executor.prompts[1]).toContain("'my_custom_state'");
  });

  test('continuation prompt is sent even if state uses promptGenerator', async () => {
    let generatorCallCount = 0;

    const states: AgentState[] = [
      {
        name: 'dynamic',
        description: 'Dynamic prompt state',
        type: 'llm',
        promptGenerator: async () => {
          generatorCallCount++;
          return 'Dynamic prompt content';
        },
        tools: [],
        transitions: [
          {
            name: 'finish',
            target: 'done',
            visibleToLLM: false,
            condition: async (params) => (params.get('__iterationCount') ?? 0) >= 3,
          },
        ],
      },
      {
        name: 'done',
        description: 'Terminal state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new PromptTrackingExecutor([
      { content: 'Response 1' },
      { content: 'Response 2' },
      { content: 'Response 3' },
    ]);

    const agent = new StateMachineAgent(states, 'dynamic', 20, [], executor, 'TestAgent');
    await agent.execute();

    // First prompt uses the generator
    expect(executor.prompts[0]).toBe('Dynamic prompt content');
    expect(generatorCallCount).toBe(1); // Generator called only once

    // Re-invocations use continuation prompt
    expect(executor.prompts[1]).not.toBe('Dynamic prompt content');
    expect(executor.prompts[1]).toContain('dynamic'); // state name
  });
});
