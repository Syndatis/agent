/**
 * Run and Report Tool
 *
 * Executes commands and returns detailed results including exit code, stdout, and stderr.
 */

import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';

import { runCommand } from '../lib/shell-utils.js';
import type { RunAndReportResult } from '../types/index.js';

/**
 * Create run_and_report tool.
 *
 * This tool executes any command and reports:
 * - Exit code
 * - Standard output (stdout)
 * - Standard error output (stderr)
 * - Success status (based on exit code 0)
 *
 * @returns Tool definition for use in state machine workflows
 */
export function createRunAndReportTool(): Tool {
  return {
    name: 'run_and_report',
    description: 'Execute a shell command and report its exit code, stdout, and stderr. Useful for running tests, scripts, or any command with detailed output.',
    parameters: [
      {
        name: 'command',
        type: 'string',
        description: 'Command to execute through /bin/sh (e.g., "npm test", "python script.py", "ls -la"). In a workflow, ${param} placeholders are substituted into it without quoting; pass untrusted values in args.',
        required: true,
      },
      {
        name: 'args',
        type: 'array',
        description: 'Array of arguments to pass to the command, each as one literal argument (no shell expansion).',
        required: false,
        items: {
          type: 'string'
        }
      },
      {
        name: 'directory',
        type: 'string',
        description: 'Working directory for the command, absolute or relative to the run\'s working directory. Defaults to the working directory.',
        required: false,
      },
      {
        name: 'timeout',
        type: 'number',
        description: 'Timeout in milliseconds. Defaults to 30000 (30 seconds).',
        required: false,
      },
      {
        name: 'captureOutput',
        type: 'boolean',
        description: 'Whether to capture stdout and stderr. Defaults to true.',
        required: false,
      },
    ],
    executor: async (params: Record<string, unknown>): Promise<string> => {
      try {
        const {
          command: cmd,
          args,
          directory,
          timeout = 30000,
          captureOutput = true,
        } = params as {
          command: string;
          args?: string[];
          directory?: string;
          timeout?: number;
          captureOutput?: boolean;
        };

        // Execute command
        const result = await runCommand({
          command: cmd,
          args,
          directory,
          timeout,
          captureOutput,
        });

        const runResult: RunAndReportResult = {
          success: result.success,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          command: cmd,
          args,
        };

        if (result.error) {
          runResult.error = result.error;
        }

        return JSON.stringify(runResult, null, 2);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        
        const paramsTyped = params as { command: string; args?: string[] };
        const runResult: RunAndReportResult = {
          success: false,
          exitCode: null,
          stdout: '',
          stderr: '',
          command: paramsTyped.command,
          args: paramsTyped.args,
          error: errorMessage,
        };

        return JSON.stringify(runResult, null, 2);
      }
    },
  };
}
