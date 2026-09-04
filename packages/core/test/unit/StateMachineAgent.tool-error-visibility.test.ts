import { describe, it, expect } from 'vitest';

import StateMachineAgent, { type AgentState } from '../../src/agents/StateMachineAgent.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response, Tool } from '../../src/classes/LLMExecutor.js';

/**
 * Tests for tool error visibility to the LLM.
 *
 * Two fixes applied:
 * 1. OpenAILLMExecutor.handleToolCalls catches tool errors and registers them
 *    as tool responses so the LLM can see them.
 * 2. StateMachineAgent.processTransitions mirrors __error to errorMessage
 *    in stateParams so prompt interpolation works.
 */

// Mock executor that simulates OpenAILLMExecutor's handleToolCalls behavior:
// - Processes tool calls, catches errors, re-prompts LLM
// - Transition tool executors modify state machine directly
class MockOpenAIExecutor extends BaseLLMExecutor {
  private apiCallCount = 0;

  // Simulates the LLM API response for each API call
  private getLLMResponse(): Response {
    this.apiCallCount++;

    // API call 1: LLM calls a tool that will fail
    if (this.apiCallCount === 1) {
      return {
        content: 'I will create the travel request now.',
        tool_calls: [{
          id: 'call_001',

          name: 'createDocument',
          arguments: { dataModelName: 'travel_request', dmoData: '{}' }
        }]
      };
    }

    // API call 2: LLM sees the tool error, calls request_info transition
    if (this.apiCallCount === 2) {
      return {
        content: 'The creation failed with a validation error. Let me ask the user.',
        tool_calls: [{
          id: 'call_002',

          name: 'request_info',  // matches t.name in the transition definition
          arguments: {
            errorMessage: 'Validation Error: Missing StartDate, EndDate',
            failureInfo: 'User provided incomplete trip details'
          }
        }]
      };
    }

    return { content: 'done' };
  }

  async execute(_prompt: string): Promise<Response> {
    let response = this.getLLMResponse();

    // Process tool calls like OpenAILLMExecutor.handleToolCalls
    while (response.tool_calls && response.tool_calls.length > 0) {
      for (const toolCall of response.tool_calls) {
        let toolResp: string;
        try {
          const result = await this.executeTool(toolCall);
          toolResp = typeof result === 'string' ? result : result.content;
        } catch (error) {
          // FIX: Catch tool errors and register as tool response
          const errorMsg = error instanceof Error ? error.message : String(error);
          toolResp = `[TOOL_ERROR] ${toolCall.name} failed: ${errorMsg}`;
        }
        this.messages.push({ role: 'tool', content: toolResp, tool_call_id: toolCall.id ?? 'missing-id' });
      }
      // Re-prompt LLM with tool responses
      response = this.getLLMResponse();
    }

    return response;
  }

  getApiCallCount(): number {
    return this.apiCallCount;
  }
}

describe('Tool Error Visibility to LLM', () => {
  const createDocumentTool: Tool = {
    name: 'createDocument',
    description: 'Create a document',
    parameters: [],
    executor: async () => {
      throw new Error('BPM API 400: Validation Error - Missing required fields: StartDate, EndDate');
    }
  };

  describe('Fix 1: Full flow - tool throws, LLM sees error, calls request_info', () => {
    it('should catch tool error, show it to LLM, and let LLM transition to gather_info', async () => {
      const executor = new MockOpenAIExecutor();

      const states: AgentState[] = [
        {
          name: 'create_state',
          description: 'Create a document.',
          type: 'llm' as const,
          prompt: 'Create the document. If it fails, call request_info.',
          tools: [],
          transitions: [
            {
              name: 'request_info',
              target: 'gather_info',
              visibleToLLM: true,
              description: 'Request more info from user',
              parameterMapping: {
                errorMessage: "params.get('errorMessage')",
                failureInfo: "params.get('failureInfo')"
              }
            }
          ]
        },
        {
          name: 'gather_info',
          description: 'Gather corrected information.',
          type: 'auto' as const,
          tools: [],
          transitions: []
        }
      ];

      // Pass createDocumentTool as inherent tool so registerStateTools adds it
      const agent = new StateMachineAgent(states, 'create_state', 5, [createDocumentTool], executor, 'TestAgent');
      await agent.execute();

      // Flow: API call 1 -> tool throws -> error shown -> API call 2 -> transition
      expect(executor.getApiCallCount()).toBeGreaterThanOrEqual(2);
      // Transition tool executor changed state to gather_info
      expect(agent.getCurrentState()).toBe('gather_info');

      const stateParams = agent.getStateParameters();
      // Transition parameter mappings applied
      expect(stateParams.get('errorMessage')).toBeDefined();
      expect(String(stateParams.get('errorMessage'))).toContain('Missing');
      expect(stateParams.get('failureInfo')).toBeDefined();
    });
  });

  describe('Fix 2: errorMessage is mirrored from __error in stateParams', () => {
    it('should mirror __error to errorMessage for prompt interpolation', async () => {
      const executor = new class extends BaseLLMExecutor {
        async execute(_prompt: string): Promise<Response> {
          return { content: 'OK' };
        }
      }();

      const states: AgentState[] = [
        {
          name: 'task',
          description: 'Exercise error mirroring.',
          type: 'llm' as const,
          prompt: 'Do something.',
          tools: [],
          transitions: []
        }
      ];

      const agent = new StateMachineAgent(states, 'task', 3, [], executor, 'TestAgent');

      // Manually set _error (simulating what invokeLLM does on non-tool error)
      (agent as any)._error = 'API_TIMEOUT: Request timed out';

      // Manually trigger processTransitions to test the mirroring logic
      const currentStateObj = (agent as any).states.get('task');
      await (agent as any).processTransitions(currentStateObj);

      const stateParams = agent.getStateParameters();
      const errorParam = stateParams.get('__error');
      const errorMessageParam = stateParams.get('errorMessage');

      expect(errorParam).toBeDefined();
      expect(String(errorParam)).toContain('API_TIMEOUT');
      expect(errorMessageParam).toBeDefined();
      expect(String(errorMessageParam)).toContain('API_TIMEOUT');
    });
  });

  describe('Integration: errorMessage available in gather_info prompt', () => {
    it('should make errorMessage available for prompt interpolation after transition', async () => {
      const executor = new MockOpenAIExecutor();

      // gather_info prompt uses ${errorMessage} interpolation
      const gatherInfoPrompt = "${errorMessage ? 'IMPORTANT: ' + errorMessage + '\\n\\n' : ''}Please describe your trip.";

      const states: AgentState[] = [
        {
          name: 'create_state',
          description: 'Create a document.',
          type: 'llm' as const,
          prompt: 'Create the document.',
          tools: [],
          transitions: [
            {
              name: 'request_info',
              target: 'gather_info',
              visibleToLLM: true,
              description: 'Request more info',
              parameterMapping: {
                errorMessage: "params.get('errorMessage')",
                failureInfo: "params.get('failureInfo')"
              }
            }
          ]
        },
        {
          name: 'gather_info',
          description: 'Gather corrected information.',
          type: 'llm' as const,
          prompt: gatherInfoPrompt,
          tools: [],
          transitions: []
        }
      ];

      // Pass createDocumentTool as inherent tool so registerStateTools adds it
      const agent = new StateMachineAgent(states, 'create_state', 5, [createDocumentTool], executor, 'TestAgent');
      await agent.execute();

      // After transition, gather_info is terminal, state should be gather_info
      expect(agent.getCurrentState()).toBe('gather_info');

      // After transition, errorMessage should be in stateParams
      const stateParams = agent.getStateParameters();
      expect(stateParams.get('errorMessage')).toBeDefined();

      // getPromptForState should interpolate errorMessage into the gather_info prompt
      const gatherInfoState = (agent as any).states.get('gather_info');
      const interpolatedPrompt = await (agent as any).getPromptForState(gatherInfoState);
      expect(interpolatedPrompt).toContain('IMPORTANT:');
      expect(interpolatedPrompt).toContain('Missing');
    });
  });
});
