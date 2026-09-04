import { describe, it, expect } from 'vitest';

import StateMachineAgent, { AgentState } from '../../src/agents/StateMachineAgent';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';

/**
 * Mock executor that records prompts and simulates LLM responses.
 * When the LLM returns tool_calls, this executor simulates the real
 * executor's auto-perform-tool loop: it runs each tool, adds the result
 * to messages, and re-invokes execute() (which records a new prompt).
 */
class TrackingExecutor extends BaseLLMExecutor {
  public prompts: string[] = [];
  private callIndex = 0;
  private responses: Response[];
  private maxAutoToolCalls = 5;

  constructor(responses: Response[]) {
    super();
    this.responses = responses;
  }

   async execute(prompt: string): Promise<Response> {
    let firstCallInLoop = true;
    for (let attempts = 0; attempts < this.maxAutoToolCalls; attempts++) {
      const currentCall = this.callIndex++;
      this.prompts.push(prompt);
      // Only add user prompt on first call; re-invocations after tool calls
      // already have the prompt in history. This prevents duplicate captures.
      if (firstCallInLoop) {
        this.messages.push({ role: 'user', content: prompt });
        firstCallInLoop = false;
      }

      const resp = this.responses[Math.min(currentCall, this.responses.length - 1)];

      if (resp.tool_calls && resp.tool_calls.length > 0) {
        const toolCalls = resp.tool_calls;
        this.messages.push({
          role: 'assistant',
          tool_calls: toolCalls,
          content: resp.content,
        });

        for (const tc of toolCalls) {
          const tool = this.tools.find(t => t.name === tc.name);
          let resultContent = `Tool '${tc.name}' executed.`;
          if (tool) {
            try {
              const result = await tool.executor(tc.arguments || {});
              resultContent = typeof result === 'string' ? result : result.content;
            } catch (e: any) {
              resultContent = `Error: ${e.message}`;
            }
          }
          this.messages.push({
            role: 'tool',
            tool_call_id: tc.id || `call_${currentCall}`,
            content: resultContent,
          });
        }
        // Re-invoke LLM after tool execution (mimics real executor loop)
        continue;
      } else {
        this.messages.push({ role: 'assistant', content: resp.content });
        return resp;
      }
    }

    const finalResp = this.responses[this.responses.length - 1];
    this.messages.push({ role: 'assistant', content: finalResp.content });
    return finalResp;
  }
}

function makeAgent(
  states: AgentState[],
  initialState: string,
  responses: Response[]
): { agent: StateMachineAgent; executor: TrackingExecutor } {
  const executor = new TrackingExecutor(responses);
  const agent = new StateMachineAgent(
    states,
    initialState,
    50,
    [],
    executor,
    'TestAgent'
  );
  return { agent, executor };
}

describe('Interaction History', () => {
  describe('capture via transition record', () => {
    it('should capture user-model exchanges on state transitions', async () => {
      const states: AgentState[] = [
        {
          name: 'state_a',
          description: 'State A',
          type: 'llm',
          tools: [],
          prompt: 'You are in state A. Describe the trip.',
          transitions: [
            {
              name: 'go_to_b',
              target: 'state_b',
              visibleToLLM: true,
              description: 'Go to state B',
              record: { conversationId: 'main' },
            },
          ],
        },
        {
          name: 'state_b',
          description: 'State B',
          type: 'auto',
          tools: [],
          prompt: 'Terminal.',
          transitions: [],
        },
      ];

      const { agent } = makeAgent(states, 'state_a', [
        {
          content: 'The trip is to Warsaw.',
          tool_calls: [{ name: 'go_to_b', id: 'call_1', arguments: {} }],
        },
        { content: 'Ready for state_b.' },
      ]);

      await agent.execute({});

      const history = agent.getInteractionHistory();
      expect(history.length).toBeGreaterThanOrEqual(1);
      expect(history[0].user).toContain('state A');
      expect(history[0].model).toContain('Warsaw');
    });

    it('should NOT capture on same-state re-invocation', async () => {
      const states: AgentState[] = [
        {
          name: 'single_state',
          description: 'Single state',
          type: 'llm',
          tools: [],
          prompt: 'What do you think?',
          transitions: [],
        },
      ];

      const { agent } = makeAgent(states, 'single_state', [
        { content: 'First response.' },
      ]);

      await agent.execute({});

      const history = agent.getInteractionHistory();
      expect(history).toHaveLength(0);
    });

    it('should accumulate history across multiple state transitions with history clear', async () => {
      const states: AgentState[] = [
        {
          name: 'state_1',
          description: 'State 1',
          type: 'llm',
          tools: [],
          prompt: 'State 1: What is X?',
          transitions: [
            {
              name: 'to_2',
              target: 'state_2',
              visibleToLLM: true,
              description: 'Go to 2',
              record: { conversationId: 'main' },
            },
          ],
        },
        {
          name: 'state_2',
          description: 'State 2',
          type: 'llm',
          tools: [],
          prompt: 'State 2: What is Y?',
          transitions: [
            {
              name: 'to_3',
              target: 'state_3',
              visibleToLLM: true,
              description: 'Go to 3',
              record: { conversationId: 'main' },
            },
          ],
          entryActions: [
            async (_params, smAgent) => {
              // Simulate history: "clear" — wipe messages on entry
              smAgent.getExecutor().clearMessages();
            },
          ],
        },
        {
          name: 'state_3',
          description: 'State 3',
          type: 'auto',
          tools: [],
          prompt: 'State 3: Final.',
          transitions: [],
        },
      ];

      const { agent } = makeAgent(states, 'state_1', [
        {
          content: 'X is 42.',
          tool_calls: [{ name: 'to_2', id: 'call_1', arguments: {} }],
        },
        // After tool: executor re-invokes, state is now state_2
        // state_2 entry action clears messages
        { content: 'Proceeding to state_2.' },
        {
          content: 'Y is 99.',
          tool_calls: [{ name: 'to_3', id: 'call_3', arguments: {} }],
        },
        { content: 'Final answer.' },
      ]);

      await agent.execute({});

      const history = agent.getInteractionHistory();
      expect(history).toHaveLength(2);
      // state_1: user prompt + agent response captured on to_2 transition
      expect(history[0].user).toContain('State 1');
      expect(history[0].model).toContain('42');
      // state_2: user prompt + agent response captured on to_3 transition
      expect(history[1].user).toContain('State 2');
      expect(history[1].model).toContain('99');
    });

    it('should truncate user and model text to max lengths', async () => {
      const longUserText = 'U'.repeat(600);
      const longModelText = 'M'.repeat(900);

      const states: AgentState[] = [
        {
          name: 'state_a',
          description: 'State A',
          type: 'llm',
          tools: [],
          prompt: longUserText,
          transitions: [
            {
              name: 'to_b',
              target: 'state_b',
              visibleToLLM: true,
              description: 'Go to B',
              record: { conversationId: 'main' },
            },
          ],
        },
        {
          name: 'state_b',
          description: 'State B',
          type: 'auto',
          tools: [],
          prompt: 'State B',
          transitions: [],
        },
      ];

      const { agent } = makeAgent(states, 'state_a', [
        {
          content: longModelText,
          tool_calls: [{ name: 'to_b', id: 'call_1', arguments: {} }],
        },
        { content: 'Done.' },
      ]);

      await agent.execute({});

      const history = agent.getInteractionHistory();
      expect(history).toHaveLength(1);
      expect(history[0].user.length).toBeLessThanOrEqual(500);
      expect(history[0].model.length).toBeLessThanOrEqual(800);
      expect(history[0].user).toContain('...');
      expect(history[0].model).toContain('...');
    });
  });

  describe('formatInteractionHistory', () => {
    it('should return empty string when no history exists', () => {
      const states: AgentState[] = [
        {
          name: 'only_state',
          description: 'Only state',
          type: 'llm',
          tools: [],
          prompt: 'Hello',
          transitions: [],
        },
      ];

      const { agent } = makeAgent(states, 'only_state', [
        { content: 'Hi there.' },
      ]);

      const formatted = agent.formatInteractionHistory();
      expect(formatted).toBe('');
    });

    it('should format history as readable conversation', async () => {
      const states: AgentState[] = [
        {
          name: 'state_a',
          description: 'State A',
          type: 'llm',
          tools: [],
          prompt: 'What is the trip?',
          transitions: [
            {
              name: 'to_b',
              target: 'state_b',
              visibleToLLM: true,
              description: 'Go',
              record: { conversationId: 'main' },
            },
          ],
        },
        {
          name: 'state_b',
          description: 'State B',
          type: 'auto',
          tools: [],
          prompt: 'Confirm.',
          transitions: [],
        },
      ];

      const { agent } = makeAgent(states, 'state_a', [
        {
          content: 'Trip to Berlin.',
          tool_calls: [{ name: 'to_b', id: 'call_1', arguments: {} }],
        },
        { content: 'Confirmed.' },
      ]);

      await agent.execute({});

      const formatted = agent.formatInteractionHistory();
      expect(formatted).toContain('=== Previous Conversation Context ===');
      expect(formatted).toContain('User: What is the trip?');
      expect(formatted).toContain('Assistant: Trip to Berlin.');
      expect(formatted).toContain('=== End Previous Context ===');
    });
  });

  describe('interaction history injection into prompts', () => {
    it('should inject interaction history into prompt on new state', async () => {
      const states: AgentState[] = [
        {
          name: 'state_a',
          description: 'State A',
          type: 'llm',
          tools: [],
          prompt: 'Original request: create a travel request to Warsaw.',
          transitions: [
            {
              name: 'to_b',
              target: 'state_b',
              visibleToLLM: true,
              description: 'Go',
              record: { conversationId: 'main' },
            },
          ],
        },
        {
          name: 'state_b',
          description: 'State B',
          type: 'llm',
          tools: [],
          prompt: 'Process the request.',
          transitions: [
            {
              name: 'to_c',
              target: 'state_c',
              visibleToLLM: true,
              description: 'Done',
              record: { conversationId: 'main' },
            },
          ],
        },
        {
          name: 'state_c',
          description: 'Terminal',
          type: 'auto',
          tools: [],
          prompt: 'Done.',
          transitions: [],
        },
      ];

      const { agent, executor } = makeAgent(states, 'state_a', [
        {
          content: 'Understood, creating document.',
          tool_calls: [{ name: 'to_b', id: 'call_1', arguments: {} }],
        },
        { content: 'Processing...' },
        {
          content: 'Request processed.',
          tool_calls: [{ name: 'to_c', id: 'call_3', arguments: {} }],
        },
        { content: 'All done.' },
      ]);

      await agent.execute({});

      const stateBPrompt = executor.prompts.find(p =>
        p.includes('Process the request')
      );
      expect(stateBPrompt).toBeDefined();
      expect(stateBPrompt!).toContain('=== Previous Conversation Context ===');
      expect(stateBPrompt!).toContain('create a travel request to Warsaw');
    });

    it('should NOT inject interaction history for continuation prompts', async () => {
      const states: AgentState[] = [
        {
          name: 'single_state',
          description: 'Single state',
          type: 'llm',
          tools: [],
          prompt: 'Initial prompt.',
          transitions: [],
        },
      ];

      const executor = new TrackingExecutor([
        { content: 'First response.' },
        { content: 'Second response.' },
      ]);
      const agent = new StateMachineAgent(
        states,
        'single_state',
        2,
        [],
        executor,
        'TestAgent'
      );

      await agent.execute({});

      expect(executor.prompts.length).toBeGreaterThanOrEqual(1);
      for (const p of executor.prompts) {
        expect(p).not.toContain('=== Previous Conversation Context ===');
      }
    });
  });

  describe('interaction history cap', () => {
    it('should cap history at 15 entries', () => {
      const states: AgentState[] = [
        {
          name: 'only_state',
          description: 'Only state',
          type: 'llm',
          tools: [],
          prompt: 'Hello',
          transitions: [],
        },
      ];

      const { agent } = makeAgent(states, 'only_state', [
        { content: 'Hi.' },
      ]);

      // Manually add entries to the map to test the cap
      const map = (agent as any).interactionHistoryMap;
      map.set('test', []);
      const bucket = map.get('test');
      for (let i = 0; i < 20; i++) {
        bucket.push({ role: 'user' as const, content: `User message ${i}` });
        bucket.push({ role: 'agent' as const, content: `Model response ${i}` });
      }

      // getInteractionHistory returns all entries (cap is per-conversation at 30)
      const history = agent.getInteractionHistory();
      expect(history.length).toBe(20);

      // Test storeInteraction cap enforcement at 30
      const storeMethod = (agent as any).storeInteraction.bind(agent);
      map.delete('cap_test');
      for (let i = 0; i < 35; i++) {
        storeMethod('cap_test', 'agent' as const, `Entry ${i}`);
      }
      const capBucket = map.get('cap_test');
      expect(capBucket.length).toBe(30);
    });
  });

  describe('HITL user input recording with prior context', () => {
    it('should include prior conversation in history after HITL transition', async () => {
      const states: AgentState[] = [
        {
          name: 'llm_state_a',
          description: 'LLM State A',
          type: 'llm',
          tools: [],
          prompt: 'Search for travel requests.',
          transitions: [
            {
              name: 'to_hitl',
              target: 'hitl_state',
              visibleToLLM: true,
              description: 'Go to HITL',
              record: { conversationId: 'main' },
            },
          ],
        },
        {
          name: 'hitl_state',
          description: 'HITL state',
          type: 'auto',
          tools: [],
          prompt: 'Choose an option.',
          transitions: [
            {
              name: 'to_llm_b',
              target: 'llm_state_b',
              visibleToLLM: false,
              // HITL state has no LLM call, only user selection to capture
              record: { conversationId: 'main', role: 'user' },
            },
          ],
          entryActions: [
            async (params, smAgent) => {
              smAgent.getExecutor().addMessage({
                role: 'user',
                content:
                  'Selected: Create Travel Request (userTravelDescription="Trip to Berlin, Mon-Fri")',
              });
              params.set('nextState', 'llm_state_b');
            },
          ],
        },
        {
          name: 'llm_state_b',
          description: 'LLM State B',
          type: 'llm',
          tools: [],
          prompt: 'Process the travel request.',
         transitions: [
              {
                name: 'to_done',
                target: 'done_state',
                visibleToLLM: false,
                description: 'Done',
              },
            ],
        },
        {
          name: 'done_state',
          description: 'Terminal',
          type: 'auto',
          tools: [],
          prompt: 'Done.',
          transitions: [],
        },
      ];

      const { agent, executor } = makeAgent(states, 'llm_state_a', [
        {
          content: 'Found 3 travel request options.',
          tool_calls: [{ name: 'to_hitl', id: 'call_1', arguments: {} }],
        },
        { content: 'Hitl processed.' },
        { content: 'Processing Berlin trip request.' },
      ]);

      await agent.execute({});

      const stateBPrompt = executor.prompts.find(p =>
        p.includes('Process the travel request')
      );
      expect(stateBPrompt).toBeDefined();
      expect(stateBPrompt!).toContain('Previous Conversation Context');
      // Agent response from llm_state_a should be in history
      expect(stateBPrompt!).toContain('Found 3 travel request options');
      // User selection from HITL entry action should be in history
      expect(stateBPrompt!).toContain('Selected');
    });
  });
});
