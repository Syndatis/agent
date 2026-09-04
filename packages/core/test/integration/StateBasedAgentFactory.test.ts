import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory';
import { LLMExecutor } from '../../src/classes/LLMExecutor';
import type { StateGraphConfig } from '../../src/types/state-machine';
import {
  createTestExecutor,
  shouldRunIntegrationTests,
  getTestTimeout,
  getTestConnectionDescription
} from '../helpers/testConnectionHelper';

/**
 * Tests for StateBasedAgentFactory with new state machine implementation.
 *
 * This tests the 6 new state types:
 * - SimpleTask: LLM performs a task with specific abilities
 * - Foreach: Iterates over a collection
 * - Decision: Branches based on conditions or LLM choice
 * - HumanInTheLoop: Pauses for human interaction
 * - Operation: LLM must call a specific transition with parameters
 * - End: Terminal state
 *
 * Requires TEST_CONNECTION_ID in ~/.synagent/.env
 */

const TEST_TIMEOUT = getTestTimeout();

// Test executor loaded from connection config
let testExecutor: LLMExecutor | null = null;

function createRealExecutor(): LLMExecutor {
  if (!testExecutor) {
    throw new Error('Test executor not initialized. Ensure TEST_CONNECTION_ID is configured.');
  }
  return testExecutor;
}

describe.runIf(shouldRunIntegrationTests())('StateBasedAgentFactory', () => {
  let factory: StateBasedAgentFactory;

  beforeAll(async () => {
    testExecutor = await createTestExecutor();
    if (!testExecutor) {
      throw new Error('TEST_CONNECTION_ID is configured, but its executor could not be created');
    }
    const connectionDesc = await getTestConnectionDescription();
    console.log(`Running factory tests with: ${connectionDesc}`);
  });

  beforeEach(() => {
    factory = new StateBasedAgentFactory();
  });

  describe('Simple Workflows', () => {
    it('should create agent with SimpleTask and End states', async () => {
      const config: StateGraphConfig = {
        name: 'SimpleWorkflow',
        version: '1.0.0',
        initialState: 'task',
        states: [
          {
            type: 'SimpleTask',
            name: 'task',
            description: 'Perform a simple task',
            prompt: 'Complete the task',
            abilities: [],
            transitions: [
              { name: 'complete', target: 'end', llmVisible: true, description: 'Mark task as complete' }
            ]
          },
          {
            type: 'End',
            name: 'end',
            description: 'Workflow complete',
            successMessage: 'Task completed successfully'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });
      agent.getExecutor().setName("SimpleWorkflowTestExecutor");

      await agent.execute();
      expect(agent.getCurrentState()).toBe('end');
    }, TEST_TIMEOUT);

    it('should create agent with ability-based tool filtering', async () => {
      const config: StateGraphConfig = {
        name: 'AbilityFilteringWorkflow',
        version: '1.0.0',
        initialState: 'read_files',
        states: [
          {
            type: 'SimpleTask',
            name: 'read_files',
            description: 'Read files from disk',
            prompt: 'Read the configuration files',
            abilities: ['file:read'], // Only file reading tools available
            transitions: [
              { name: 'done', target: 'end', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'end',
            description: 'Workflow complete'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });
      expect(agent.getCurrentState()).toBe('read_files');

      // Verify that abilities are configured
      const states = agent.getStates();
      const readFilesState = states.find(s => s.name === 'read_files');
      expect(readFilesState).toBeDefined();
    }, TEST_TIMEOUT);
  });

  describe('Foreach State', () => {
    it('should iterate over a collection using provider', async () => {
      const config: StateGraphConfig = {
        name: 'ForeachWorkflow',
        version: '1.0.0',
        initialState: 'loop',
        states: [
          {
            type: 'Foreach',
            name: 'loop',
            description: 'Iterate over items',
            collectionProvider: {
              type: 'expression',
              expression: 'params.get("items") || []'
            },
            iteratorParam: 'currentItem',
            indexParam: 'index',
            repeatTransition: 'process',
            finishTransition: 'end'
          },
          {
            type: 'SimpleTask',
            name: 'process',
            description: 'Process each item',
            prompt: 'Process item: ${currentItem}',
            abilities: [],
            transitions: [
              { name: 'next', target: 'loop', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'end',
            description: 'All items processed'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });
      await agent.execute({ items: ['apple', 'banana', 'cherry'] });

      expect(agent.getCurrentState()).toBe('end');
      expect(agent.getStateParameters().get('index')).toBe(3);
    }, TEST_TIMEOUT);

    it('should handle empty collection gracefully', async () => {
      const config: StateGraphConfig = {
        name: 'EmptyForeachWorkflow',
        version: '1.0.0',
        initialState: 'loop',
        states: [
          {
            type: 'Foreach',
            name: 'loop',
            description: 'Iterate over empty collection',
            collectionProvider: {
              type: 'expression',
              expression: '[]'
            },
            iteratorParam: 'item',
            repeatTransition: 'process',
            finishTransition: 'end'
          },
          {
            type: 'SimpleTask',
            name: 'process',
            description: 'Process item',
            prompt: 'Process ${item}',
            abilities: [],
            transitions: [{ name: 'next', target: 'loop', llmVisible: true }]
          },
          {
            type: 'End',
            name: 'end',
            description: 'Done'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });
      await agent.execute();

      expect(agent.getCurrentState()).toBe('end');
    }, TEST_TIMEOUT);
  });

  describe('Decision State', () => {
    it('should handle auto decision mode with conditions', async () => {
      const config: StateGraphConfig = {
        name: 'AutoDecisionWorkflow',
        version: '1.0.0',
        initialState: 'check',
        states: [
          {
            type: 'Decision',
            name: 'check',
            description: 'Check value and branch',
            mode: 'auto',
            decisionProvider: {
              type: 'expression',
              expression: 'params.get("value")'
            },
            transitions: [
              { name: 'high', target: 'high_path', condition: 'result > 10' },
              { name: 'low', target: 'low_path', condition: 'result <= 10' }
            ]
          },
          {
            type: 'End',
            name: 'high_path',
            description: 'High value path',
            successMessage: 'Value was high'
          },
          {
            type: 'End',
            name: 'low_path',
            description: 'Low value path',
            successMessage: 'Value was low'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });
      await agent.execute({ value: 15 });

      expect(agent.getCurrentState()).toBe('high_path');
    }, TEST_TIMEOUT);

    it('should handle manual decision mode with LLM choice', async () => {
      const config: StateGraphConfig = {
        name: 'ManualDecisionWorkflow',
        version: '1.0.0',
        initialState: 'decide',
        states: [
          {
            type: 'Decision',
            name: 'decide',
            description: 'LLM makes a choice',
            mode: 'manual',
            decisionPrompt: 'Choose the best option based on context: ${context}',
            abilities: [],
            transitions: [
              { name: 'option_a', target: 'path_a', llmVisible: true, description: 'Choose option A' },
              { name: 'option_b', target: 'path_b', llmVisible: true, description: 'Choose option B' }
            ]
          },
          {
            type: 'End',
            name: 'path_a',
            description: 'Option A selected'
          },
          {
            type: 'End',
            name: 'path_b',
            description: 'Option B selected'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });
      await agent.execute({ context: 'favor option B' });

      // LLM should choose one of the paths
      expect(['path_a', 'path_b']).toContain(agent.getCurrentState());
    }, TEST_TIMEOUT);
  });

  describe('Operation State', () => {
    it('should require LLM to call specific transition with parameters', async () => {
      const config: StateGraphConfig = {
        name: 'OperationWorkflow',
        version: '1.0.0',
        initialState: 'summarize',
        states: [
          {
            type: 'Operation',
            name: 'summarize',
            description: 'Create a summary',
            prompt: 'Create a brief summary of the document: ${document}',
            abilities: [],
            requiredTransition: 'submit_summary',
            requiredParams: [
              { name: 'summary', type: 'string', description: 'The summary text', required: true },
              { name: 'wordCount', type: 'number', description: 'Number of words', required: true }
            ],
            targetState: 'review'
          },
          {
            type: 'SimpleTask',
            name: 'review',
            description: 'Review the summary',
            prompt: 'Review summary: ${summary} (${wordCount} words)',
            abilities: [],
            transitions: [
              { name: 'approve', target: 'end', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'end',
            description: 'Summary approved'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });
      await agent.execute({ document: 'A long document about AI.' });

      // Should have transitioned through the states
      expect(['review', 'end']).toContain(agent.getCurrentState());

      // Should have captured the summary parameters
      const summary = agent.getStateParameters().get('summary');
      expect(summary).toBeDefined();
    }, TEST_TIMEOUT);
  });

  describe('Error Handling', () => {
    it('should transition to error state on failure', async () => {
      const config: StateGraphConfig = {
        name: 'ErrorHandlingWorkflow',
        version: '1.0.0',
        initialState: 'risky_task',
        states: [
          {
            type: 'SimpleTask',
            name: 'risky_task',
            description: 'A task that might fail',
            prompt: 'Perform risky operation',
            abilities: [],
            errorTransition: 'error_handler',
            maxRetries: 2,
            transitions: [
              { name: 'success', target: 'end', llmVisible: true }
            ]
          },
          {
            type: 'SimpleTask',
            name: 'error_handler',
            description: 'Handle the error',
            prompt: 'Recover from error',
            abilities: [],
            transitions: [
              { name: 'retry', target: 'risky_task', llmVisible: true },
              { name: 'give_up', target: 'failed', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'failed',
            description: 'Task failed',
            successMessage: 'Task could not be completed'
          },
          {
            type: 'End',
            name: 'end',
            description: 'Task succeeded'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });

      // This should complete without throwing
      await agent.execute();

      expect(['error_handler', 'failed', 'end']).toContain(agent.getCurrentState());
    }, TEST_TIMEOUT);

    it('should enforce maxRetries limit', async () => {
      const config: StateGraphConfig = {
        name: 'RetryLimitWorkflow',
        version: '1.0.0',
        initialState: 'failing_task',
        maxIterations: 5,
        states: [
          {
            type: 'SimpleTask',
            name: 'failing_task',
            description: 'Task that keeps failing',
            prompt: 'Try to complete the task',
            abilities: [],
            errorTransition: 'failing_task', // Retry same state
            maxRetries: 2,
            transitions: [
              { name: 'success', target: 'end', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'end',
            description: 'Completed'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });
      await agent.execute();

      // Should have stopped after maxRetries or maxIterations
      expect(agent.getIterationCount()).toBeLessThanOrEqual(5);
    }, TEST_TIMEOUT);
  });

  describe('Parameter Mapping', () => {
    it('should map parameters between states', async () => {
      const config: StateGraphConfig = {
        name: 'ParameterMappingWorkflow',
        version: '1.0.0',
        initialState: 'gather',
        states: [
          {
            type: 'SimpleTask',
            name: 'gather',
            description: 'Gather information',
            prompt: 'Gather user data',
            abilities: [],
            transitions: [
              {
                name: 'proceed',
                target: 'process',
                llmVisible: true,
                parameterMappings: {
                  'userData': 'inputData',
                  'timestamp': 'createdAt'
                }
              }
            ]
          },
          {
            type: 'SimpleTask',
            name: 'process',
            description: 'Process the data',
            prompt: 'Process inputData: ${inputData} created at ${createdAt}',
            abilities: [],
            transitions: [
              { name: 'done', target: 'end', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'end',
            description: 'Processing complete'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });

      // Set initial parameters
      agent.getStateParameters().set('userData', 'John Doe');
      agent.getStateParameters().set('timestamp', '2024-01-01');

      await agent.execute();

      // Parameters should be mapped
      expect(agent.getStateParameters().get('inputData')).toBe('John Doe');
      expect(agent.getStateParameters().get('createdAt')).toBe('2024-01-01');
    }, TEST_TIMEOUT);
  });

  describe('History Modes', () => {
    it('should clear history when historyMode is "clear"', async () => {
      const config: StateGraphConfig = {
        name: 'ClearHistoryWorkflow',
        version: '1.0.0',
        initialState: 'first',
        defaultHistoryMode: 'clear',
        states: [
          {
            type: 'SimpleTask',
            name: 'first',
            description: 'First task',
            prompt: 'First task prompt',
            abilities: [],
            historyMode: 'clear',
            transitions: [
              { name: 'next', target: 'second', llmVisible: true }
            ]
          },
          {
            type: 'SimpleTask',
            name: 'second',
            description: 'Second task',
            prompt: 'Second task prompt (history should be cleared)',
            abilities: [],
            transitions: [
              { name: 'finish', target: 'end', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'end',
            description: 'Complete'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });
      await agent.execute();

      // Verify state transitions worked
      expect(agent.getCurrentState()).toBe('end');
    }, TEST_TIMEOUT);

    it('should retain history when historyMode is "retain"', async () => {
      const config: StateGraphConfig = {
        name: 'RetainHistoryWorkflow',
        version: '1.0.0',
        initialState: 'first',
        defaultHistoryMode: 'retain',
        states: [
          {
            type: 'SimpleTask',
            name: 'first',
            description: 'First task',
            prompt: 'Remember this: ${secret}',
            abilities: [],
            historyMode: 'retain',
            transitions: [
              { name: 'next', target: 'second', llmVisible: true }
            ]
          },
          {
            type: 'SimpleTask',
            name: 'second',
            description: 'Second task',
            prompt: 'Recall what I told you earlier',
            abilities: [],
            historyMode: 'retain',
            transitions: [
              { name: 'finish', target: 'end', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'end',
            description: 'Complete'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });
      await agent.execute({ secret: 'classified information' });

      expect(agent.getCurrentState()).toBe('end');
    }, TEST_TIMEOUT);
  });

  describe('Complex Workflows', () => {
    it('should handle multi-stage workflow with multiple state types', async () => {
      const config: StateGraphConfig = {
        name: 'ComplexWorkflow',
        version: '1.0.0',
        initialState: 'gather_requirements',
        maxIterations: 20,
        states: [
          {
            type: 'SimpleTask',
            name: 'gather_requirements',
            description: 'Gather requirements from user',
            prompt: 'What features do you need? Requirements: ${requirements}',
            abilities: [],
            transitions: [
              { name: 'proceed', target: 'validate', llmVisible: true }
            ]
          },
          {
            type: 'Decision',
            name: 'validate',
            description: 'Validate requirements',
            mode: 'auto',
            decisionProvider: {
              type: 'expression',
              expression: '(params.get("requirements") || "").length > 10'
            },
            transitions: [
              { name: 'valid', target: 'process_items', condition: 'result === true' },
              { name: 'invalid', target: 'gather_requirements', condition: 'result !== true' }
            ]
          },
          {
            type: 'Foreach',
            name: 'process_items',
            description: 'Process each requirement',
            collectionProvider: {
              type: 'expression',
              expression: '(params.get("requirements") || "").split(",").map(s => s.trim())'
            },
            iteratorParam: 'requirement',
            repeatTransition: 'implement',
            finishTransition: 'review'
          },
          {
            type: 'SimpleTask',
            name: 'implement',
            description: 'Implement requirement',
            prompt: 'Implement: ${requirement}',
            abilities: [],
            transitions: [
              { name: 'done', target: 'process_items', llmVisible: true }
            ]
          },
          {
            type: 'Operation',
            name: 'review',
            description: 'Create review summary',
            prompt: 'Create a summary of implemented features',
            abilities: [],
            requiredTransition: 'submit_review',
            requiredParams: [
              { name: 'summary', type: 'string', description: 'Review summary', required: true }
            ],
            targetState: 'end'
          },
          {
            type: 'End',
            name: 'end',
            description: 'Workflow complete',
            outputParams: ['summary'],
            successMessage: 'All requirements implemented'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: createRealExecutor() });
      await agent.execute({ requirements: 'auth, dashboard, reports' });

      expect(agent.getCurrentState()).toBe('end');
    }, TEST_TIMEOUT);
  });
});
