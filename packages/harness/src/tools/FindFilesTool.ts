/**
 * Find Files Tool
 *
 * Finds files by pattern with exclusion and content filtering capabilities.
 */

import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';

import { findFiles } from '../lib/file-utils.js';
import type { FindFilesResult } from '../types/index.js';

/**
 * Create find_files tool.
 *
 * This tool finds files matching a pattern with:
 * - Glob-style pattern matching
 * - Exclusion patterns
 * - Content expression filtering (regex)
 * - Result limiting
 *
 * @returns Tool definition for use in state machine workflows
 */
export function createFindFilesTool(): Tool {
  return {
    name: 'find_files',
    description: 'Find files matching a pattern with optional exclusion and content filtering. Supports glob patterns (e.g., "*.ts", "src/**/*.js"). Can filter by file content using regular expressions.',
    parameters: [
      {
        name: 'pattern',
        type: 'string',
        description: 'Glob pattern to match files (e.g., "*.ts", "src/**/*.js", "**/*.json").',
        required: true,
      },
      {
        name: 'directory',
        type: 'string',
        description: 'Directory to search. Defaults to current directory if not provided.',
        required: false,
      },
      {
        name: 'excludePattern',
        type: 'string',
        description: 'Glob pattern to exclude from results (e.g., "node_modules/**", "**/*.test.ts").',
        required: false,
      },
      {
        name: 'contentExpression',
        type: 'string',
        description: 'Regular expression to match file contents. Only files containing matches will be returned.',
        required: false,
      },
      {
        name: 'maxResults',
        type: 'number',
        description: 'Maximum number of results to return. Defaults to 100.',
        required: false,
      },
    ],
    executor: async (params: Record<string, unknown>): Promise<string> => {
      try {
        const {
          pattern,
          directory,
          excludePattern,
          contentExpression,
          maxResults = 100,
        } = params as {
          pattern: string;
          directory?: string;
          excludePattern?: string;
          contentExpression?: string;
          maxResults?: number;
        };

        // Find files
        const result = await findFiles({
          pattern,
          directory: directory || process.cwd(),
          excludePattern,
          contentExpression,
          maxResults,
        });

        return JSON.stringify(result, null, 2);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const paramsTyped = params as { directory?: string };
        const searchDir = paramsTyped.directory || process.cwd();
        
        const errorResult: FindFilesResult = {
          files: [],
          count: 0,
          searchDirectory: searchDir,
        };

        return JSON.stringify({
          ...errorResult,
          error: errorMessage,
        }, null, 2);
      }
    },
  };
}
