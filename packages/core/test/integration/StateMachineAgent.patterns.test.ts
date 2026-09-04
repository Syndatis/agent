import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory';
import { LLMExecutor } from '../../src/classes/LLMExecutor';
import { ConsoleInstrumentation } from '../../src/lib/ConsoleInstrumentation';
import type { StateGraphConfig } from '../../src/types/state-machine';
import {
  createTestExecutor,
  shouldRunIntegrationTests,
  getTestTimeout,
  getTestConnectionDescription
} from '../helpers/testConnectionHelper';

/**
 * Tests for common state machine patterns using the new implementation.
 *
 * These tests demonstrate typical workflow patterns:
 * - Foreach iteration
 * - Conditional branching
 * - Error retry logic
 *
 * Requires TEST_CONNECTION_ID in ~/.synagent/.env
 */

const TEST_TIMEOUT = getTestTimeout();

describe.runIf(shouldRunIntegrationTests())('StateMachineAgent Patterns', () => {
  let executor: LLMExecutor | null;
  let factory: StateBasedAgentFactory;

  beforeAll(async () => {
    executor = await createTestExecutor();
    if (!executor) {
      throw new Error('TEST_CONNECTION_ID is configured, but its executor could not be created');
    }
    const connectionDesc = await getTestConnectionDescription();
    console.log(`Running pattern tests with: ${connectionDesc}`);
  });

  beforeEach(() => {
    factory = new StateBasedAgentFactory();
  });

  describe('Foreach Pattern', () => {
    it('should iterate over each item in the collection', async () => {
      const config: StateGraphConfig = {
        name: 'ForeachIterationPattern',
        version: '1.0.0',
        initialState: 'loop',
        states: [
          {
            type: 'Foreach',
            name: 'loop',
            description: 'Iterate over array items',
            collectionProvider: {
              type: 'expression',
              expression: 'params.get("myArray") || []'
            },
            iteratorParam: 'currentItem',
            indexParam: 'index',
            repeatTransition: 'process',
            finishTransition: 'finish'
          },
          {
            type: 'SimpleTask',
            name: 'process',
            description: 'Process each item',
            prompt: 'Processing item: ${currentItem} at index ${index}. Call next when done.',
            abilities: [],
            transitions: [
              { name: 'next', target: 'loop', llmVisible: true, description: 'Continue to next item' }
            ]
          },
          {
            type: 'End',
            name: 'finish',
            description: 'All items processed'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());
      agent.getExecutor().setSystemPrompt(
        "Process each item and call the 'next' tool to continue. Use valid JSON format."
      );

      await agent.execute({ myArray: ['apple', 'banana'] });

      expect(agent.getCurrentState()).toBe('finish');
      // Final index should be 2 (iterated twice: 0 and 1, then incremented to 2)
      expect(agent.getStateParameters().get('index')).toBe(2);
    }, TEST_TIMEOUT);

    it('should handle empty collections', async () => {
      const config: StateGraphConfig = {
        name: 'EmptyForeachPattern',
        version: '1.0.0',
        initialState: 'loop',
        states: [
          {
            type: 'Foreach',
            name: 'loop',
            description: 'Iterate empty collection',
            collectionProvider: {
              type: 'expression',
              expression: '[]'
            },
            iteratorParam: 'item',
            repeatTransition: 'process',
            finishTransition: 'done'
          },
          {
            type: 'SimpleTask',
            name: 'process',
            description: 'Process',
            prompt: 'Process ${item}',
            abilities: [],
            transitions: [{ name: 'next', target: 'loop', llmVisible: true }]
          },
          {
            type: 'End',
            name: 'done',
            description: 'Done'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute();

      // Should transition directly to finish since collection is empty
      expect(agent.getCurrentState()).toBe('done');
    }, TEST_TIMEOUT);
  });

  describe('Conditional Decision Pattern', () => {
    it('should transition to true state when condition is true', async () => {
      const config: StateGraphConfig = {
        name: 'TrueConditionPattern',
        version: '1.0.0',
        initialState: 'decision',
        states: [
          {
            type: 'Decision',
            name: 'decision',
            description: 'Make decision based on value',
            mode: 'auto',
            decisionProvider: {
              type: 'expression',
              expression: 'params.get("value") === true'
            },
            transitions: [
              { name: 'true_branch', target: 'true_state', condition: 'result === true' },
              { name: 'false_branch', target: 'false_state', condition: 'result !== true' }
            ]
          },
          {
            type: 'End',
            name: 'true_state',
            description: 'True branch'
          },
          {
            type: 'End',
            name: 'false_state',
            description: 'False branch'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute({ value: true });

      expect(agent.getCurrentState()).toBe('true_state');
    }, TEST_TIMEOUT);

    it('should transition to false state when condition is false', async () => {
      const config: StateGraphConfig = {
        name: 'FalseConditionPattern',
        version: '1.0.0',
        initialState: 'decision',
        states: [
          {
            type: 'Decision',
            name: 'decision',
            description: 'Make decision',
            mode: 'auto',
            decisionProvider: {
              type: 'expression',
              expression: 'params.get("value") === true'
            },
            transitions: [
              { name: 'true_branch', target: 'true_state', condition: 'result === true' },
              { name: 'false_branch', target: 'false_state', condition: 'result !== true' }
            ]
          },
          {
            type: 'End',
            name: 'true_state',
            description: 'True'
          },
          {
            type: 'End',
            name: 'false_state',
            description: 'False'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute({ value: false });

      expect(agent.getCurrentState()).toBe('false_state');
    }, TEST_TIMEOUT);

    it('should use manual decision mode for LLM choice', async () => {
      const config: StateGraphConfig = {
        name: 'ManualDecisionPattern',
        version: '1.0.0',
        initialState: 'decide',
        states: [
          {
            type: 'Decision',
            name: 'decide',
            description: 'LLM chooses path',
            mode: 'manual',
            decisionPrompt: 'Choose the best path based on the input: ${input}',
            abilities: [],
            transitions: [
              { name: 'path_a', target: 'option_a', llmVisible: true, description: 'Choose path A' },
              { name: 'path_b', target: 'option_b', llmVisible: true, description: 'Choose path B' }
            ]
          },
          {
            type: 'End',
            name: 'option_a',
            description: 'Option A'
          },
          {
            type: 'End',
            name: 'option_b',
            description: 'Option B'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute({ input: 'suggest path B' });

      // LLM should choose one of the paths
      expect(['option_a', 'option_b']).toContain(agent.getCurrentState());
    }, TEST_TIMEOUT);
  });

  describe('Retry Pattern', () => {
    it('should retry on error up to maxRetries', async () => {
      const config: StateGraphConfig = {
        name: 'RetryPattern',
        version: '1.0.0',
        initialState: 'attempt',
        maxIterations: 10,
        states: [
          {
            type: 'SimpleTask',
            name: 'attempt',
            description: 'Attempt risky operation',
            prompt: 'Try to complete the operation. This may fail.',
            abilities: [],
            errorTransition: 'check_retries',
            maxRetries: 3,
            transitions: [
              { name: 'success', target: 'complete', llmVisible: true }
            ]
          },
          {
            type: 'Decision',
            name: 'check_retries',
            description: 'Check if should retry',
            mode: 'auto',
            decisionProvider: {
              type: 'expression',
              expression: '(params.get("retryCount") || 0) < 3'
            },
            transitions: [
              { name: 'retry', target: 'attempt', condition: 'result === true' },
              { name: 'fail', target: 'failed', condition: 'result !== true' }
            ]
          },
          {
            type: 'End',
            name: 'complete',
            description: 'Operation succeeded'
          },
          {
            type: 'End',
            name: 'failed',
            description: 'Operation failed after retries'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute();

      // Should either succeed or fail after retries
      expect(['check_retries', 'complete', 'failed']).toContain(agent.getCurrentState());
    }, TEST_TIMEOUT);
  });

  describe('Operation Pattern', () => {
    it('should require LLM to provide structured output', async () => {
      const config: StateGraphConfig = {
        name: 'OperationPattern',
        version: '1.0.0',
        initialState: 'analyze',
        states: [
          {
            type: 'Operation',
            name: 'analyze',
            description: 'Analyze data and provide results',
            prompt: 'Analyze this data: ${data}. Provide analysis and confidence score.',
            abilities: [],
            requiredTransition: 'submit_analysis',
            requiredParams: [
              { name: 'analysis', type: 'string', description: 'Analysis result', required: true },
              { name: 'confidence', type: 'number', description: 'Confidence score 0-100', required: true }
            ],
            targetState: 'review'
          },
          {
            type: 'SimpleTask',
            name: 'review',
            description: 'Review analysis',
            prompt: 'Analysis: ${analysis} (confidence: ${confidence}%). Accept or reject.',
            abilities: [],
            transitions: [
              { name: 'accept', target: 'done', llmVisible: true },
              { name: 'reject', target: 'analyze', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'done',
            description: 'Analysis complete',
            outputParams: ['analysis', 'confidence']
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute({ data: 'sample data for analysis' });

      // Should progress through the workflow
      expect(['analyze', 'review', 'done']).toContain(agent.getCurrentState());

      // If completed, should have output params
      if (agent.getCurrentState() === 'done') {
        expect(agent.getStateParameters().has('analysis')).toBe(true);
        expect(agent.getStateParameters().has('confidence')).toBe(true);
      }
    }, TEST_TIMEOUT);
  });

  describe('Multi-stage Workflow Pattern', () => {
    it('should combine multiple state types in complex workflow', async () => {
      const config: StateGraphConfig = {
        name: 'ComplexMultiStagePattern',
        version: '1.0.0',
        initialState: 'validate_input',
        maxIterations: 30,
        states: [
          // Stage 1: Validate input
          {
            type: 'Decision',
            name: 'validate_input',
            description: 'Validate input data',
            mode: 'auto',
            decisionProvider: {
              type: 'expression',
              expression: '(params.get("items") || []).length > 0'
            },
            transitions: [
              { name: 'valid', target: 'process_items', condition: 'result === true' },
              { name: 'invalid', target: 'error_no_items', condition: 'result !== true' }
            ]
          },
          // Stage 2: Process each item
          {
            type: 'Foreach',
            name: 'process_items',
            description: 'Process all items',
            collectionProvider: {
              type: 'expression',
              expression: 'params.get("items") || []'
            },
            iteratorParam: 'item',
            repeatTransition: 'transform_item',
            finishTransition: 'generate_summary'
          },
          {
            type: 'SimpleTask',
            name: 'transform_item',
            description: 'Transform item',
            prompt: 'Transform item: ${item}',
            abilities: [],
            transitions: [
              { name: 'done', target: 'process_items', llmVisible: true }
            ]
          },
          // Stage 3: Generate summary
          {
            type: 'Operation',
            name: 'generate_summary',
            description: 'Create summary of processed items',
            prompt: 'Create a summary of the processing results',
            abilities: [],
            requiredTransition: 'submit_summary',
            requiredParams: [
              { name: 'summary', type: 'string', description: 'Processing summary', required: true }
            ],
            targetState: 'complete'
          },
          // Terminal states
          {
            type: 'End',
            name: 'complete',
            description: 'Workflow complete',
            outputParams: ['summary'],
            successMessage: 'All items processed successfully'
          },
          {
            type: 'End',
            name: 'error_no_items',
            description: 'Error: no items to process',
            successMessage: 'No items provided'
          }
        ]
      };

      // Test with valid items
      const agentValid = factory.createAgent(config, { executor: executor! });
      agentValid.setInstrumentation(new ConsoleInstrumentation());

      await agentValid.execute({ items: ['item1', 'item2'] });

      expect(['transform_item', 'generate_summary', 'complete']).toContain(agentValid.getCurrentState());

      // Test with no items
      const agentInvalid = factory.createAgent(config, { executor: executor! });
      agentInvalid.setInstrumentation(new ConsoleInstrumentation());

      await agentInvalid.execute({ items: [] });

      expect(agentInvalid.getCurrentState()).toBe('error_no_items');
    }, TEST_TIMEOUT);
  });
});
