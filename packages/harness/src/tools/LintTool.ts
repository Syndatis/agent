/**
 * Lint Tool
 *
 * Executes lint commands with auto-detection of language and build system.
 */

import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';

import { detectArchitecture, getLintCommand } from '../lib/architecture-detector.js';
import { runCommand } from '../lib/shell-utils.js';
import type { LintResult } from '../types/index.js';

/**
 * Create lint tool.
 *
 * This tool lints a project or file by:
 * - Auto-detecting language and build system
 * - Using recommended lint command
 * - Or accepting an explicit lint command override
 * - Parsing output when possible (JSON format)
 *
 * @returns Tool definition for use in state machine workflows
 */
export function createLintTool(): Tool {
  return {
    name: 'lint',
    description: 'Lint a project, directory, or file. Auto-detects language and build system to use appropriate lint command (eslint, ruff, checkstyle, etc.). Can also accept an explicit lint command.',
    parameters: [
      {
        name: 'target',
        type: 'string',
        description: 'File or directory to lint. Defaults to current directory if not provided.',
        required: false,
      },
      {
        name: 'command',
        type: 'string',
        description: 'Explicit lint command to run instead of auto-detection. Example: "eslint src/"',
        required: false,
      },
      {
        name: 'format',
        type: 'string',
        description: 'Output format to request from linter (e.g., "json", "text", "checkstyle"). Not all linters support this.',
        required: false,
      },
      {
        name: 'directory',
        type: 'string',
        description: 'Working directory for running lint command. Defaults to current directory.',
        required: false,
      },
      {
        name: 'timeout',
        type: 'number',
        description: 'Lint timeout in milliseconds. Defaults to 60000 (1 minute).',
        required: false,
      },
    ],
    executor: async (params: Record<string, unknown>): Promise<string> => {
      try {
        const {
          target,
          command: explicitCommand,
          format,
          directory = process.cwd(),
          timeout = 60000,
        } = params as {
          target?: string;
          command?: string;
          format?: string;
          directory?: string;
          timeout?: number;
        };

        // Auto-detect lint command if not explicitly provided
        let lintCommand: string;
        if (explicitCommand) {
          lintCommand = explicitCommand;
        } else {
          const architecture = detectArchitecture(directory);
          lintCommand = getLintCommand(architecture.language, architecture.buildSystem) || 'eslint .';
        }

        // Add format argument if requested
        let fullCommand = lintCommand;
        if (format) {
          // Try to add format argument (common patterns)
          if (lintCommand.includes('eslint')) {
            fullCommand = `${lintCommand} --format ${format}`;
          } else if (lintCommand.includes('ruff')) {
            fullCommand = `${lintCommand} --output-format ${format}`;
          } else if (lintCommand.includes('checkstyle')) {
            fullCommand = `${lintCommand} --output ${format}`;
          }
        }

        // Execute lint command
        const result = await runCommand({
          command: fullCommand,
          args: target ? [target] : [],
          directory,
          timeout,
          captureOutput: true,
        });

        // Try to parse lint output
        const lintResult: LintResult = {
          success: result.exitCode === 0,
          exitCode: result.exitCode,
          errors: [],
          warnings: [],
          rawOutput: result.stdout + result.stderr,
        };

        if (result.error) {
          lintResult.error = result.error;
        }

        // Try to parse JSON output if available
        try {
          if (format === 'json' || result.stdout.includes('{')) {
            // Try to parse as JSON
            const jsonMatch = result.stdout.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
              const parsed = JSON.parse(jsonMatch[0]);
              
              // Handle different linter output formats
              if (Array.isArray(parsed)) {
                // ESLint-style array
                for (const item of parsed) {
                  if (item.severity === 2 || item.severity === 'error') {
                    lintResult.errors.push({
                      file: item.filePath || item.file || 'unknown',
                      line: item.line || 0,
                      column: item.column,
                      message: item.message,
                      code: item.ruleId || item.code,
                    });
                  } else {
                    lintResult.warnings.push({
                      file: item.filePath || item.file || 'unknown',
                      line: item.line || 0,
                      column: item.column,
                      message: item.message,
                      code: item.ruleId || item.code,
                    });
                  }
                }
              } else if (parsed.errors || parsed.warnings) {
                // Checkstyle/Maven-style object
                if (parsed.errors) {
                  for (const err of parsed.errors) {
                    lintResult.errors.push({
                      file: err.file || 'unknown',
                      line: err.line || 0,
                      column: err.column,
                      message: err.message,
                      code: err.code,
                    });
                  }
                }
                if (parsed.warnings) {
                  for (const warn of parsed.warnings) {
                    lintResult.warnings.push({
                      file: warn.file || 'unknown',
                      line: warn.line || 0,
                      column: warn.column,
                      message: warn.message,
                      code: warn.code,
                    });
                  }
                }
              }
            }
          }
        } catch {
          // Failed to parse JSON, keep raw output
        }

        return JSON.stringify(lintResult, null, 2);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        
        const lintResult: LintResult = {
          success: false,
          exitCode: null,
          errors: [],
          warnings: [],
          rawOutput: '',
          error: errorMessage,
        };

        return JSON.stringify(lintResult, null, 2);
      }
    },
  };
}
