import { describe, it, expect } from 'vitest';

import StateMachineAgent, { type AgentState } from '../../src/agents/StateMachineAgent.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response, Tool, ToolCall } from '../../src/classes/LLMExecutor.js';

/**
 * Tests for a multi-step document workflow's backtracking/error-recovery flow.
 *
 * Backtracking flow:
 * 1. User enters incomplete/faulty data (gather_info state)
 * 2. LLM creates document → tool throws validation error (create state)
 * 3. LLM sees [TOOL_ERROR], calls request_info transition with errorMessage/failureInfo
 * 4. State transitions back to gather_info, prompt shows the error via ${errorMessage}
 * 5. User corrects the data, flow returns to create state
 * 6. createDocument succeeds, LLM calls done/submit transition
 */

// ─── Mock Tools ────────────────────────────────────────────────────────────

/**
 * Tool that fails N times then succeeds, simulating BPM API validation errors.
 */
class RetryableCreateDocument {
  private failCount: number;
  private callCount = 0;
  private lastDmoData = '';

  constructor(failCount: number = 1) {
    this.failCount = failCount;
  }

  getTool(): Tool {
    return {
      name: 'createDocument',
      description: 'Create a document',
      parameters: [],
      executor: async (args: Record<string, unknown>) => {
        this.callCount++;
        this.lastDmoData = String(args.dmoData || '');
        if (this.callCount <= this.failCount) {
          throw new Error(`BPM API 400: Validation Error - Missing required fields: StartDate, EndDate`);
        }
        return JSON.stringify({
          documentGuid: 'GUID-12345',
          documentSymbol: 'TR-001',
        });
      },
    };
  }

  getCallCount(): number {
    return this.callCount;
  }
}

// ─── Mock Executor ─────────────────────────────────────────────────────────

/**
 * Mock executor that simulates OpenAILLMExecutor's handleToolCalls behavior:
 * - Processes tool calls in a loop (like the real executor)
 * - Catches tool errors and registers as [TOOL_ERROR] tool responses
 * - Re-prompts LLM after tool execution
 *
 * Uses a pre-programmed sequence of responses for deterministic testing.
 */
class BacktrackingMockExecutor extends BaseLLMExecutor {
  private responses: Array<{ content: string; tool_calls?: ToolCall[] }>;
  private callIndex = 0;

  constructor(responses: Array<{ content: string; tool_calls?: ToolCall[] }>) {
    super();
    this.responses = responses;
  }

  private getNextResponse(): Response {
    const idx = this.callIndex++;
    if (idx < this.responses.length) {
      return this.responses[idx];
    }
    // Fallback: return done to prevent infinite loop
    return { content: 'done' };
  }

  async execute(_prompt: string): Promise<Response> {
    let response = this.getNextResponse();

    // Process tool calls like OpenAILLMExecutor.handleToolCalls
    while (response.tool_calls && response.tool_calls.length > 0) {
      for (const toolCall of response.tool_calls) {
        let toolResp: string;
        try {
          const result = await this.executeTool(toolCall);
          toolResp = typeof result === 'string' ? result : result.content;
        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : String(error);
          toolResp = `[TOOL_ERROR] ${toolCall.name} failed: ${errorMsg}`;
        }
        this.messages.push({ role: 'tool', content: toolResp, tool_call_id: toolCall.id ?? 'missing-id' });
      }
      // Re-prompt LLM with tool responses
      response = this.getNextResponse();
    }

    return response;
  }

  getCallCount(): number {
    return this.callIndex;
  }
}

// ─── State Definitions ─────────────────────────────────────────────────────

/**
 * Creates a gather_info state.
 * - When `isTerminal` is true: type 'auto' with no transitions,
 *   making it a terminal state for tests that stop after the request_info transition.
 * - When `isTerminal` is false (default): type 'llm' with create_document transition,
 *   so the LLM can transition back to create state after user corrects data.
 */
const createGatherInfoState = (
  options: { withErrorPrompt?: boolean; isTerminal?: boolean } = {},
): AgentState => {
  const { withErrorPrompt = true, isTerminal = false } = options;
  const prompt = withErrorPrompt
    ? "${errorMessage ? 'IMPORTANT: ' + errorMessage + '\\n\\n' : ''}${failureInfo ? '\\n--- PREVIOUS ATTEMPT(S) FAILED ---\\n' + failureInfo + '\\n\\n' : ''}Please describe the business trip you'd like to request."
    : 'Please describe the business trip you would like to request.';

  if (isTerminal) {
    // Terminal gather_info: tests stop here after request_info transition
    return {
      name: 'travel_request_gather_info' as const,
      description: 'Collect corrected travel-request information.',
      type: 'auto' as const,
      prompt,
      tools: [],
      transitions: [],
    };
  } else {
    // Full retry flow: LLM in gather_info can call create_document to go to create state
    return {
      name: 'travel_request_gather_info' as const,
      description: 'Collect corrected travel-request information.',
      type: 'llm' as const,
      prompt,
      tools: [],
      transitions: [
        {
          name: 'create_document',
          target: 'travel_request_create' as const,
          visibleToLLM: true,
          description: 'Create the travel request',
          parameterMapping: {
            userTripDescription: "params.get('userTripDescription')",
          },
        },
      ],
    };
  }
};

const createCreateState = (): AgentState => ({
  name: 'travel_request_create' as const,
  description: 'Create the travel request and recover from validation errors.',
  type: 'llm' as const,
  prompt: 'Create the travel request NOW using createDocument with dataModelName "travel_request".',
  tools: [],
  transitions: [
    {
      name: 'done',
      target: 'action_complete' as const,
      visibleToLLM: true,
      description: 'Finish',
      parameterMapping: {
        actionResult: "params.get('actionResult')",
      },
    },
    {
      name: 'request_info',
      target: 'travel_request_gather_info' as const,
      visibleToLLM: true,
      description: 'Ask the user for missing or corrected information',
      parameterMapping: {
        errorMessage: "params.get('errorMessage')",
        failureInfo: "params.get('failureInfo')",
      },
    },
  ],
});

const createActionCompleteState = (): AgentState => ({
  name: 'action_complete' as const,
  description: 'Terminal success state.',
  type: 'auto' as const,
  tools: [],
  transitions: [],
});

// ─── Tests ─────────────────────────────────────────────────────────────────

describe('Workflow Backtracking: Tool Error → Retry → Success', () => {
  describe('Test 1: Single retry cycle', () => {
    it('should recover from one tool failure: create fails → request_info → create succeeds', async () => {
      const createTool = new RetryableCreateDocument(1); // fails 1 time, then succeeds

      // Response sequence:
      // Call 1: LLM calls createDocument → tool fails with 400
      // Call 2: LLM sees [TOOL_ERROR], calls request_info with error details → transitions to gather_info
      // Call 3: LLM in gather_info calls create_document transition → transitions to create
      // Call 4: while-loop sentinel (no more tool calls in this iteration)
      // Call 5: LLM calls createDocument → tool succeeds
      // Call 6: LLM calls done → transitions to action_complete
      // Call 7: while-loop sentinel (no more tool calls in this iteration)
      const executor = new BacktrackingMockExecutor([
        {
          content: 'I will create the travel request now.',
          tool_calls: [{
            id: 'call_001',

            name: 'createDocument',
            arguments: { dataModelName: 'travel_request', dmoData: '{}' },
          }],
        },
        // After tool error, LLM calls request_info
        {
          content: 'The creation failed. Let me ask the user.',
          tool_calls: [{
            id: 'call_002',

            name: 'request_info',
            arguments: {
              errorMessage: 'Validation Error: Missing StartDate, EndDate',
              failureInfo: 'Used empty dmoData. Need dates and destinations.',
            },
          }],
        },
        // After gathering corrected info, LLM transitions to create
        {
          content: 'Now I have the correct data.',
          tool_calls: [{
            id: 'call_003',

            name: 'create_document',
            arguments: { userTripDescription: 'Warsaw to Krakow, March 23-27' },
          }],
        },
        // Sentinel: while-loop checks for more tool calls after create_document transition
        { content: 'Proceeding to create state.' },
        // In create state, LLM calls createDocument (should succeed now)
        {
          content: 'Creating with correct data.',
          tool_calls: [{
            id: 'call_004',

            name: 'createDocument',
            arguments: {
              dataModelName: 'travel_request',
              dmoData: '{"fields":{"StartDate":{"date":"2026-03-23 00:00:00"},"EndDate":{"date":"2026-03-27 00:00:00"}}}',
            },
          }],
        },
        // After success, LLM calls done
        {
          content: 'Travel Request TR-001 created successfully',
          tool_calls: [{
            id: 'call_005',

            name: 'done',
            arguments: { actionResult: 'Travel Request TR-001 created successfully' },
          }],
        },
        // Sentinel: while-loop checks for more tool calls after done transition
        { content: 'Complete.' },
      ]);

      const states = [
        createGatherInfoState(),
        createCreateState(),
        createActionCompleteState(),
      ];

      // Start in create state (simulating: user already chose travel request, we're creating)
      const agent = new StateMachineAgent(states, 'travel_request_create', 10, [createTool.getTool()], executor, 'TestAgent');
      await agent.execute();

      // Verify: reached action_complete after the retry cycle
      expect(agent.getCurrentState()).toBe('action_complete');
      // createDocument was called twice (once failed, once succeeded)
      expect(createTool.getCallCount()).toBe(2);
      // Total LLM API calls: 7 (includes while-loop sentinel calls and gather_info LLM call)
      expect(executor.getCallCount()).toBe(7);
      // Final result contains success message
      const stateParams = agent.getStateParameters();
      expect(String(stateParams.get('actionResult'))).toContain('TR-001');
    });
  });

  describe('Test 2: Multiple retry cycles', () => {
    it('should recover from two tool failures: create fails → gather_info → create fails → gather_info → create succeeds', async () => {
      const createTool = new RetryableCreateDocument(2); // fails 2 times, then succeeds

      // Response sequence for double retry:
      // Call 1: createDocument → fail #1
      // Call 2: request_info → gather_info
      // Call 3: sentinel (while-loop check after gather_info transition)
      // Call 4: create_document → create state (gather_info LLM)
      // Call 5: sentinel (while-loop check after create_document transition)
      // Call 6: createDocument → fail #2
      // Call 7: request_info → gather_info
      // Call 8: sentinel (while-loop check after gather_info transition)
      // Call 9: create_document → create state (gather_info LLM)
      // Call 10: sentinel (while-loop check after create_document transition)
      // Call 11: createDocument → success
      // Call 12: done → action_complete
      // Call 13: sentinel (while-loop check after done transition)
      const executor = new BacktrackingMockExecutor([
        {
          content: 'Creating.',
          tool_calls: [{
            id: 'call_001', name: 'createDocument',
            arguments: { dataModelName: 'travel_request', dmoData: '{}' },
          }],
        },
        {
          content: 'Failed, asking user.',
          tool_calls: [{
            id: 'call_002', name: 'request_info',
            arguments: {
              errorMessage: 'Validation Error: Missing StartDate',
              failureInfo: 'Attempt 1: Missing dates.',
            },
          }],
        },
        { content: 'Sentinel after first gather_info transition.' },
        {
          content: 'Trying again.',
          tool_calls: [{
            id: 'call_003', name: 'create_document',
            arguments: { userTripDescription: 'Warsaw to Krakow, March 23-27' },
          }],
        },
        { content: 'Sentinel after create_document transition.' },
        {
          content: 'Creating again.',
          tool_calls: [{
            id: 'call_004', name: 'createDocument',
            arguments: { dataModelName: 'travel_request', dmoData: '{"fields":{"StartDate":{"date":"2026-03-23 00:00:00"}}}' },
          }],
        },
        {
          content: 'Still failing, asking user again.',
          tool_calls: [{
            id: 'call_005', name: 'request_info',
            arguments: {
              errorMessage: 'Validation Error: Missing EndDate',
              failureInfo: 'Attempt 2: Missing EndDate. Include both dates.',
            },
          }],
        },
        { content: 'Sentinel after second gather_info transition.' },
        {
          content: 'Trying with complete data.',
          tool_calls: [{
            id: 'call_006', name: 'create_document',
            arguments: { userTripDescription: 'Warsaw to Krakow, March 23-27, 2000 PLN' },
          }],
        },
        { content: 'Sentinel after create_document transition.' },
        {
          content: 'Creating with all fields.',
          tool_calls: [{
            id: 'call_007', name: 'createDocument',
            arguments: {
              dataModelName: 'travel_request',
              dmoData: '{"fields":{"StartDate":{"date":"2026-03-23 00:00:00"},"EndDate":{"date":"2026-03-27 00:00:00"}}}',
            },
          }],
        },
        {
          content: 'Done.',
          tool_calls: [{
            id: 'call_008', name: 'done',
            arguments: { actionResult: 'Travel Request TR-001 created successfully' },
          }],
        },
        { content: 'Sentinel after done transition.' },
      ]);

      const states = [
        createGatherInfoState(),
        createCreateState(),
        createActionCompleteState(),
      ];

      const agent = new StateMachineAgent(states, 'travel_request_create', 15, [createTool.getTool()], executor, 'TestAgent');
      await agent.execute();

      expect(agent.getCurrentState()).toBe('action_complete');
      // createDocument was called 3 times (2 failures + 1 success)
      expect(createTool.getCallCount()).toBe(3);
      // 13 LLM API calls (includes gather_info LLM calls and while-loop sentinels)
      expect(executor.getCallCount()).toBe(13);
    });
  });

  describe('Test 3: errorMessage and failureInfo interpolation during backtrack', () => {
    it('should show errorMessage and failureInfo in gather_info prompt after request_info transition', async () => {
      const createTool = new RetryableCreateDocument(1);

      const executor = new BacktrackingMockExecutor([
        {
          content: 'Creating.',
          tool_calls: [{
            id: 'call_001', name: 'createDocument',
            arguments: { dataModelName: 'travel_request', dmoData: '{}' },
          }],
        },
        {
          content: 'Failed, asking user.',
          tool_calls: [{
            id: 'call_002', name: 'request_info',
            arguments: {
              errorMessage: 'Validation Error: Missing StartDate, EndDate',
              failureInfo: 'Attempt 1: User provided no dates.',
            },
          }],
        },
      ]);

      const states = [
        createGatherInfoState({ isTerminal: true }), // terminal: no transitions, stops here
        createCreateState(),
        createActionCompleteState(),
      ];

      const agent = new StateMachineAgent(states, 'travel_request_create', 5, [createTool.getTool()], executor, 'TestAgent');
      await agent.execute();

      // After request_info transition, state should be gather_info
      expect(agent.getCurrentState()).toBe('travel_request_gather_info');

      const stateParams = agent.getStateParameters();

      // errorMessage should be set from the request_info tool call
      const errorMessage = stateParams.get('errorMessage');
      expect(errorMessage).toBeDefined();
      expect(String(errorMessage)).toContain('Missing StartDate');

      // failureInfo should be set from the request_info tool call
      const failureInfo = stateParams.get('failureInfo');
      expect(failureInfo).toBeDefined();
      expect(String(failureInfo)).toContain('Attempt 1');

      // Verify prompt interpolation includes the error context
      const gatherInfoState = (agent as any).states.get('travel_request_gather_info');
      const interpolatedPrompt = await (agent as any).getPromptForState(gatherInfoState);
      expect(interpolatedPrompt).toContain('IMPORTANT:');
      expect(interpolatedPrompt).toContain('Missing StartDate');
      expect(interpolatedPrompt).toContain('PREVIOUS ATTEMPT');
      expect(interpolatedPrompt).toContain('Attempt 1: User provided no dates');
    });
  });

  describe('Test 4: State transition history through backtracking', () => {
    it('should correctly traverse create → gather_info → create → action_complete', async () => {
      const createTool = new RetryableCreateDocument(1);

      const executor = new BacktrackingMockExecutor([
        {
          content: 'Creating.',
          tool_calls: [{
            id: 'call_001', name: 'createDocument',
            arguments: { dataModelName: 'travel_request', dmoData: '{}' },
          }],
        },
        {
          content: 'Failed.',
          tool_calls: [{
            id: 'call_002', name: 'request_info',
            arguments: {
              errorMessage: 'Validation Error: Missing dates',
              failureInfo: 'Attempt 1 failed.',
            },
          }],
        },
        {
          content: 'Retrying.',
          tool_calls: [{
            id: 'call_003', name: 'create_document',
            arguments: { userTripDescription: 'Corrected data' },
          }],
        },
        { content: 'Sentinel after create_document transition.' },
        {
          content: 'Creating with corrected data.',
          tool_calls: [{
            id: 'call_004', name: 'createDocument',
            arguments: {
              dataModelName: 'travel_request',
              dmoData: '{"fields":{"StartDate":{"date":"2026-03-23 00:00:00"},"EndDate":{"date":"2026-03-27 00:00:00"}}}',
            },
          }],
        },
        {
          content: 'Done.',
          tool_calls: [{
            id: 'call_005', name: 'done',
            arguments: { actionResult: 'Success' },
          }],
        },
        { content: 'Sentinel after done transition.' },
      ]);

      const states = [
        createGatherInfoState(),
        createCreateState(),
        createActionCompleteState(),
      ];

      const agent = new StateMachineAgent(states, 'travel_request_create', 10, [createTool.getTool()], executor, 'TestAgent');
      await agent.execute();

      // Final state: action_complete
      expect(agent.getCurrentState()).toBe('action_complete');
      // 2 createDocument calls (1 fail, 1 success)
      expect(createTool.getCallCount()).toBe(2);
      // Final result
      expect(String(agent.getStateParameters().get('actionResult'))).toBe('Success');
    });
  });

  describe('Test 5: Tool error message is preserved in LLM conversation history', () => {
    it('should register [TOOL_ERROR] as a tool message visible to LLM', async () => {
      const createTool = new RetryableCreateDocument(1);

      const executor = new BacktrackingMockExecutor([
        {
          content: 'Creating.',
          tool_calls: [{
            id: 'call_001', name: 'createDocument',
            arguments: { dataModelName: 'travel_request', dmoData: '{}' },
          }],
        },
        {
          content: 'Failed.',
          tool_calls: [{
            id: 'call_002', name: 'request_info',
            arguments: {
              errorMessage: 'Validation Error',
              failureInfo: 'Failed attempt.',
            },
          }],
        },
      ]);

      const states = [
        createGatherInfoState({ withErrorPrompt: false, isTerminal: true }), // terminal, no error prompt
        createCreateState(),
        createActionCompleteState(),
      ];

      const agent = new StateMachineAgent(states, 'travel_request_create', 5, [createTool.getTool()], executor, 'TestAgent');
      await agent.execute();

      // Check that the executor's message history contains the tool error
      const messages = executor.getMessages();
      const toolMessages = messages.filter((m: any) => m.role === 'tool');
      expect(toolMessages.length).toBeGreaterThanOrEqual(2);

      // First tool message should be the [TOOL_ERROR] from createDocument
      const firstToolMsg = toolMessages[0] as { content: string };
      expect(firstToolMsg.content).toMatch(/\[TOOL_ERROR\]/);
      expect(firstToolMsg.content).toContain('Missing required fields');

      // Second tool message should be the transition response
      const secondToolMsg = toolMessages[1] as { content: string };
      expect(secondToolMsg.content).toContain('Transitioned to');
    });
  });
});
