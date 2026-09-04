import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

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
 * Integration test for the Coding Assistant Workflow.
 *
 * This workflow demonstrates the new state machine implementation with:
 * - SimpleTask states with ability-based tool filtering
 * - Decision states (auto mode) with executable providers
 * - Foreach loops for error correction
 * - HumanInTheLoop for feedback
 * - Operation state for structured output
 * - End state with output parameters
 *
 * Workflow stages:
 * 1. Specification - Create design document
 * 2. Preparation - Set up project
 * 3. Implementation - Code the game
 * 4. Check Correctness - Lint/compile check
 * 5. Correction Loop - Fix errors (foreach)
 * 6. Documentation - Create README
 * 7. Feedback - Human review
 * 8. Summarize - Create summary (operation)
 * 9. Finish - End state
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const TEST_TIMEOUT = getTestTimeout();

describe.runIf(shouldRunIntegrationTests())('Coding Assistant Workflow', () => {
  let executor: LLMExecutor | null;
  let factory: StateBasedAgentFactory;
  let workflowConfig: StateGraphConfig;

  beforeAll(async () => {
    executor = await createTestExecutor();
    if (!executor) {
      throw new Error('TEST_CONNECTION_ID is configured, but its executor could not be created');
    }
    const connectionDesc = await getTestConnectionDescription();
    console.log(`Running Coding Assistant Workflow tests with: ${connectionDesc}`);

    // Load the workflow configuration
    const workflowPath = join(__dirname, 'workflows', 'coding-assistant-workflow.json');
    const workflowJson = readFileSync(workflowPath, 'utf-8');
    workflowConfig = JSON.parse(workflowJson);
  });

  beforeEach(() => {
    factory = new StateBasedAgentFactory();
  });

  describe('Workflow Configuration', () => {
    it('should load and validate the workflow configuration', () => {
      expect(workflowConfig).toBeDefined();
      expect(workflowConfig.name).toBe('CodingAssistantWorkflow');
      expect(workflowConfig.states).toHaveLength(14);
      expect(workflowConfig.initialState).toBe('specification');
    });

    it('should have all required state types', () => {
      const stateTypes = workflowConfig.states.map(s => s.type);

      expect(stateTypes).toContain('SimpleTask');
      expect(stateTypes).toContain('Decision');
      expect(stateTypes).toContain('Foreach');
      expect(stateTypes).toContain('HumanInTheLoop');
      expect(stateTypes).toContain('Operation');
      expect(stateTypes).toContain('End');
    });

    it('should have proper ability restrictions on SimpleTask states', () => {
      const specificationState = workflowConfig.states.find(s => s.name === 'specification');
      expect(specificationState?.type).toBe('SimpleTask');

      if (specificationState?.type === 'SimpleTask') {
        expect(specificationState.abilities).toContain('file:read');
        expect(specificationState.abilities).toContain('file:write');
        expect(specificationState.abilities).toContain('internet:search');
        expect(specificationState.abilities).toContain('internet:scrape');
        // Should NOT have shell:exec for safety
        expect(specificationState.abilities).not.toContain('shell:exec');
      }

      const preparationState = workflowConfig.states.find(s => s.name === 'preparation');
      expect(preparationState?.type).toBe('SimpleTask');

      if (preparationState?.type === 'SimpleTask') {
        expect(preparationState.abilities).toContain('shell:exec');
      }
    });

    it('should have proper Decision states with executable providers', () => {
      const verifySpecState = workflowConfig.states.find(s => s.name === 'verify_specification');
      expect(verifySpecState?.type).toBe('Decision');

      if (verifySpecState?.type === 'Decision') {
        expect(verifySpecState.mode).toBe('auto');
        expect(verifySpecState.decisionProvider?.type).toBe('executable');
      }
    });

    it('should have Foreach loop for error correction', () => {
      const correctionLoop = workflowConfig.states.find(s => s.name === 'correction_loop');
      expect(correctionLoop?.type).toBe('Foreach');

      if (correctionLoop?.type === 'Foreach') {
        expect(correctionLoop.iteratorParam).toBe('currentErrorFile');
        expect(correctionLoop.repeatTransition).toBe('correct_file');
        expect(correctionLoop.finishTransition).toBe('check_correctness');
      }
    });

    it('should have HumanInTheLoop for feedback', () => {
      const feedbackState = workflowConfig.states.find(s => s.name === 'feedback');
      expect(feedbackState?.type).toBe('HumanInTheLoop');

      if (feedbackState?.type === 'HumanInTheLoop') {
        expect(feedbackState.options).toHaveLength(2);
        expect(feedbackState.options?.map(o => o.name)).toContain('amend');
        expect(feedbackState.options?.map(o => o.name)).toContain('approve');
      }
    });

    it('should have Operation state for summary', () => {
      const summarizeState = workflowConfig.states.find(s => s.name === 'summarize');
      expect(summarizeState?.type).toBe('Operation');

      if (summarizeState?.type === 'Operation') {
        expect(summarizeState.requiredTransition).toBe('summary');
        expect(summarizeState.requiredParams).toHaveLength(1);
        expect(summarizeState.requiredParams?.[0].name).toBe('summaryText');
        expect(summarizeState.targetState).toBe('finish');
      }
    });

    it('should have End state with output params', () => {
      const finishState = workflowConfig.states.find(s => s.name === 'finish');
      expect(finishState?.type).toBe('End');

      if (finishState?.type === 'End') {
        expect(finishState.outputParams).toContain('summaryText');
        expect(finishState.outputParams).toContain('projectFolder');
      }
    });
  });

  describe('Agent Creation', () => {
    it('should create an agent from the workflow configuration', () => {
      const agent = factory.createAgent(workflowConfig, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      expect(agent.getCurrentState()).toBe('specification');
      expect(agent.getStates()).toHaveLength(workflowConfig.states.length);
    });

    it('should initialize with correct parameters', () => {
      const agent = factory.createAgent(workflowConfig, { executor: executor! });

      // Set initial parameters
      agent.getStateParameters().set('projectFolder', '/tmp/test-game');
      agent.getStateParameters().set('gameConcept', 'A simple snake game');
      agent.getStateParameters().set('targetLanguage', 'TypeScript');
      agent.getStateParameters().set('buildCommand', 'npm run build');
      agent.getStateParameters().set('lintCommand', 'npm run lint -- --format json');

      expect(agent.getStateParameters().get('projectFolder')).toBe('/tmp/test-game');
      expect(agent.getStateParameters().get('gameConcept')).toBe('A simple snake game');
    });
  });

  describe('Workflow Execution (Simulated)', () => {
    it('should handle specification state and transition', async () => {
      // Create a simplified version for testing
      const testConfig: StateGraphConfig = {
        name: 'SpecificationTest',
        version: '1.0.0',
        initialState: 'specification',
        states: [
          {
            type: 'SimpleTask',
            name: 'specification',
            description: 'Create specification',
            prompt: 'Create a simple specification for: ${gameConcept}',
            abilities: ['file:read', 'file:write'],
            transitions: [
              { name: 'finished', target: 'end', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'end',
            description: 'Done'
          }
        ]
      };

      const agent = factory.createAgent(testConfig, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute({
        gameConcept: 'A simple number guessing game'
      });

      expect(agent.getCurrentState()).toBe('end');
    }, TEST_TIMEOUT);

    it('should handle Decision state with auto mode', async () => {
      const testConfig: StateGraphConfig = {
        name: 'DecisionTest',
        version: '1.0.0',
        initialState: 'check',
        allowTrustedExpressions: true,
        states: [
          {
            type: 'Decision',
            name: 'check',
            description: 'Check if file exists',
            mode: 'auto',
            decisionProvider: {
              type: 'expression',
              expression: '({ ready: params.get("fileExists") === true })'
            },
            transitions: [
              { name: 'ready', target: 'proceed', condition: 'result.ready === true' },
              { name: 'not_ready', target: 'retry', condition: 'result.ready !== true' }
            ]
          },
          {
            type: 'End',
            name: 'proceed',
            description: 'File exists'
          },
          {
            type: 'End',
            name: 'retry',
            description: 'File missing'
          }
        ]
      };

      // Test with file existing
      const agentReady = factory.createAgent(testConfig, { executor: executor! });
      agentReady.setInstrumentation(new ConsoleInstrumentation());
      await agentReady.execute({ fileExists: true });
      expect(agentReady.getCurrentState()).toBe('proceed');

      // Test with file missing
      const agentNotReady = factory.createAgent(testConfig, { executor: executor! });
      agentNotReady.setInstrumentation(new ConsoleInstrumentation());
      await agentNotReady.execute({ fileExists: false });
      expect(agentNotReady.getCurrentState()).toBe('retry');
    }, TEST_TIMEOUT);

    it('should handle Foreach loop for error correction', async () => {
      const testConfig: StateGraphConfig = {
        name: 'ForeachTest',
        version: '1.0.0',
        initialState: 'correction_loop',
        allowTrustedExpressions: true,
        states: [
          {
            type: 'Foreach',
            name: 'correction_loop',
            description: 'Fix each file',
            collectionProvider: {
              type: 'expression',
              expression: 'params.get("errorFiles") || []'
            },
            iteratorParam: 'currentFile',
            indexParam: 'fileIndex',
            repeatTransition: 'fix_file',
            finishTransition: 'done'
          },
          {
            type: 'SimpleTask',
            name: 'fix_file',
            description: 'Fix errors in file',
            prompt: 'Fix errors in: ${currentFile.name}',
            abilities: ['file:edit'],
            transitions: [
              { name: 'fixed', target: 'correction_loop', llmVisible: true }
            ]
          },
          {
            type: 'End',
            name: 'done',
            description: 'All files fixed'
          }
        ]
      };

      const agent = factory.createAgent(testConfig, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute({
        errorFiles: [
          { name: 'file1.ts', errors: ['Type error on line 5'] },
          { name: 'file2.ts', errors: ['Missing import'] }
        ]
      });

      expect(agent.getCurrentState()).toBe('done');
      expect(agent.getStateParameters().get('fileIndex')).toBe(2);
    }, TEST_TIMEOUT);

    it('should handle Operation state with required parameters', async () => {
      const testConfig: StateGraphConfig = {
        name: 'OperationTest',
        version: '1.0.0',
        initialState: 'summarize',
        states: [
          {
            type: 'Operation',
            name: 'summarize',
            description: 'Create summary',
            prompt: 'Summarize the work: ${workDescription}. Call the summary transition with your summaryText.',
            abilities: [],
            requiredTransition: 'summary',
            requiredParams: [
              { name: 'summaryText', type: 'string', description: 'Summary text', required: true }
            ],
            targetState: 'finish'
          },
          {
            type: 'End',
            name: 'finish',
            description: 'Done',
            outputParams: ['summaryText']
          }
        ]
      };

      const agent = factory.createAgent(testConfig, { executor: executor! });
      agent.setInstrumentation(new ConsoleInstrumentation());

      await agent.execute({
        workDescription: 'Implemented a snake game in TypeScript'
      });

      expect(agent.getCurrentState()).toBe('finish');
      // The LLM should have provided a summary
      expect(agent.getStateParameters().has('summaryText')).toBe(true);
    }, TEST_TIMEOUT);
  });
});
