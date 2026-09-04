/**
 * Test to verify message history preservation across tool iterations within a state.
 * This test specifically checks if messages are cleared incorrectly between tool calls.
 */

import StateMachineAgent, { AgentState, EntryActionFunction } from '../../src/agents/StateMachineAgent.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response } from '../../src/classes/LLMExecutor.js';
import { HistoryManager } from '../../src/history/HistoryManager.js';

/**
 * Mock executor that tracks message counts and logs all operations.
 */
class MessageTrackingExecutor extends BaseLLMExecutor {
  private responses: Response[];
  private responseIndex = 0;
  public messageCounts: number[] = [];
  public clearMessagesCalls: string[] = [];

  constructor(responses: Response[]) {
    super();
    this.responses = responses;
  }

  async execute(_prompt: string): Promise<Response> {
    // Track message count before adding this prompt
    this.messageCounts.push(this.messages.length);
    console.log(`[EXECUTOR] execute() called. Current messages: ${this.messages.length}`);

    const resp = this.responses[this.responseIndex % this.responses.length];
    this.responseIndex++;

    const respClone = { ...resp, tool_calls: resp.tool_calls ? [...resp.tool_calls] : undefined };
    return respClone;
  }

  async registerToolResponse(tool_call_id: string, toolResponse: string): Promise<Response> {
    // Simulate adding tool response to messages
    this.messages.push({ role: 'tool', content: toolResponse, tool_call_id });
    return { content: 'Tool response registered' };
  }

  async toResponse(response: unknown): Promise<Response> {
    return { content: JSON.stringify(response) };
  }

  async executeStreaming(prompt: string, chunkHandler: (chunk: any) => void): Promise<Response> {
    const result = await this.execute(prompt);
    chunkHandler({ content: result.content });
    return result;
  }

  clearMessages(): void {
    this.clearMessagesCalls.push(`at iteration ${this.messageCounts.length}`);
    console.log(`[EXECUTOR] clearMessages() called! Current messages: ${this.messages.length}`);
    super.clearMessages();
  }

  getMessageCount(): number {
    return this.messages.length;
  }

  resetResponseIndex(): void {
    this.responseIndex = 0;
  }

}

describe('Message History - Tool Iteration Test', () => {
  /**
   * This test verifies that messages are NOT cleared between tool iterations
   * within the same state. The entry action (which may include historyMode: clear)
   * should only fire on STATE TRANSITIONS, not between tool calls.
   */
  test('messages should accumulate across tool iterations within a state', async () => {
    // Track entry action calls
    const entryActionCalls: string[] = [];

    const trackEntryAction: EntryActionFunction = async () => {
      entryActionCalls.push('called');
      console.log('[ENTRY ACTION] Executed');
    };

    // Create a state that stays in 'work' for multiple iterations
    const states: AgentState[] = [
      {
        name: 'work',
        description: 'Work state with tools',
        type: 'llm',
        prompt: 'Use tools to accomplish the task.',
        tools: [
          {
            name: 'tool_a',
            description: 'Tool A',
            parameters: [{ name: 'input', type: 'string', description: 'input', required: true }],
            executor: async (args) => {
              console.log('[TOOL A] Executed with:', args);
              return JSON.stringify({ result: 'A done' });
            },
          },
          {
            name: 'tool_b',
            description: 'Tool B',
            parameters: [{ name: 'input', type: 'string', description: 'input', required: true }],
            executor: async (args) => {
              console.log('[TOOL B] Executed with:', args);
              return JSON.stringify({ result: 'B done' });
            },
          },
        ],
        entryActions: [trackEntryAction],
        transitions: [
          {
            name: 'done',
            target: 'finish',
            visibleToLLM: false,
            condition: async (params) => (params.get('__iterationCount') ?? 0) >= 3,
          },
        ],
      },
      {
        name: 'finish',
        description: 'Done',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new MessageTrackingExecutor([
      { content: 'Using tool A', tool_calls: [{ id: '1', name: 'tool_a', arguments: { input: 'test' } }] },
      { content: 'Using tool B', tool_calls: [{ id: '2', name: 'tool_b', arguments: { input: 'test' } }] },
      { content: 'Done', tool_calls: [] },
    ]);

    const agent = new StateMachineAgent(states, 'work', 20, [], executor, 'TestAgent');
    await agent.execute();

    console.log('\n=== MESSAGE COUNTS ACROSS ITERATIONS ===');
    executor.messageCounts.forEach((count, i) => {
      console.log(`  Iteration ${i}: ${count} messages`);
    });

    console.log('\n=== CLEAR MESSAGES CALLS ===');
    if (executor.clearMessagesCalls.length === 0) {
      console.log('  (none)');
    } else {
      executor.clearMessagesCalls.forEach(call => console.log(`  ${call}`));
    }

    console.log(`\n=== FINAL MESSAGE COUNT: ${executor.getMessageCount()} ===`);

    // Entry action should only be called ONCE (on initial entry), not 3 times
    expect(entryActionCalls.length).toBe(1);

    // The test passes if no clearMessages was called (messages preserved)
    // OR if clearMessages was called only once at the start
    expect(executor.clearMessagesCalls.length).toBeLessThanOrEqual(1);
  });

  /**
   * This test specifically targets the historyMode: clear scenario
   * to ensure history is only cleared on state transitions.
   */
  test('historyMode clear should only clear on state transitions, not between tool iterations', async () => {
    // Create a HistoryManager and track its operations
    const executor = new MessageTrackingExecutor([
      { content: 'First response', tool_calls: [] },
      { content: 'Second response', tool_calls: [] },
      { content: 'Third response', tool_calls: [] },
    ]);

    const historyManager = new HistoryManager(executor, 'clear');

    // Manually test prepareForState behavior
    console.log('\n=== TESTING historyMode: clear ===');

    // Simulate entering a state (first entry - should clear)
    await historyManager.prepareForState('state1', 'clear');
    console.log(`After prepareForState('state1', 'clear'): ${executor.getMessageCount()} messages`);
    expect(executor.getMessageCount()).toBe(0); // Cleared on first entry

    // Add some messages
    executor.addMessage({ role: 'user', content: 'Test message 1' });
    executor.addMessage({ role: 'assistant', content: 'Assistant response 1' });
    console.log(`After adding 2 messages: ${executor.getMessageCount()} messages`);
    expect(executor.getMessageCount()).toBe(2);

    // Simulate re-entering the SAME state (should NOT clear)
    await historyManager.prepareForState('state1', 'clear');
    console.log(`After prepareForState('state1', 'clear') again: ${executor.getMessageCount()} messages`);

    // Verify messages are PRESERVED (this was the bug!)
    expect(executor.getMessageCount()).toBe(2);

    // Now test entering a DIFFERENT state (should clear)
    executor.clearMessagesCalls = []; // Reset tracking
    await historyManager.prepareForState('state2', 'clear');
    console.log(`After prepareForState('state2', 'clear'): ${executor.getMessageCount()} messages`);
    console.log(`clearMessagesCalls: ${executor.clearMessagesCalls.join(', ')}`);

    // Verify messages were cleared for state transition
    expect(executor.clearMessagesCalls.length).toBe(1);
    expect(executor.getMessageCount()).toBe(0);
  });

  /**
   * Test that the StateMachineAgent respects historyMode: clear correctly
   * with multiple iterations in the same state.
   */
  test('StateMachineAgent with historyMode clear preserves messages across iterations', async () => {
    // This test simulates the actual workflow scenario
    // where the LLM makes tool calls within a state

    const entryActionCalls: string[] = [];
    const trackEntryAction: EntryActionFunction = async (_params, agent) => {
      const historyManager = new HistoryManager(agent.getExecutor(), 'clear');
      await historyManager.prepareForState(agent.getCurrentState(), 'clear');
      entryActionCalls.push(agent.getCurrentState());
    };

    const states: AgentState[] = [
      {
        name: 'work',
        description: 'Work state',
        type: 'llm',
        prompt: 'Do work',
        tools: [
          {
            name: 'work_tool',
            description: 'Do work',
            parameters: [{ name: 'task', type: 'string', description: 'task', required: true }],
            executor: async (args) => {
              return JSON.stringify({ result: 'Work done: ' + args.task });
            },
          },
        ],
        entryActions: [trackEntryAction],
        transitions: [
          {
            name: 'done',
            target: 'finish',
            visibleToLLM: false,
            condition: async (params) => (params.get('__iterationCount') ?? 0) >= 3,
          },
        ],
      },
      {
        name: 'finish',
        description: 'Done',
        type: 'auto',
        tools: [],
        transitions: [],
      },
    ];

    const executor = new MessageTrackingExecutor([
      { content: 'Working 1', tool_calls: [{ id: '1', name: 'work_tool', arguments: { task: 'task1' } }] },
      { content: 'Working 2', tool_calls: [{ id: '2', name: 'work_tool', arguments: { task: 'task2' } }] },
      { content: 'Done', tool_calls: [] },
    ]);

    const agent = new StateMachineAgent(states, 'work', 20, [], executor, 'TestAgent');
    await agent.execute();

    console.log('\n=== STATE MACHINE TEST ===');
    console.log(`Entry action calls: ${entryActionCalls.length}`);
    console.log(`Entry action states: ${entryActionCalls.join(', ')}`);

    // Entry action should only fire ONCE (on initial entry to 'work')
    // It should NOT fire again when the same state is re-entered after tool calls
    expect(entryActionCalls.length).toBe(1);
    expect(entryActionCalls[0]).toBe('work');
  });
});
