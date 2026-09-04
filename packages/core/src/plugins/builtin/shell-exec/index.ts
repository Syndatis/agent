import { spawn } from 'child_process';
import * as path from 'path';

import type { Tool } from '../../../classes/LLMExecutor.js';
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

      return await new Promise<string>((resolve) => {
        let stdout = '';
        let stderr = '';
        let killed = false;
        let exited = false;
        const start = Date.now();
        // `detached: true` puts the shell (and its descendants) in
        // their own process group whose pgid == child.pid. On timeout
        // we signal the whole group with `process.kill(-pid, sig)`,
        // killing the shell AND every grandchild it spawned
        // (`perf report`, `head`, etc.). Without this, a command like
        // `perf report | head -60` could leave `perf` running long
        // after the shell received SIGTERM, because nothing was
        // reading from its pipe — the parent's `close` event then
        // never fires and the tool call hangs indefinitely.
        const child = spawn(command, {
          cwd,
          env: { ...process.env, ...envOverrides },
          shell: true,
          windowsHide: true,
          detached: process.platform !== 'win32',
        });

        // Signal the entire process group on POSIX; on Windows fall
        // back to direct child kill (no POSIX process groups exist).
        const killGroup = (signal: NodeJS.Signals) => {
          if (process.platform === 'win32') {
            try { child.kill(signal); } catch { /* already gone */ }
            return;
          }
          if (typeof child.pid !== 'number') return;
          try {
            // Negative pid = "send to the process group with this pgid".
            process.kill(-child.pid, signal);
          } catch (err) {
            // ESRCH = group already gone (race with normal exit) —
            // fine. Anything else: fall back to direct kill.
            const code = (err as NodeJS.ErrnoException).code;
            if (code !== 'ESRCH') {
              try { child.kill(signal); } catch { /* already gone */ }
            }
          }
        };

        const timer = setTimeout(() => {
          killed = true;
          killGroup('SIGTERM');
          // Escalate to SIGKILL if the process group is still alive
          // 5s after SIGTERM. We track this via our own `exited`
          // flag rather than `child.killed` — the latter goes true
          // the moment kill() *sent* the signal, not when the
          // process actually died, so the original guard was always
          // false and SIGKILL never fired.
          setTimeout(() => {
            if (!exited) killGroup('SIGKILL');
          }, 5000);
        }, timeoutMs);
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
          exited = true;
          resolve(fail(`spawn failed: ${err.message}`, { cwd, command }));
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          exited = true;
          const elapsed = Date.now() - start;
          const out = truncate(stdout);
          const errOut = truncate(stderr);
          if (killed) {
            resolve(
              fail('Command timed out and was killed', {
                cwd,
                command,
                exit_code: code,
                elapsed_ms: elapsed,
                stdout: out.text,
                stderr: errOut.text,
                stdout_truncated: out.truncated,
                stderr_truncated: errOut.truncated,
                stdout_original_length: out.original_length,
                stderr_original_length: errOut.original_length,
                timeout_ms: timeoutMs,
              }),
            );
            return;
          }
          resolve(
            succeed({
              cwd,
              command,
              exit_code: code ?? 0,
              elapsed_ms: elapsed,
              stdout: out.text,
              stderr: errOut.text,
              stdout_truncated: out.truncated,
              stderr_truncated: errOut.truncated,
              stdout_original_length: out.original_length,
              stderr_original_length: errOut.original_length,
            }),
          );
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
