import { spawn } from 'node:child_process';

import { describe, expect, test } from 'vitest';

import {
  childProcessOf,
  reapChild,
  supportsParentDeathSignal,
  withParentDeathSignal,
} from '../../src/lib/child-reaper';

/** A child that ignores SIGTERM — the shape that used to survive shutdown. */
function stubbornChild() {
  return spawn(process.execPath, [
    '-e',
    "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('ready');",
  ]);
}

function politeChild() {
  return spawn(process.execPath, [
    '-e',
    "setInterval(() => {}, 1000); console.log('ready');",
  ]);
}

/**
 * Wait until the child has actually run its script.
 *
 * The `spawn` event only means the process exists — signalling that early
 * races the handler registration, and the "stubborn" child dies to the default
 * SIGTERM action instead of ignoring it.
 */
function untilReady(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve) => {
    child.stdout?.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('ready')) resolve();
    });
  });
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('reapChild', () => {
  test('a child that exits on SIGTERM is reaped', { timeout: 15_000 }, async () => {
    const child = politeChild();
    await untilReady(child);
    await reapChild(child);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(alive(child.pid!)).toBe(false);
  });

  test('a child that IGNORES SIGTERM is escalated to SIGKILL', { timeout: 15_000 }, async () => {
    const child = stubbornChild();
    await untilReady(child);

    // The old implementation polled `ChildProcess.killed`, which is true as
    // soon as a signal is delivered — so its 2s wait loop exited immediately
    // and it never escalated, leaving exactly this process running forever.
    expect(child.killed).toBe(false);
    await reapChild(child, 500);

    expect(child.signalCode).toBe('SIGKILL');
    expect(alive(child.pid!)).toBe(false);
  });

  test('reaping an already-dead child is a no-op', { timeout: 15_000 }, async () => {
    const child = politeChild();
    await untilReady(child);
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    await expect(reapChild(child)).resolves.toBeUndefined();
  });

  test('tolerates undefined, for non-stdio transports', async () => {
    await expect(reapChild(undefined)).resolves.toBeUndefined();
    await expect(reapChild(null)).resolves.toBeUndefined();
  });
});

describe('withParentDeathSignal', () => {
  test('wraps the command where the kernel supports it', () => {
    const wrapped = withParentDeathSignal('example-mcp-server', ['--db-path', '/tmp/x']);
    if (supportsParentDeathSignal()) {
      expect(wrapped.command).toBe('setpriv');
      expect(wrapped.args).toEqual([
        '--pdeathsig',
        'TERM',
        '--',
        'example-mcp-server',
        '--db-path',
        '/tmp/x',
      ]);
    } else {
      // No platform branch at the call site: unsupported means unchanged.
      expect(wrapped).toEqual({ command: 'example-mcp-server', args: ['--db-path', '/tmp/x'] });
    }
  });

  test('never mutates the caller´s argument array', () => {
    const args = ['--db-path', '/tmp/x'];
    withParentDeathSignal('cmd', args);
    expect(args).toEqual(['--db-path', '/tmp/x']);
  });
});

describe('childProcessOf', () => {
  test('finds the child under either SDK field name', () => {
    const proc = { kill: () => true };
    expect(childProcessOf({ _childProcess: proc })).toBe(proc);
    expect(childProcessOf({ _process: proc })).toBe(proc);
  });

  test('returns undefined when there is no process', () => {
    expect(childProcessOf({})).toBeUndefined();
    expect(childProcessOf(undefined)).toBeUndefined();
    expect(childProcessOf({ _process: 'not-a-process' })).toBeUndefined();
  });
});
