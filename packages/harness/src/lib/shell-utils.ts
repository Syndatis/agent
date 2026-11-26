/**
 * Shell Utilities
 *
 * Helper functions for executing shell commands with proper error handling and timeouts.
 */

import { spawn } from 'child_process';

import type { RunCommandOptions, RunAndReportResult } from '../types/index.js';

import { harnessDirectory } from './working-directory.js';

/**
 * Execute a shell command and capture output.
 *
 * @param options - Command execution options
 * @returns Promise resolving to execution result
 */
export async function runCommand(options: RunCommandOptions): Promise<RunAndReportResult> {
  const {
    command,
    args = [],
    env = {},
    timeout = 30000,
    captureOutput = true,
  } = options;

  return new Promise((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let resolved = false;
    let timedOut = false;
    let timeoutId: NodeJS.Timeout | null = null;
    let forceKillId: NodeJS.Timeout | null = null;

    // Set up environment
    const processEnv = { ...process.env, ...env };

    try {
      // `shell: true` plus a separate argument array makes Node concatenate
      // unescaped values into one command line (DEP0190). On POSIX, keep the
      // caller-supplied command as the intentional shell program while
      // passing its separate args through the shell's positional parameters.
      // `"$@"` preserves each value literally, including whitespace and shell
      // metacharacters.
      let executable: string;
      let spawnArgs: string[];
      if (process.platform === 'win32') {
        if (args.length > 0 && /[\s&|<>^]/.test(command)) {
          throw new Error(
            'On Windows, command must be a bare executable when args are supplied separately',
          );
        }
        executable = command;
        spawnArgs = args;
      } else {
        executable = '/bin/sh';
        spawnArgs = [
          '-c',
          args.length > 0 ? `${command} "$@"` : command,
          'syndatis-harness',
          ...args,
        ];
      }

      const childProcess = spawn(executable, spawnArgs, {
        cwd: harnessDirectory(options.directory),
        env: processEnv as NodeJS.ProcessEnv,
        // On POSIX, put the shell and every command it launches in their own
        // process group. A timeout can then terminate the whole tree instead
        // of orphaning the actual build/test process behind the shell wrapper.
        detached: process.platform !== 'win32',
      });

      const killProcessTree = (signal: NodeJS.Signals): void => {
        try {
          if (process.platform !== 'win32' && childProcess.pid) {
            process.kill(-childProcess.pid, signal);
          } else {
            childProcess.kill(signal);
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ESRCH') throw error;
        }
      };

      // Set timeout
      timeoutId = setTimeout(() => {
        if (!resolved) {
          timedOut = true;
          killProcessTree('SIGTERM');
          forceKillId = setTimeout(() => {
            if (!resolved) killProcessTree('SIGKILL');
          }, 500);
          forceKillId.unref();
        }
      }, timeout);

      // Capture stdout
      if (captureOutput) {
        childProcess.stdout?.on('data', (chunk) => {
          stdoutChunks.push(chunk);
        });
      }

      // Capture stderr
      if (captureOutput) {
        childProcess.stderr?.on('data', (chunk) => {
          stderrChunks.push(chunk);
        });
      }

      // Handle process exit
      childProcess.on('close', (code) => {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        if (forceKillId) {
          clearTimeout(forceKillId);
        }

        if (!resolved) {
          resolved = true;
          const stdout = captureOutput ? Buffer.concat(stdoutChunks).toString('utf-8') : '';
          const stderr = captureOutput ? Buffer.concat(stderrChunks).toString('utf-8') : '';

          resolve({
            success: !timedOut && code === 0,
            exitCode: code,
            stdout,
            stderr,
            command,
            args,
            ...(timedOut ? { error: `Command timed out after ${timeout}ms` } : {}),
          });
        }
      });

      // Handle process error
      childProcess.on('error', (error) => {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        if (forceKillId) {
          clearTimeout(forceKillId);
        }

        if (!resolved) {
          resolved = true;
          const stdout = captureOutput ? Buffer.concat(stdoutChunks).toString('utf-8') : '';
          const stderr = captureOutput ? Buffer.concat(stderrChunks).toString('utf-8') : '';

          resolve({
            success: false,
            exitCode: null,
            stdout,
            stderr,
            command,
            args,
            error: timedOut ? `Command timed out after ${timeout}ms` : error.message,
          });
        }
      });
    } catch (error) {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }

      if (!resolved) {
        resolved = true;
        resolve({
          success: false,
          exitCode: null,
          stdout: '',
          stderr: '',
          command,
          args,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });
}
