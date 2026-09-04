/**
 * Executable Provider Executor
 *
 * Executes shell commands and scripts with parameter substitution.
 */

import { spawn } from 'child_process';
import path from 'path';

import { substituteMemoryRefs } from '../agents/workflow-memory.js';
import { captureIfTooLong } from '../services/LongOutputStore.js';
import type {
  ExecutableProvider,
  ProviderResult,
  ProviderContext,
} from '../types/provider.js';
import { substituteParams } from '../types/provider.js';

import { BaseProviderExecutor, executableResult, failureResult } from './ProviderExecutor.js';

function resolveString(template: string, context: ProviderContext): string {
  const withParams = substituteParams(template, context.params);
  return context.memory ? substituteMemoryRefs(withParams, context.memory) : withParams;
}

/**
 * Default timeout for executable providers (60 seconds).
 */
const DEFAULT_TIMEOUT = 60000;

/**
 * Maximum output buffer size (10MB).
 */
const MAX_BUFFER_SIZE = 10 * 1024 * 1024;

/**
 * Executor for executable providers.
 */
export class ExecutableProviderExecutor extends BaseProviderExecutor<ExecutableProvider> {
  /**
   * Execute a command.
   */
  async execute(provider: ExecutableProvider, context: ProviderContext): Promise<ProviderResult> {
    try {
      // Substitute `${param}` and `$memory("key")` in command + args + cwd
      const command = resolveString(provider.command, context);
      const args = (provider.args || []).map(arg => resolveString(arg, context));
      const cwd = provider.workingDirectory
        ? resolveString(provider.workingDirectory, context)
        : context.workingDirectory || process.cwd();

      // Merge environment variables
      const env = {
        ...process.env,
        ...provider.env,
      };

      return new Promise<ProviderResult>((resolve) => {
        let stdout = '';
        let stderr = '';
        let killed = false;

        const childProcess = spawn(command, args, {
          cwd,
          env,
          shell: true,
          windowsHide: true,
        });

        // Set up timeout
        const timeout = provider.timeout ?? DEFAULT_TIMEOUT;
        const timeoutId = setTimeout(() => {
          killed = true;
          childProcess.kill('SIGTERM');
          // Force kill after 5 seconds if not terminated
          setTimeout(() => {
            if (!childProcess.killed) {
              childProcess.kill('SIGKILL');
            }
          }, 5000);
        }, timeout);

        // Handle abort signal
        if (context.abortSignal) {
          const onAbort = () => {
            killed = true;
            childProcess.kill('SIGTERM');
          };
          context.abortSignal.addEventListener('abort', onAbort);
        }

        // Collect stdout
        childProcess.stdout?.on('data', (data: Buffer) => {
          if (stdout.length + data.length <= MAX_BUFFER_SIZE) {
            stdout += data.toString();
          }
        });

        // Collect stderr
        childProcess.stderr?.on('data', (data: Buffer) => {
          if (stderr.length + data.length <= MAX_BUFFER_SIZE) {
            stderr += data.toString();
          }
        });

        // Handle errors
        childProcess.on('error', (error) => {
          clearTimeout(timeoutId);
          resolve(failureResult(
            `Failed to execute command: ${error.message}`,
            { errorCode: 'EXEC_ERROR', recoverable: false }
          ));
        });

        // Handle completion
        childProcess.on('close', async (code) => {
          clearTimeout(timeoutId);

          if (killed) {
            resolve(failureResult(
              'Command timed out or was aborted',
              { errorCode: 'TIMEOUT', recoverable: true }
            ));
            return;
          }

          const exitCode = code ?? 0;
          const success = exitCode === 0;

          // Cap stdout / stderr before they flow into templates, the
          // parsed `data`, or — via the caller — workflow memory.
          // Without this a multi-megabyte build log lands verbatim in
          // `__decisionValue` and torches the next prompt's context
          // window. The full output is persisted to
          // `~/.synagent/logs/` and the truncated text retains head +
          // tail with a marker line that names the file, so the LLM
          // can `fs_read` the rest if it needs the middle.
          //
          // `outputCharLimit` on the provider opts a state into a
          // tighter or looser cap; unset uses the helper's default
          // (60K chars, ≈ 15K tokens).
          const cap = provider.outputCharLimit;
          const labelBase = path.basename((provider.command || 'exec').split(/\s+/)[0] || 'exec');
          const stdoutTrunc = await captureIfTooLong(stdout, {
            maxChars: cap,
            label: `${labelBase}-stdout`,
          });
          const stderrTrunc = await captureIfTooLong(stderr, {
            maxChars: cap,
            label: `${labelBase}-stderr`,
          });
          stdout = stdoutTrunc.text;
          stderr = stderrTrunc.text;

          // Apply templates if provided
          if (success && provider.successTemplate) {
            stdout = substituteParams(provider.successTemplate, new Map([
              ['stdout', stdout],
              ['stderr', stderr],
              ['exitCode', exitCode.toString()],
            ]));
          } else if (!success && provider.errorTemplate) {
            stdout = substituteParams(provider.errorTemplate, new Map([
              ['stdout', stdout],
              ['stderr', stderr],
              ['exitCode', exitCode.toString()],
            ]));
            // If error template is provided, we treat it as a graceful failure
            // that returns data for the state machine to handle
            resolve(executableResult(true, exitCode, stdout, stderr, this.parseOutput(stdout, provider.outputParser || 'text')));
            return;
          }

          // Parse output based on outputParser setting
          let parsedData: unknown;
          try {
            parsedData = this.parseOutput(stdout, provider.outputParser || 'text');
          } catch {
            // If parsing fails, use raw stdout
            parsedData = stdout;
          }

          resolve(executableResult(success, exitCode, stdout, stderr, parsedData));
        });
      });

    } catch (error) {
      return failureResult(
        error instanceof Error ? error.message : String(error),
        { errorCode: 'PROVIDER_ERROR' }
      );
    }
  }

  /**
   * Validate executable provider configuration.
   */
  validate(provider: ExecutableProvider): string | null {
    if (!provider.command || provider.command.trim().length === 0) {
      return 'Executable provider requires a command';
    }

    if (provider.outputParser) {
      const validParsers = ['json', 'lines', 'text'];
      if (!validParsers.includes(provider.outputParser)) {
        return `Invalid output parser: ${provider.outputParser}`;
      }
    }

    return null;
  }

  /**
   * Parse command output based on the specified parser.
   */
  private parseOutput(output: string, parser: 'json' | 'lines' | 'text'): unknown {
    const trimmed = output.trim();

    switch (parser) {
      case 'json':
        return JSON.parse(trimmed);

      case 'lines':
        return trimmed
          .split('\n')
          .map(line => line.trim())
          .filter(line => line.length > 0);

      case 'text':
      default:
        return trimmed;
    }
  }
}
