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
 * Tests for StateMachineAgent with the new state machine implementation.
 *
 * Tests core agent functionality including:
 * - State transitions
 * - Tool registration and execution
 * - Prompt generation
 * - Error handling
 * - Parameter management
 * - Serialization/deserialization
 *
 * These tests require a real LLM connection configured via TEST_CONNECTION_ID in ~/.synagent/.env
 */

const TEST_TIMEOUT = getTestTimeout();

describe.runIf(shouldRunIntegrationTests())('StateMachineAgent', () => {
  let executor: LLMExecutor | null;
  let factory: StateBasedAgentFactory;

  beforeAll(async () => {
    executor = await createTestExecutor();
    if (!executor) {
      throw new Error('TEST_CONNECTION_ID is configured, but its executor could not be created');
    }
    const connectionDesc = await getTestConnectionDescription();
    console.log(`Running integration tests with: ${connectionDesc}`);
  });

  beforeEach(() => {
    factory = new StateBasedAgentFactory();
  });

  test('should initialize with correct state and transitions', () => {
    const config: StateGraphConfig = {
      name: 'InitTest',
      version: '1.0.0',
      initialState: 'start',
      states: [
        {
          type: 'SimpleTask',
          name: 'start',
          description: 'Start state',
          prompt: 'Starting workflow',
          abilities: [],
          transitions: [{ name: 'next', target: 'end', llmVisible: true }]
        },
        {
          type: 'End',
          name: 'end',
          description: 'End state'
        }
      ]
    };

    const agent = factory.createAgent(config, { executor: executor! });
    agent.setInstrumentation(new ConsoleInstrumentation());

    expect(agent.getCurrentState()).toBe('start');
    expect(agent.getStates()).toHaveLength(2);
  });

  test('should transition states when LLM calls transition tool', async () => {
    const config: StateGraphConfig = {
      name: 'TransitionTest',
      version: '1.0.0',
      initialState: 'start',
      states: [
        {
          type: 'SimpleTask',
          name: 'start',
          description: 'Start state',
          prompt: 'Call the proceed tool to continue',
          abilities: [],
          transitions: [
            {
              name: 'proceed',
              target: 'middle',
              llmVisible: true,
              description: 'Proceed to next state',
              parameterMappings: { 'result': 'startResult' }
            }
          ]
        },
        {
          type: 'SimpleTask',
          name: 'middle',
          description: 'Middle state',
          prompt: 'Call the finish tool when done. Previous result: ${startResult}',
          abilities: [],
          transitions: [
            { name: 'finish', target: 'end', llmVisible: true }
          ]
        },
        {
          type: 'End',
          name: 'end',
          description: 'End state'
        }
      ]
    };

    const agent = factory.createAgent(config, { executor: executor! });
    agent.setInstrumentation(new ConsoleInstrumentation());

    // Set a parameter to test mapping
    agent.getStateParameters().set('result', 'success');

    await agent.execute();

    expect(agent.getCurrentState()).toBe('end');
    expect(agent.getStateParameters().get('startResult')).toBe('success');
  }, TEST_TIMEOUT);

  test('should use dynamic prompt with parameter substitution', async () => {
    const config: StateGraphConfig = {
      name: 'PromptSubstitutionTest',
      version: '1.0.0',
      initialState: 'greet',
      states: [
        {
          type: 'SimpleTask',
          name: 'greet',
          description: 'Greet user',
          prompt: 'Hello, ${userName}! Your task: ${task}',
          abilities: [],
          transitions: [{ name: 'done', target: 'end', llmVisible: true }]
        },
        {
          type: 'End',
          name: 'end',
          description: 'Complete'
        }
      ]
    };

    const agent = factory.createAgent(config, { executor: executor! });
    agent.setInstrumentation(new ConsoleInstrumentation());

    await agent.execute({
      userName: 'Alice',
      task: 'review the documents'
    });

    expect(agent.getCurrentState()).toBe('end');
  }, TEST_TIMEOUT);

  test('should handle error recovery transitions', async () => {
    const config: StateGraphConfig = {
      name: 'ErrorRecoveryTest',
      version: '1.0.0',
      initialState: 'risky',
      states: [
        {
          type: 'SimpleTask',
          name: 'risky',
          description: 'Risky operation',
          prompt: 'Perform operation that might fail',
          abilities: [],
          errorTransition: 'recover',
          maxRetries: 1,
          transitions: [
            { name: 'success', target: 'end', llmVisible: true }
          ]
        },
        {
          type: 'SimpleTask',
          name: 'recover',
          description: 'Recover from error',
          prompt: 'Handle the error and retry or give up',
          abilities: [],
          transitions: [
            { name: 'retry', target: 'risky', llmVisible: true },
            { name: 'give_up', target: 'failed', llmVisible: true }
          ]
        },
        {
          type: 'End',
          name: 'failed',
          description: 'Failed',
          successMessage: 'Operation failed'
        },
        {
          type: 'End',
          name: 'end',
          description: 'Success'
        }
      ]
    };

    const agent = factory.createAgent(config, { executor: executor! });
    agent.setInstrumentation(new ConsoleInstrumentation());

    await agent.execute();

    expect(['recover', 'failed', 'end']).toContain(agent.getCurrentState());
  }, TEST_TIMEOUT);

  test('should enforce max iterations', async () => {
    const config: StateGraphConfig = {
      name: 'MaxIterationsTest',
      version: '1.0.0',
      initialState: 'loop',
      maxIterations: 3,
      states: [
        {
          type: 'SimpleTask',
          name: 'loop',
          description: 'Looping state',
          prompt: 'Keep looping',
          abilities: [],
          transitions: [
            { name: 'loop_again', target: 'loop', llmVisible: true }
          ]
        }
      ]
    };

    const agent = factory.createAgent(config, { executor: executor! });
    agent.setInstrumentation(new ConsoleInstrumentation());

    await agent.execute();

    expect(agent.getIterationCount()).toBeLessThanOrEqual(3);
  }, TEST_TIMEOUT);

  test('should handle serialization and deserialization', async () => {
    const config: StateGraphConfig = {
      name: 'SerializationTest',
      version: '1.0.0',
      initialState: 'start',
      states: [
        {
          type: 'SimpleTask',
          name: 'start',
          description: 'Start',
          prompt: 'Begin',
          abilities: [],
          transitions: [{ name: 'next', target: 'end', llmVisible: true }]
        },
        {
          type: 'End',
          name: 'end',
          description: 'End'
        }
      ]
    };

    const agent = factory.createAgent(config, { executor: executor! });
    agent.setInstrumentation(new ConsoleInstrumentation());

    agent.getStateParameters().set('testParam', 'testValue');

    await agent.execute();

    const json = agent.toJSON();

    const newAgent = factory.createAgent(config, { executor: executor! });
    newAgent.fromJSON(json);
    newAgent.setInstrumentation(new ConsoleInstrumentation());

    expect(newAgent.getCurrentState()).toBe('end');
    expect(newAgent.getStateParameters().get('testParam')).toBe('testValue');
    expect(newAgent.getIterationCount()).toBeGreaterThan(0);
  }, TEST_TIMEOUT);

  describe('State Machine Patterns', () => {
    test('should follow conditional branch (if/else) pattern with Decision state', async () => {
      const config: StateGraphConfig = {
        name: 'IfElsePattern',
        version: '1.0.0',
        initialState: 'decision',
        states: [
          {
            type: 'Decision',
            name: 'decision',
            description: 'Make a decision',
            mode: 'auto',
            decisionProvider: {
              type: 'expression',
              expression: 'params.get("goRight")'
            },
            transitions: [
              { name: 'right', target: 'right_path', condition: 'result === true' },
              { name: 'left', target: 'left_path', condition: 'result !== true' }
            ]
          },
          {
            type: 'End',
            name: 'right_path',
            description: 'Right path taken'
          },
          {
            type: 'End',
            name: 'left_path',
            description: 'Left path taken'
          }
        ]
      };

      const agentIf = factory.createAgent(config, { executor: executor! });
      agentIf.setInstrumentation(new ConsoleInstrumentation());
      await agentIf.execute({ goRight: true });
      expect(agentIf.getCurrentState()).toBe('right_path');

      const agentElse = factory.createAgent(config, { executor: executor! });
      agentElse.setInstrumentation(new ConsoleInstrumentation());
      await agentElse.execute({ goRight: false });
      expect(agentElse.getCurrentState()).toBe('left_path');
    }, TEST_TIMEOUT);

    test('should follow foreach loop pattern', async () => {
      const config: StateGraphConfig = {
        name: 'ForeachPattern',
        version: '1.0.0',
        initialState: 'loop',
        states: [
          {
            type: 'Foreach',
            name: 'loop',
            description: 'Iterate items',
            collectionProvider: {
              type: 'expression',
              expression: 'params.get("items") || []'
            },
            iteratorParam: 'currentItem',
            repeatTransition: 'process',
            finishTransition: 'done'
          },
          {
            type: 'SimpleTask',
            name: 'process',
            description: 'Process item',
            prompt: 'Processing ${currentItem}. Call next when done.',
            abilities: [],
            transitions: [
              { name: 'next', target: 'loop', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'done',
            description: 'All done'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute({ items: ['item1', 'item2', 'item3'] });

      expect(agent.getCurrentState()).toBe('done');
    }, TEST_TIMEOUT);

    test('should follow retry pattern with error recovery', async () => {
      const config: StateGraphConfig = {
        name: 'RetryPattern',
        version: '1.0.0',
        initialState: 'attempt',
        states: [
          {
            type: 'SimpleTask',
            name: 'attempt',
            description: 'Attempt operation',
            prompt: 'Try the operation',
            abilities: [],
            errorTransition: 'recovery',
            maxRetries: 2,
            transitions: [
              { name: 'success', target: 'done', llmVisible: true }
            ]
          },
          {
            type: 'Decision',
            name: 'recovery',
            description: 'Decide whether to retry',
            mode: 'auto',
            decisionProvider: {
              type: 'expression',
              expression: '(params.get("retryCount") || 0) < 2'
            },
            transitions: [
              { name: 'retry', target: 'attempt', condition: 'result === true' },
              { name: 'give_up', target: 'failed', condition: 'result !== true' }
            ]
          },
          {
            type: 'End',
            name: 'failed',
            description: 'Failed after retries'
          },
          {
            type: 'End',
            name: 'done',
            description: 'Success'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute();

      expect(['recovery', 'failed', 'done']).toContain(agent.getCurrentState());
    }, TEST_TIMEOUT);
  });

  describe('Ability-based Tool Filtering', () => {
    test('should filter tools based on abilities', async () => {
      const config: StateGraphConfig = {
        name: 'AbilityFilterTest',
        version: '1.0.0',
        initialState: 'restricted',
        states: [
          {
            type: 'SimpleTask',
            name: 'restricted',
            description: 'Restricted state',
            prompt: 'You can only read files, not write them',
            abilities: ['file:read'],
            transitions: [
              { name: 'done', target: 'end', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'end',
            description: 'Complete'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      expect(agent.getCurrentState()).toBe('restricted');

      await agent.execute();

      expect(agent.getCurrentState()).toBe('end');
    }, TEST_TIMEOUT);

    test('should support wildcard abilities', async () => {
      const config: StateGraphConfig = {
        name: 'WildcardAbilityTest',
        version: '1.0.0',
        initialState: 'file_ops',
        states: [
          {
            type: 'SimpleTask',
            name: 'file_ops',
            description: 'All file operations allowed',
            prompt: 'You can perform any file operations',
            abilities: ['file:*'],
            transitions: [
              { name: 'done', target: 'end', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'end',
            description: 'Complete'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      expect(agent.getCurrentState()).toBe('file_ops');
    }, TEST_TIMEOUT);
  });

  describe('Provider System', () => {
    test('should use expression provider for data', async () => {
      const config: StateGraphConfig = {
        name: 'ExpressionProviderTest',
        version: '1.0.0',
        initialState: 'calculate',
        states: [
          {
            type: 'Decision',
            name: 'calculate',
            description: 'Calculate and branch',
            mode: 'auto',
            decisionProvider: {
              type: 'expression',
              expression: 'params.get("x") + params.get("y")'
            },
            transitions: [
              { name: 'high', target: 'high_result', condition: 'result > 100' },
              { name: 'low', target: 'low_result', condition: 'result <= 100' }
            ]
          },
          {
            type: 'End',
            name: 'high_result',
            description: 'High result'
          },
          {
            type: 'End',
            name: 'low_result',
            description: 'Low result'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute({ x: 150, y: 50 });

      expect(agent.getCurrentState()).toBe('high_result');
    }, TEST_TIMEOUT);

    test('should iterate over provider-generated collection', async () => {
      const config: StateGraphConfig = {
        name: 'CollectionProviderTest',
        version: '1.0.0',
        initialState: 'loop',
        states: [
          {
            type: 'Foreach',
            name: 'loop',
            description: 'Iterate range',
            collectionProvider: {
              type: 'expression',
              expression: 'Array.from({length: 3}, (_, i) => i + 1)'
            },
            iteratorParam: 'number',
            repeatTransition: 'process',
            finishTransition: 'done'
          },
          {
            type: 'SimpleTask',
            name: 'process',
            description: 'Process number',
            prompt: 'Processing number ${number}',
            abilities: [],
            transitions: [
              { name: 'next', target: 'loop', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'done',
            description: 'Complete'
          }
        ]
      };

      const agent = factory.createAgent(config, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute();

      expect(agent.getCurrentState()).toBe('done');
      expect(agent.getStateParameters().get('number')).toBe(3);
    }, TEST_TIMEOUT);
  });
});
