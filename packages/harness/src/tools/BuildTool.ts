/**
 * Build Tool
 *
 * Executes build commands with auto-detection of build system.
 */

import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';

import { detectArchitecture, getBuildCommand } from '../lib/architecture-detector.js';
import { runCommand } from '../lib/shell-utils.js';
import { harnessDirectory } from '../lib/working-directory.js';
import type { BuildResult } from '../types/index.js';

/**
 * Create build tool.
 *
 * This tool builds a project by:
 * - Auto-detecting build system from project files
 * - Using recommended build command for detected system
 * - Or accepting an explicit build command override
 *
 * @returns Tool definition for use in state machine workflows
 */
export function createBuildTool(): Tool {
  return {
    name: 'build',
    description: 'Build the current project. Auto-detects build system (npm, pnpm, bun, turbo, cmake, make, maven, gradle, etc.) and runs appropriate build command. Can also accept an explicit build command.',
    parameters: [
      {
        name: 'command',
        type: 'string',
        description: 'Explicit build command to run instead of auto-detection, through /bin/sh. Example: "npm run build". In a workflow, ${param} placeholders are substituted into it without quoting; pass untrusted values in args.',
        required: false,
      },
      {
        name: 'directory',
        type: 'string',
        description: 'Directory containing the project to build, absolute or relative to the run\'s working directory. Defaults to the working directory.',
        required: false,
      },
      {
        name: 'args',
        type: 'array',
        description: 'Additional arguments to pass to the build command, each as one literal argument.',
        required: false,
        items: {
          type: 'string'
        }
      },
      {
        name: 'timeout',
        type: 'number',
        description: 'Build timeout in milliseconds. Defaults to 120000 (2 minutes).',
        required: false,
      },
    ],
    executor: async (params: Record<string, unknown>): Promise<string> => {
      try {
        const {
          command: explicitCommand,
          directory: directoryArg,
          args = [],
          timeout = 120000,
        } = params as {
          command?: string;
          directory?: string;
          args?: string[];
          timeout?: number;
        };
        const directory = harnessDirectory(directoryArg);

        // Auto-detect build command if not explicitly provided
        let buildCommand: string;
        if (explicitCommand) {
          buildCommand = explicitCommand;
        } else {
          const architecture = detectArchitecture(directory);
          buildCommand = getBuildCommand(architecture.buildSystem) || 'npm run build';
        }

        // Execute build command
        const result = await runCommand({
          command: buildCommand,
          args,
          directory,
          timeout,
          captureOutput: true,
        });

        const buildResult: BuildResult = {
          success: result.success,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        };

        if (result.error) {
          buildResult.error = result.error;
        }

        return JSON.stringify(buildResult, null, 2);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        
        const buildResult: BuildResult = {
          success: false,
          exitCode: null,
          stdout: '',
          stderr: '',
          error: errorMessage,
        };

        return JSON.stringify(buildResult, null, 2);
      }
    },
  };
}
