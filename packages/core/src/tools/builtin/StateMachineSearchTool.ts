/**
 * State Machine Search Tool
 *
 * Built-in tool for searching available state machine workflows.
 * Allows the LLM to discover and query available workflows.
 */

import * as fs from 'fs/promises';
import * as path from 'path';

import type { Tool, ToolParameter } from '../../classes/LLMExecutor.js';
import type { StateGraphConfig } from '../../types/state-machine.js';

/**
 * Search result for a workflow.
 */
export interface WorkflowSearchResult {
  name: string;
  version?: string;
  description?: string;
  path: string;
  initialState: string;
  stateCount: number;
  stateTypes: string[];
  requiredAbilities: string[];
}

/**
 * Search options.
 */
export interface SearchOptions {
  /** Directory to search for workflows */
  workflowDir: string;
  /** File extension to match */
  extension?: string;
}

/**
 * Create the state_machine:search tool.
 */
export function createStateMachineSearchTool(options: SearchOptions): Tool {
  const { workflowDir, extension = '.json' } = options;

  const parameters: ToolParameter[] = [
    {
      name: 'query',
      type: 'string',
      description: 'Search query to filter workflows by name or description',
      required: false,
    },
    {
      name: 'ability',
      type: 'string',
      description: 'Filter workflows that require a specific ability (e.g., "file:read")',
      required: false,
    },
    {
      name: 'stateType',
      type: 'string',
      description: 'Filter workflows that contain a specific state type (e.g., "HumanInTheLoop")',
      required: false,
    },
  ];

  return {
    name: 'state_machine_search',
    description: 'Search for available state machine workflows. Returns a list of workflows matching the criteria.',
    parameters,
    executor: async (params: Record<string, unknown>): Promise<string> => {
      try {
        const query = params.query as string | undefined;
        const ability = params.ability as string | undefined;
        const stateType = params.stateType as string | undefined;

        // Scan workflow directory
        const workflows = await scanWorkflowDirectory(workflowDir, extension);

        // Filter by query
        let filtered = workflows;
        if (query) {
          const lowerQuery = query.toLowerCase();
          filtered = filtered.filter(
            (w) =>
              w.name.toLowerCase().includes(lowerQuery) ||
              (w.description && w.description.toLowerCase().includes(lowerQuery))
          );
        }

        // Filter by ability
        if (ability) {
          filtered = filtered.filter((w) =>
            w.requiredAbilities.some((a) => matchAbility(a, ability))
          );
        }

        // Filter by state type
        if (stateType) {
          filtered = filtered.filter((w) =>
            w.stateTypes.includes(stateType)
          );
        }

        if (filtered.length === 0) {
          return JSON.stringify({
            success: true,
            count: 0,
            workflows: [],
            message: 'No workflows found matching the criteria.',
          });
        }

        return JSON.stringify({
          success: true,
          count: filtered.length,
          workflows: filtered.map((w) => ({
            name: w.name,
            version: w.version,
            description: w.description,
            path: w.path,
            initialState: w.initialState,
            stateCount: w.stateCount,
            stateTypes: w.stateTypes,
            requiredAbilities: w.requiredAbilities,
          })),
        });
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
 * Scan a directory for workflow files.
 */
async function scanWorkflowDirectory(
  dir: string,
  extension: string
): Promise<WorkflowSearchResult[]> {
  const results: WorkflowSearchResult[] = [];

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        // Recursively scan subdirectories
        const subResults = await scanWorkflowDirectory(fullPath, extension);
        results.push(...subResults);
      } else if (entry.isFile() && entry.name.endsWith(extension)) {
        try {
          const content = await fs.readFile(fullPath, 'utf-8');
          const workflow = JSON.parse(content) as StateGraphConfig;

          // Validate it's a workflow
          if (workflow.name && workflow.initialState && workflow.states) {
            const result = analyzeWorkflow(workflow, fullPath);
            results.push(result);
          }
        } catch {
          // Skip invalid files
        }
      }
    }
  } catch {
    // Directory doesn't exist or can't be read
  }

  return results;
}

/**
 * Analyze a workflow and extract metadata.
 */
function analyzeWorkflow(workflow: StateGraphConfig, filePath: string): WorkflowSearchResult {
  const stateTypes = new Set<string>();
  const abilities = new Set<string>();

  for (const state of workflow.states) {
    stateTypes.add(state.type);

    // Extract abilities from states that have them
    if ('abilities' in state && Array.isArray(state.abilities)) {
      for (const ability of state.abilities) {
        abilities.add(ability);
      }
    }
  }

  return {
    name: workflow.name,
    version: workflow.version,
    description: workflow.description,
    path: filePath,
    initialState: workflow.initialState,
    stateCount: workflow.states.length,
    stateTypes: Array.from(stateTypes),
    requiredAbilities: Array.from(abilities),
  };
}

/**
 * Check if an ability matches a pattern.
 */
function matchAbility(ability: string, pattern: string): boolean {
  if (pattern.endsWith(':*')) {
    const prefix = pattern.slice(0, -2);
    return ability === prefix || ability.startsWith(prefix + ':');
  }
  return ability === pattern;
}

/**
 * Get workflow details by path.
 */
export async function getWorkflowDetails(
  workflowPath: string
): Promise<StateGraphConfig | null> {
  try {
    const content = await fs.readFile(workflowPath, 'utf-8');
    return JSON.parse(content) as StateGraphConfig;
  } catch {
    return null;
  }
}
