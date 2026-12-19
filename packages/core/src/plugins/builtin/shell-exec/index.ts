import * as path from 'path';

import type { Tool } from '../../../classes/LLMExecutor.js';
import { runCommand } from '../../../lib/run-command.js';
import { getToolAbortSignal, toolAbortReason } from '../../../lib/tool-abort.js';
import { getEffectiveWorkingDirectory } from '../../../lib/working-directory.js';
import type { NativePlugin } from '../../types.js';
import { toolFailure as fail, toolSuccess as succeed } from '../tool-response.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;
function createShellExecTool(): Tool {
  return {
    name: 'shell_exec',
    description:
      'Run a shell command via /bin/sh -c. Returns stdout, stderr and exitCode. Use this instead of Serena `execute_shell_command` whenever you just need to run something — no language server, no project activation, no extra latency.',
    volatileResultFields: ['elapsed_ms'],
    parameters: [
      { name: 'command', type: 'string', description: 'Command to execute. Pipes, redirects and shell builtins are supported.', required: true },
      {
        name: 'cwd',
        type: 'string',
        description: 'Working directory. Defaults to the current agent project directory.',
        required: false,
      },
      {
        name: 'timeout_ms',
        type: 'number',
        description: `Kill the process after this many milliseconds (default ${DEFAULT_TIMEOUT_MS}, capped at ${MAX_TIMEOUT_MS}).`,
        required: false,
      },
      {
        name: 'env',
        type: 'object',
        description: 'Extra environment variables to merge over process.env (string values only).',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>) => {
      const command = String(args.command ?? '').trim();
      if (!command) return fail('"command" is required');
      const rawCwd = typeof args.cwd === 'string' ? args.cwd : '';
      // Default to the agent's per-run working directory (set via
      // runWithWorkingDirectory), not the server process cwd, so a
      // workflow's shell commands run in its target project by default.
      const base = getEffectiveWorkingDirectory();
      const cwd = rawCwd ? (path.isAbsolute(rawCwd) ? rawCwd : path.resolve(base, rawCwd)) : base;
      const requested = typeof args.timeout_ms === 'number' ? args.timeout_ms : DEFAULT_TIMEOUT_MS;
      const timeoutMs = Math.min(Math.max(1000, requested), MAX_TIMEOUT_MS);
      const envOverrides: Record<string, string> = {};
      if (args.env && typeof args.env === 'object') {
        for (const [k, v] of Object.entries(args.env as Record<string, unknown>)) {
          if (typeof v === 'string') envOverrides[k] = v;
        }
      }

      // Interrupting the executor aborts this (see lib/tool-abort), so a
      // stopped chat also stops the command it was running.
      const signal = getToolAbortSignal();
      if (signal?.aborted) {
        return fail('Command was not run: the call was interrupted', {
          cwd,
          command,
          interrupted: true,
          reason: toolAbortReason(signal),
        });
      }

      // The command runs in a process group of its own, so a timeout or an
      // interrupt kills the shell and every process it started (a loop's next
      // iteration included), and the answer comes once the whole group is gone.
      const result = await runCommand({ command, shell: true, limitMemory: true, cwd, env: { ...process.env, ...envOverrides }, timeoutMs, signal });
      if (result.spawnError !== undefined) return fail(`spawn failed: ${result.spawnError}`, { cwd, command });
      const report = {
        cwd,
        command,
        exit_code: result.exitCode,
        elapsed_ms: result.elapsedMs,
        stdout: result.stdout.text,
        stderr: result.stderr.text,
        stdout_truncated: result.stdout.truncated,
        stderr_truncated: result.stderr.truncated,
        stdout_original_length: result.stdout.length,
        stderr_original_length: result.stderr.length,
      };
      if (result.stoppedBy === 'interrupt') {
        return fail('Command was interrupted and killed', {
          ...report,
          interrupted: true,
          reason: signal ? toolAbortReason(signal) : undefined,
        });
      }
      if (result.stoppedBy === 'timeout') return fail('Command timed out and was killed', { ...report, timeout_ms: timeoutMs });
      // A process killed by a signal has no exit code; it did not succeed.
      if (result.signal) return fail(`Command was killed by ${result.signal}`, { ...report, exit_code: null, signal: result.signal });
      return succeed({ ...report, exit_code: result.exitCode ?? 0 });
    },
  };
}

export function createShellExecPlugin(): NativePlugin {
  const tools = [createShellExecTool()];
  return {
    name: 'shell-exec',
    version: '0.1.0',
    description:
      'In-process shell execution with timeout and output truncation. Provides the shell:exec ability without going through an MCP server.',
    abilities: {
      'shell:exec': ['shell_exec'],
    },
    tools,
  };
}
