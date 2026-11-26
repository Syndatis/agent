/**
 * Lint Tool
 *
 * Executes lint commands with auto-detection of language and build system.
 */

import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';

import { detectArchitecture, getLintCommand } from '../lib/architecture-detector.js';
import { runCommand } from '../lib/shell-utils.js';
import { harnessDirectory } from '../lib/working-directory.js';
import type { LintError, LintResult, LintWarning } from '../types/index.js';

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
        description: 'File or directory to lint, passed to the lint command as one literal argument. Without it, the lint command runs with no target argument.',
        required: false,
      },
      {
        name: 'command',
        type: 'string',
        description: 'Explicit lint command to run instead of auto-detection, through /bin/sh. Example: "eslint src/". In a workflow, ${param} placeholders are substituted into it without quoting; pass untrusted values in target.',
        required: false,
      },
      {
        name: 'format',
        type: 'string',
        description: 'Output format to request from linter (e.g., "json", "text", "checkstyle"): letters, digits, "-" and "_" only. Not all linters support this. JSON output from ESLint and ruff is parsed into errors and warnings.',
        required: false,
      },
      {
        name: 'directory',
        type: 'string',
        description: 'Working directory for running lint command, absolute or relative to the run\'s working directory. Defaults to the working directory.',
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
          directory: directoryArg,
          timeout = 60000,
        } = params as {
          target?: string;
          command?: string;
          format?: string;
          directory?: string;
          timeout?: number;
        };
        const directory = harnessDirectory(directoryArg);
        // The format is appended to a shell command line, so it must be a bare word.
        if (format && !/^[\w-]+$/.test(String(format))) {
          throw new Error(`Invalid format "${String(format)}": use letters, digits, "-" and "_" only`);
        }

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

        const parsed = parseLintOutput(result.stdout);
        lintResult.errors.push(...parsed.errors);
        lintResult.warnings.push(...parsed.warnings);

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

/**
 * Read lint problems from a linter's JSON output.
 *
 * Understands ESLint (an array of files, each with `messages`), ruff (an
 * array of violations with `location`), flat arrays with a `severity`, and
 * objects holding `errors` / `warnings` arrays. Text before the JSON (an
 * `npm run` banner) is skipped. Anything else yields no problems.
 */
function parseLintOutput(stdout: string): { errors: LintError[]; warnings: LintWarning[] } {
  const errors: LintError[] = [];
  const warnings: LintWarning[] = [];
  const parsed = parseJson(stdout);
  const add = (isError: boolean, problem: LintError): void => {
    (isError ? errors : warnings).push(problem);
  };
  const isErrorSeverity = (severity: unknown): boolean => severity === 2 || severity === 'error';

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item.messages)) {
        // ESLint: one entry per file.
        for (const message of item.messages) {
          add(isErrorSeverity(message?.severity), {
            file: item.filePath || 'unknown',
            line: message?.line || 0,
            column: message?.column,
            message: String(message?.message ?? ''),
            code: message?.ruleId ?? undefined,
          });
        }
      } else if (item.location && typeof item.location === 'object') {
        // ruff: every entry is a violation.
        add(true, {
          file: item.filename || 'unknown',
          line: item.location.row || 0,
          column: item.location.column,
          message: String(item.message ?? ''),
          code: item.code ?? undefined,
        });
      } else {
        add(isErrorSeverity(item.severity), {
          file: item.filePath || item.file || 'unknown',
          line: item.line || 0,
          column: item.column,
          message: String(item.message ?? ''),
          code: item.ruleId || item.code,
        });
      }
    }
  } else if (parsed && typeof parsed === 'object' && (parsed.errors || parsed.warnings)) {
    // Checkstyle/Maven-style object
    for (const [list, isError] of [[parsed.errors, true], [parsed.warnings, false]] as const) {
      if (!Array.isArray(list)) continue;
      for (const problem of list) {
        add(isError, {
          file: problem?.file || 'unknown',
          line: problem?.line || 0,
          column: problem?.column,
          message: String(problem?.message ?? ''),
          code: problem?.code,
        });
      }
    }
  }
  return { errors, warnings };
}

function parseJson(stdout: string): any {
  const text = stdout.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // Fall through: a banner may precede the JSON.
  }
  const start = text.search(/^[[{]/m);
  if (start <= 0) return undefined;
  try {
    return JSON.parse(text.slice(start));
  } catch {
    return undefined;
  }
}
