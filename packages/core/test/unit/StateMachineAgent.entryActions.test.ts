import StateMachineAgent, {
  AgentState,
  EntryActionFunction,
} from '../../src/agents/StateMachineAgent';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';

/**
 * Mock executor that tracks clearMessages calls and returns scripted responses.
 */
class MockExecutor extends BaseLLMExecutor {
  private responses: Response[];
  private responseIndex = 0;
  public clearCount = 0;

  constructor(responses: Response[]) {
    super();
    this.responses = responses;
  }

  async execute(_prompt: string): Promise<Response> {
    const resp = this.responses[this.responseIndex % this.responses.length];
    this.responseIndex++;
    return resp;
  }

  clearMessages(): void {
    this.clearCount++;
    super.clearMessages();
  }
}

describe('StateMachineAgent - Entry actions fire only on state transitions', () => {
  test('entry actions run once on initial entry, not again when staying in same state', async () => {
    let entryActionCallCount = 0;

    const entryAction: EntryActionFunction = async () => {
      entryActionCallCount++;
    };

    // State stays for 3 iterations (no auto-transition until iterationCount >= 3)
    const states: AgentState[] = [
      {
        name: 'working',
        description: 'State that stays for multiple iterations',
        type: 'llm',
        prompt: 'Do work',
        tools: [],
        entryActions: [entryAction],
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

    const executor = new MockExecutor([
      { content: 'Working 1' },
      { content: 'Working 2' },
      { content: 'Working 3' },
    ]);

    const agent = new StateMachineAgent(states, 'working', 20, [], executor, 'TestAgent');
    await agent.execute();

    // Entry action should run exactly once (on first entry), not 3 times.
    expect(entryActionCallCount).toBe(1);
    expect(agent.getCurrentState()).toBe('done');
  });

  test('entry actions run once per state during sequential transitions', async () => {
    const entryActionCalls: string[] = [];

    const makeEntryAction = (stateName: string): EntryActionFunction => {
      return async () => {
        entryActionCalls.push(stateName);
      };
    };

    // step1 → step2 → done, each with default auto-firing transitions
    const states: AgentState[] = [
      {
        name: 'step1',
        description: 'First step',
        type: 'llm',
        prompt: 'Do step 1',
        tools: [],
        entryActions: [makeEntryAction('step1')],
        transitions: [{ name: 'go_step2', target: 'step2' }],
      },
      {
        name: 'step2',
        description: 'Second step',
        type: 'llm',
        prompt: 'Do step 2',
        tools: [],
        entryActions: [makeEntryAction('step2')],
        transitions: [{ name: 'finish', target: 'done' }],
      },
      {
        name: 'done',
        description: 'Terminal state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new MockExecutor([
      { content: 'Step 1 done' },
      { content: 'Step 2 done' },
    ]);

    const agent = new StateMachineAgent(states, 'step1', 20, [], executor, 'TestAgent');
    await agent.execute();

    // Each non-terminal state's entry action fires exactly once.
    expect(entryActionCalls).toEqual(['step1', 'step2']);
    expect(agent.getCurrentState()).toBe('done');
  });

  test('history clear entry action does not wipe messages after subsequent iterations in same state', async () => {
    const executor = new MockExecutor([
      { content: 'Iteration 1 result' },
      { content: 'Iteration 2 result' },
      { content: 'Iteration 3 result' },
    ]);

    // Entry action that clears history (simulates historyMode: 'clear')
    const clearAction: EntryActionFunction = async (_params, agent) => {
      agent.getExecutor().clearMessages();
    };

    const states: AgentState[] = [
      {
        name: 'gather',
        description: 'Gather data over multiple iterations',
        type: 'llm',
        prompt: 'Gather data',
        tools: [],
        entryActions: [clearAction],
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

    const agent = new StateMachineAgent(states, 'gather', 20, [], executor, 'TestAgent');
    await agent.execute();

    // clearMessages should have been called exactly once (on initial entry),
    // not once per iteration.
    expect(executor.clearCount).toBe(1);
    expect(agent.getCurrentState()).toBe('done');
  });

  test('entry actions run again when revisiting a state via another state', async () => {
    let step1EntryCount = 0;
    let visitCount = 0;

    const states: AgentState[] = [
      {
        name: 'step1',
        description: 'First step',
        type: 'llm',
        prompt: 'Do step 1',
        tools: [],
        entryActions: [async () => { step1EntryCount++; }],
        transitions: [
          {
            // Go to step2 on first visit, finish on second
            name: 'go_step2',
            target: 'step2',
            visibleToLLM: false,
            condition: async () => {
              visitCount++;
              return visitCount <= 1; // only transition to step2 on first visit
            },
          },
          {
            name: 'finish',
            target: 'done',
            visibleToLLM: false,
            condition: async () => visitCount > 1,
          },
        ],
      },
      {
        name: 'step2',
        description: 'Second step - goes back to step1',
        type: 'auto',
        tools: [],
        transitions: [{ name: 'back', target: 'step1', condition: async () => true }],
      },
      {
        name: 'done',
        description: 'Terminal state',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new MockExecutor([
      { content: 'First visit' },
      { content: 'Second visit' },
    ]);

    const agent = new StateMachineAgent(states, 'step1', 20, [], executor, 'TestAgent');
    await agent.execute();

    // step1 entry action should fire twice: first entry + re-entry from step2
    expect(step1EntryCount).toBe(2);
    expect(agent.getCurrentState()).toBe('done');
  });
});
