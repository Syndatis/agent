/**
 * State Machine Run Tool
 *
 * Built-in tool for running state machine workflows as subagents.
 * Supports both synchronous (wait) and asynchronous (spawn) execution.
 */

import { randomUUID } from 'node:crypto';

import type { Tool, ToolParameter } from '../../classes/LLMExecutor.js';
import type { Instrumentation } from '../../lib/instrumentation.js';
import {
  getSubagentManager,
  type SubagentConfig,
} from '../../subagent/SubagentManager.js';

import { getWorkflowDetails } from './StateMachineSearchTool.js';

/**
 * Workflow executor function type.
 * This should be provided by the parent system to actually execute workflows.
 */
export type WorkflowExecutor = (
  workflowPath: string,
  params: Map<string, unknown>,
  options: {
    subagentId: string;
    abortSignal?: AbortSignal;
    instrumentation?: Instrumentation;
  }
) => Promise<{ success: boolean; output?: Record<string, unknown>; error?: string }>;

/**
 * Run tool options.
 */
export interface RunToolOptions {
  /** Workflow executor function */
  workflowExecutor: WorkflowExecutor;
  /** Current parent params */
  parentParams: Map<string, unknown>;
  /** Instrumentation handler */
  instrumentation?: Instrumentation;
  ownerId?: string;
}

/**
 * Create the state_machine:run tool.
 */
export function createStateMachineRunTool(options: RunToolOptions): Tool {
  const { workflowExecutor, parentParams, instrumentation, ownerId } = options;

  const parameters: ToolParameter[] = [
    {
      name: 'workflow',
      type: 'string',
      description: 'Path to the workflow file or workflow name to run',
      required: true,
    },
    {
      name: 'params',
      type: 'object',
      description: 'Parameters to pass to the workflow',
      required: false,
    },
    {
      name: 'inheritParams',
      type: 'array',
      description: 'Parameter names to inherit from the parent workflow',
      required: false,
      items: {
        type: 'string'
      }
    },
    {
      name: 'returnParams',
      type: 'array',
      description: 'Parameter names to return to the parent workflow after completion',
      required: false,
      items: {
        type: 'string'
      }
    },
    {
      name: 'mode',
      type: 'string',
      description: 'Execution mode: "sync" (wait for completion) or "async" (spawn and continue). Default: "sync"',
      required: false,
    },
  ];

  return {
    name: 'state_machine_run',
    description: 'Run a state machine workflow as a subagent. Use "sync" mode to wait for completion, or "async" mode to spawn and continue.',
    parameters,
    executor: async (params: Record<string, unknown>): Promise<string> => {
      try {
        const workflowPath = params.workflow as string;
        const workflowParams = params.params as Record<string, unknown> | undefined;
        const inheritParams = params.inheritParams as string[] | undefined;
        const returnParams = params.returnParams as string[] | undefined;
        const mode = (params.mode as string) || 'sync';

        // Validate workflow exists
        const workflow = await getWorkflowDetails(workflowPath);
        if (!workflow) {
          return JSON.stringify({
            success: false,
            error: `Workflow not found: ${workflowPath}`,
          });
        }

        // Create subagent
        const manager = getSubagentManager();
        manager.cleanup(24 * 60 * 60 * 1000);
        const subagentId = manager.generateId();

        const config: SubagentConfig = {
          id: subagentId,
          workflowName: workflow.name,
          params: workflowParams,
          inheritParams,
          returnParams,
          parentParams,
          instrumentation,
          ownerId,
        };

        manager.create(config);

        if (mode === 'async') {
          // Spawn asynchronously
          executeWorkflowAsync(
            subagentId,
            workflowPath,
            workflowExecutor,
            manager,
            instrumentation
          );

          return JSON.stringify({
            success: true,
            mode: 'async',
            subagentId,
            workflowName: workflow.name,
            message: `Workflow "${workflow.name}" spawned as subagent ${subagentId}. Use state_machine_status to check progress.`,
          });
        } else {
          // Execute synchronously
          const subagentParams = manager.getParams(subagentId);
          if (!subagentParams) {
            return JSON.stringify({
              success: false,
              error: 'Failed to initialize subagent params',
            });
          }

          manager.markStarted(subagentId, workflow.initialState);

          try {
            const result = await workflowExecutor(workflowPath, subagentParams, {
              subagentId,
              abortSignal: manager.getAbortSignal(subagentId),
              instrumentation,
            });

            if (result.success) {
              // Extract return params
              const output: Record<string, unknown> = {};
              if (returnParams && result.output) {
                for (const paramName of returnParams) {
                  if (paramName in result.output) {
                    output[paramName] = result.output[paramName];
                  }
                }
              }

              manager.markCompleted(subagentId, output);

              return JSON.stringify({
                success: true,
                mode: 'sync',
                subagentId,
                workflowName: workflow.name,
                output,
              });
            } else {
              manager.markFailed(subagentId, result.error || 'Unknown error');

              return JSON.stringify({
                success: false,
                mode: 'sync',
                subagentId,
                workflowName: workflow.name,
                error: result.error,
              });
            }
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            manager.markFailed(subagentId, errorMessage);

            return JSON.stringify({
              success: false,
              mode: 'sync',
              subagentId,
              workflowName: workflow.name,
              error: errorMessage,
            });
          }
        }
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

/**
 * Execute workflow asynchronously.
 */
async function executeWorkflowAsync(
  subagentId: string,
  workflowPath: string,
  workflowExecutor: WorkflowExecutor,
  manager: ReturnType<typeof getSubagentManager>,
  instrumentation?: Instrumentation
): Promise<void> {
  const workflow = await getWorkflowDetails(workflowPath);
  if (!workflow) {
    manager.markFailed(subagentId, `Workflow not found: ${workflowPath}`);
    return;
  }

  const subagentParams = manager.getParams(subagentId);
  if (!subagentParams) {
    manager.markFailed(subagentId, 'Failed to initialize subagent params');
    return;
  }

  manager.markStarted(subagentId, workflow.initialState);

  try {
    const result = await workflowExecutor(workflowPath, subagentParams, {
      subagentId,
      abortSignal: manager.getAbortSignal(subagentId),
      instrumentation,
    });

    if (result.success) {
      manager.markCompleted(subagentId, result.output || {});
    } else {
      manager.markFailed(subagentId, result.error || 'Unknown error');
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    manager.markFailed(subagentId, errorMessage);
  }
}

/**
 * Create the state_machine:status tool for checking subagent status.
 */
export function createStateMachineStatusTool(ownerId?: string): Tool {
  const parameters: ToolParameter[] = [
    {
      name: 'subagentId',
      type: 'string',
      description: 'The subagent ID to check status for. If not provided, returns all active subagents.',
      required: false,
    },
  ];

  return {
    name: 'state_machine_status',
    description: 'Check the status of a running subagent workflow, or list all active subagents.',
    parameters,
    executor: async (params: Record<string, unknown>): Promise<string> => {
      try {
        const subagentId = params.subagentId as string | undefined;
        const manager = getSubagentManager();

        if (subagentId) {
          const handle = manager.get(subagentId, ownerId);
          if (!handle) {
            return JSON.stringify({
              success: false,
              error: `Subagent not found: ${subagentId}`,
            });
          }

          return JSON.stringify({
            success: true,
            subagent: {
              id: handle.id,
              status: handle.status,
              currentState: handle.currentState,
              output: handle.output,
              error: handle.error,
            },
          });
        } else {
          const active = manager.getActive(ownerId);
          return JSON.stringify({
            success: true,
            count: active.length,
            subagents: active.map((h) => ({
              id: h.id,
              status: h.status,
              currentState: h.currentState,
            })),
          });
        }
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

/**
 * Create the state_machine:wait tool for waiting on a subagent.
 */
export function createStateMachineWaitTool(ownerId?: string): Tool {
  const parameters: ToolParameter[] = [
    {
      name: 'subagentId',
      type: 'string',
      description: 'The subagent ID to wait for',
      required: true,
    },
  ];

  return {
    name: 'state_machine_wait',
    description: 'Wait for a subagent workflow to complete and return its results.',
    parameters,
    executor: async (params: Record<string, unknown>): Promise<string> => {
      try {
        const subagentId = params.subagentId as string;
        const manager = getSubagentManager();

        const handle = manager.get(subagentId, ownerId);
        if (!handle) {
          return JSON.stringify({
            success: false,
            error: `Subagent not found: ${subagentId}`,
          });
        }

        const result = await handle.waitForCompletion();

        if ('output' in result) {
          return JSON.stringify({
            success: true,
            subagentId,
            status: 'completed',
            output: result.output,
          });
        } else {
          return JSON.stringify({
            success: false,
            subagentId,
            status: 'failed',
            error: result.error,
            lastState: result.lastState,
          });
        }
      } catch (error) {
        return JSON.stringify({
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

export function createStateMachineAbortTool(ownerId?: string): Tool {
  return {
    name: 'state_machine_abort',
    description: 'Abort an asynchronous subagent workflow owned by this session.',
    parameters: [{ name: 'subagentId', type: 'string', required: true }],
    executor: async (params) => {
      const manager = getSubagentManager();
      const id = String(params.subagentId ?? '');
      const handle = manager.get(id, ownerId);
      if (!handle) return JSON.stringify({ success: false, error: `Subagent not found: ${id}` });
      await handle.abort();
      return JSON.stringify({ success: true, subagentId: id, status: 'failed' });
    },
  };
}

export function createStateMachineInputTool(ownerId?: string): Tool {
  return {
    name: 'state_machine_input',
    description: 'Provide a HumanInTheLoop response to a paused asynchronous subagent workflow.',
    parameters: [
      { name: 'subagentId', type: 'string', required: true },
      { name: 'option', type: 'string', required: true },
      { name: 'params', type: 'object', required: false },
    ],
    executor: async (params) => {
      const manager = getSubagentManager();
      const id = String(params.subagentId ?? '');
      const handle = manager.get(id, ownerId);
      if (!handle) return JSON.stringify({ success: false, error: `Subagent not found: ${id}` });
      if (handle.status !== 'paused') {
        return JSON.stringify({ success: false, error: `Subagent ${id} is not waiting for input.` });
      }
      handle.respondToHumanInput({
        option: String(params.option ?? ''),
        params: (params.params && typeof params.params === 'object')
          ? params.params as Record<string, unknown>
          : undefined,
      });
      return JSON.stringify({ success: true, subagentId: id, status: 'running' });
    },
  };
}

/**
 * Create all state machine tools.
 */
export async function createStateMachineTools(
  searchOptions: { workflowDir: string; extension?: string },
  runOptions: RunToolOptions
): Promise<Tool[]> {
  // Dynamic import to avoid circular dependency at module-load time.
  const { createStateMachineSearchTool } = await import('./StateMachineSearchTool.js');

  const ownerId = randomUUID();
  return [
    createStateMachineSearchTool(searchOptions),
    createStateMachineRunTool({ ...runOptions, ownerId }),
    createStateMachineStatusTool(ownerId),
    createStateMachineWaitTool(ownerId),
    createStateMachineAbortTool(ownerId),
    createStateMachineInputTool(ownerId),
  ];
}
