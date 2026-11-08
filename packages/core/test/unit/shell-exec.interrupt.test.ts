/**
 * Interrupting an executor must stop the command a running `shell_exec` call
 * started, and everything that command started.
 *
 * Seen 2026-10-08: a chat was stopped while its SimpleCoder subagent ran
 * `for i in 1 2 3; do ... llama-bench ...; done`. The chat read idle, but the
 * interrupt only aborted the model request, so the loop went on launching
 * llama-bench on the shared GPU until it was killed by hand.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { wrapToolForDescriptive } from '../../src/agents/descriptive-tool';
import type { ToolExecutionResult } from '../../src/classes/LLMExecutor';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor';
import { runWithToolAbortSignal } from '../../src/lib/tool-abort';
import { createShellExecPlugin } from '../../src/plugins/builtin/shell-exec';

const shellExec = createShellExecPlugin().tools[0];

function parse(result: string | ToolExecutionResult): Record<string, unknown> {
  return JSON.parse(typeof result === 'string' ? result : result.content);
}

function alive(pid: number): boolean {
  // process.kill(pid, 0) succeeds for zombies too, and a freshly killed
  // child can linger as a zombie until init reaps it — especially on a
  // loaded CI runner. Treat a zombie (or a vanished /proc entry) as dead.
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = stat.match(/\)\s+(\w)/)?.[1];
      if (state === 'Z') return false;
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function pidFrom(file: string): Promise<number> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const pid = Number.parseInt(readFileSync(file, 'utf8').trim(), 10);
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${file} was never written`);
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shell-exec-interrupt-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * The shape of the incident: a shell loop whose body is a long-running child.
 * `childPrelude` runs in the child before it reports its pid.
 */
function loopArgs(childPrelude = '') {
  return {
    wfDescription: 'Run the benchmark loop',
    command: `echo $$ > "$D/shell.pid"; for i in 1 2 3; do sh -c '${childPrelude}echo $$ > "$D/child.pid"; exec sleep 30'; done`,
    env: { D: dir },
    timeout_ms: 60_000,
  };
}

describe('shell_exec interrupt', () => {
  test('interrupting the executor kills the shell and its child, and reports the call as interrupted', async () => {
    const exec = new OpenAILLMExecutor('test-key-not-used');
    exec.addTool(wrapToolForDescriptive(shellExec));

    const t0 = Date.now();
    const call = exec.executeTool({ id: 'c1', name: 'shell_exec', arguments: loopArgs() });
    const shell = await pidFrom(join(dir, 'shell.pid'));
    const child = await pidFrom(join(dir, 'child.pid'));
    expect(alive(shell)).toBe(true);
    expect(alive(child)).toBe(true);

    exec.interrupt('Stopped by the test');
    const result = parse(await call);

    expect(result.ok).toBe(false);
    expect(result.interrupted).toBe(true);
    expect(result.reason).toBe('Stopped by the test');
    expect(result.error).toMatch(/interrupted/i);
    expect(Date.now() - t0).toBeLessThan(10_000); // the loop would run 90 s
    expect(alive(shell)).toBe(false);
    expect(alive(child)).toBe(false);
  }, 15_000);

  test('a child that ignores SIGTERM is SIGKILLed after the grace period', async () => {
    const exec = new OpenAILLMExecutor('test-key-not-used');
    exec.addTool(shellExec);

    const call = exec.executeTool({
      id: 'c1',
      name: 'shell_exec',
      // Ignored signals survive exec, so the `sleep` ignores SIGTERM too.
      arguments: loopArgs('trap "" TERM; '),
    });
    const shell = await pidFrom(join(dir, 'shell.pid'));
    const child = await pidFrom(join(dir, 'child.pid'));

    const t0 = Date.now();
    exec.interrupt('Stopped by the test');
    const result = parse(await call);

    expect(result.interrupted).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_500);
    expect(alive(shell)).toBe(false);
    expect(alive(child)).toBe(false);
  }, 15_000);

  test("interrupting a parent executor reaches a command its subagent's executor is running", async () => {
    // A persona subagent runs on its own executor, inside the parent's
    // `run_subagent` call. Interrupting only the parent must still stop it.
    const subagent = new OpenAILLMExecutor('test-key-not-used');
    subagent.addTool(shellExec);
    const parent = new OpenAILLMExecutor('test-key-not-used');
    parent.addTool({
      name: 'run_subagent',
      parameters: [],
      executor: () => subagent.executeTool({ id: 's1', name: 'shell_exec', arguments: loopArgs() }),
    });

    const call = parent.executeTool({ id: 'p1', name: 'run_subagent', arguments: {} });
    const shell = await pidFrom(join(dir, 'shell.pid'));
    const child = await pidFrom(join(dir, 'child.pid'));

    parent.interrupt('Stopped by the test');
    const result = parse(await call);

    expect(result.interrupted).toBe(true);
    expect(alive(shell)).toBe(false);
    expect(alive(child)).toBe(false);
  }, 15_000);

  test('a call whose signal is already aborted runs nothing', async () => {
    const controller = new AbortController();
    controller.abort(new Error('Stopped by the test'));

    const result = parse(
      await runWithToolAbortSignal(controller.signal, () => shellExec.executor(loopArgs())),
    );

    expect(result.ok).toBe(false);
    expect(result.interrupted).toBe(true);
    expect(existsSync(join(dir, 'shell.pid'))).toBe(false);
  });
});
