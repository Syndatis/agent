/**
 * Tests for shell_exec's timeout enforcement.
 *
 * The original implementation had two compounding bugs:
 *   1. spawn() was called with `shell: true` but NOT `detached: true`,
 *      so the shell's grandchildren (the actual commands in a pipe)
 *      weren't in a process group we could signal. `child.kill()`
 *      only signalled the shell; the pipe's `head` segment would
 *      finish on its own but `perf report` (or any other CPU-bound
 *      grandchild) kept running, holding pipes open, so the `close`
 *      event on the shell never fired and the tool hung forever.
 *   2. The SIGKILL escalation guard was `if (!child.killed)`. Node
 *      sets `subprocess.killed = true` the moment `kill()` *sent* the
 *      signal — not when the child actually exited. So the escalation
 *      check was always false and SIGKILL never fired.
 *
 * These tests cover both scenarios via realistic pipe shapes.
 */

import { describe, test, expect } from 'vitest';

import type { ToolExecutionResult } from '../../src/classes/LLMExecutor';
import { createShellExecPlugin } from '../../src/plugins/builtin/shell-exec';

const shellExec = createShellExecPlugin().tools[0];

function toolText(result: string | ToolExecutionResult): string {
  return typeof result === 'string' ? result : result.content;
}

describe('shell_exec timeout', () => {
  // Tight bound chosen so a real bug (tool hangs the full 60s sleep)
  // dwarfs the bound — vitest's default 5s test timeout would still
  // catch it, but an explicit assertion makes the failure message
  // clear ("tool ran for X ms when the timeout was Y").
  const expectTimeoutCloseTo = (elapsed: number, target: number): void => {
    expect(elapsed).toBeGreaterThanOrEqual(target);
    expect(elapsed).toBeLessThan(target + 6000); // 5s SIGKILL escalation grace + overhead
  };

  test('kills a pipeline whose head segment never reads (`sleep | head -c 0`)', async () => {
    const t0 = Date.now();
    const result = JSON.parse(
      toolText(await shellExec.executor({
        command: 'sleep 60 | head -c 1',
        timeout_ms: 2000,
      })),
    );
    const elapsed = Date.now() - t0;
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/timed out/i);
    expect(result.timeout_ms).toBe(2000);
    expectTimeoutCloseTo(elapsed, 2000);
  }, 15000);

  test('kills a pipeline of CPU-bound work, not just the shell', async () => {
    // `yes` is a CPU-bound generator. Piping it through wc means the
    // shell sees neither end die naturally. If we only killed the
    // shell, `yes` would orphan and keep filling the pipe to the
    // detached `wc`; the test would hang past its hard timeout.
    const t0 = Date.now();
    const result = JSON.parse(
      toolText(await shellExec.executor({
        command: 'yes | wc -l',
        timeout_ms: 1500,
      })),
    );
    const elapsed = Date.now() - t0;
    expect(result.ok).toBe(false);
    expectTimeoutCloseTo(elapsed, 1500);
  }, 15000);

  test('respects the lower bound — values below 1000ms are clamped up', async () => {
    // `Math.min(Math.max(1000, requested), MAX_TIMEOUT_MS)` floors at
    // 1s. A requested 50ms therefore takes ~1s, not 50ms — guard
    // against future refactors that strip the lower bound.
    const t0 = Date.now();
    const result = JSON.parse(
      toolText(await shellExec.executor({
        command: 'sleep 10',
        timeout_ms: 50,
      })),
    );
    const elapsed = Date.now() - t0;
    expect(result.ok).toBe(false);
    expect(result.timeout_ms).toBe(1000); // clamped
    expectTimeoutCloseTo(elapsed, 1000);
  }, 15000);

  test('fast normal commands return promptly (no timeout penalty)', async () => {
    const t0 = Date.now();
    const result = JSON.parse(
      toolText(await shellExec.executor({
        command: 'echo hello',
        timeout_ms: 5000,
      })),
    );
    const elapsed = Date.now() - t0;
    expect(result.ok).toBe(true);
    expect(result.stdout).toMatch(/hello/);
    expect(elapsed).toBeLessThan(1500); // spawn overhead + tiny exec
  });

  test('command exit code and stdout flow through unchanged', async () => {
    const result = JSON.parse(
      toolText(await shellExec.executor({
        command: 'echo out && echo err 1>&2 && exit 7',
        timeout_ms: 5000,
      })),
    );
    expect(result.ok).toBe(true); // tool itself succeeded
    expect(result.exit_code).toBe(7);
    expect(result.stdout).toMatch(/^out/);
    expect(result.stderr).toMatch(/^err/);
  });
});
