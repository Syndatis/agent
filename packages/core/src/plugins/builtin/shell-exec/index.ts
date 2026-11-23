import { spawn } from 'child_process';
import * as path from 'path';

import type { Tool } from '../../../classes/LLMExecutor.js';
import { reapChild, reapProcessGroup } from '../../../lib/child-reaper.js';
import { getToolAbortSignal, toolAbortReason } from '../../../lib/tool-abort.js';
import { getEffectiveWorkingDirectory } from '../../../lib/working-directory.js';
import type { NativePlugin } from '../../types.js';
import { toolFailure as fail, toolSuccess as succeed } from '../tool-response.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_OUTPUT_CHARS = 256 * 1024;

function truncate(text: string): { text: string; truncated: boolean; original_length: number } {
  if (text.length <= MAX_OUTPUT_CHARS) {
    return { text, truncated: false, original_length: text.length };
  }
  return {
    text: text.slice(0, MAX_OUTPUT_CHARS) + `\n…[truncated ${text.length - MAX_OUTPUT_CHARS} chars]`,
    truncated: true,
    original_length: text.length,
  };
}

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

      // Interrupting the executor aborts this (see lib/tool-abort). Before,
      // nothing reached a running command: a subagent's benchmark loop kept
      // launching llama-bench on the shared GPU after its chat was stopped.
      const signal = getToolAbortSignal();
      if (signal?.aborted) {
        return fail('Command was not run: the call was interrupted', {
          cwd,
          command,
          interrupted: true,
          reason: toolAbortReason(signal),
        });
      }

      return await new Promise<string>((resolve) => {
        let stdout = '';
        let stderr = '';
        let stoppedBy: 'timeout' | 'interrupt' | null = null;
        let closed = false;
        /** The kill of the whole group, once a timeout or an interrupt started it. */
        let reaping: Promise<void> | undefined;
        const start = Date.now();
        // `detached: true` puts the shell (and its descendants) in
        // their own process group whose pgid == child.pid, so a timeout
        // or an interrupt can kill the shell AND every grandchild it
        // spawned (`perf report`, `head`, the command inside a `for`
        // loop). Signalling the shell alone left those running: a
        // `perf report | head -60` held its pipe open so `close` never
        // fired and the call hung, and a loop went on to its next
        // iteration.
        const child = spawn(command, {
          cwd,
          env: { ...process.env, ...envOverrides },
          shell: true,
          windowsHide: true,
          detached: process.platform !== 'win32',
        });

        const stop = (why: 'timeout' | 'interrupt') => {
          if (stoppedBy || closed || typeof child.pid !== 'number') return;
          stoppedBy = why;
          clearTimeout(timer);
          // Windows has no process groups: only the shell can be signalled.
          const reaped = process.platform === 'win32' ? reapChild(child) : reapProcessGroup(child.pid);
          reaping = reaped.catch(() => {});
          void reaped.then(() => {
            // A process that left the group (setsid, a daemon) can still hold
            // our pipes, and `close` waits for them.
            setTimeout(() => {
              if (closed) return;
              child.stdout?.destroy();
              child.stderr?.destroy();
            }, 500).unref?.();
          });
        };
        const timer = setTimeout(() => stop('timeout'), timeoutMs);
        const onAbort = () => stop('interrupt');
        signal?.addEventListener('abort', onAbort, { once: true });

        child.stdout?.on('data', (chunk: Buffer | string) => {
          stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
          if (stdout.length > MAX_OUTPUT_CHARS * 2) stdout = stdout.slice(-MAX_OUTPUT_CHARS * 2);
        });
        child.stderr?.on('data', (chunk: Buffer | string) => {
          stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
          if (stderr.length > MAX_OUTPUT_CHARS * 2) stderr = stderr.slice(-MAX_OUTPUT_CHARS * 2);
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          closed = true;
          resolve(fail(`spawn failed: ${err.message}`, { cwd, command }));
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          closed = true;
          const out = truncate(stdout);
          const errOut = truncate(stderr);
          const report = {
            cwd,
            command,
            exit_code: code,
            elapsed_ms: Date.now() - start,
            stdout: out.text,
            stderr: errOut.text,
            stdout_truncated: out.truncated,
            stderr_truncated: errOut.truncated,
            stdout_original_length: out.original_length,
            stderr_original_length: errOut.original_length,
          };
          // A stopped command answers once its whole group is gone, not when
          // the shell's pipes close: a killed child closes its files before it
          // finishes exiting, and on a loaded CI runner the call returned while
          // that child was still alive.
          const afterReap = (value: string) => void (reaping ?? Promise.resolve()).then(() => resolve(value));
          if (stoppedBy === 'interrupt') {
            afterReap(
              fail('Command was interrupted and killed', {
                ...report,
                interrupted: true,
                reason: signal ? toolAbortReason(signal) : undefined,
              }),
            );
            return;
          }
          if (stoppedBy === 'timeout') {
            afterReap(fail('Command timed out and was killed', { ...report, timeout_ms: timeoutMs }));
            return;
          }
          resolve(succeed({ ...report, exit_code: code ?? 0 }));
        });
      });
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
