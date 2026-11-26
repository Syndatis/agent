import { describe, expect, test } from 'vitest';

import type { ToolExecutionResult } from '../../src/classes/LLMExecutor';
import { createShellExecPlugin } from '../../src/plugins/builtin/shell-exec';

const shellExec = createShellExecPlugin().tools[0];

async function run(command: string): Promise<Record<string, any>> {
  const result: string | ToolExecutionResult = await shellExec.executor({ command });
  return JSON.parse(typeof result === 'string' ? result : result.content);
}

describe('shell_exec results', () => {
  test('a command killed by a signal fails and names the signal', async () => {
    const res = await run("echo started; kill -KILL $$");
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/killed by SIGKILL/);
    expect(res.signal).toBe('SIGKILL');
    expect(res.exit_code).toBeNull();
    expect(res.stdout).toContain('started');
  });

  test('a non-zero exit still answers with its exit code', async () => {
    const res = await run('exit 3');
    expect(res.exit_code).toBe(3);
    expect(res.signal).toBeUndefined();
  });

  test('long output keeps its head and its tail and reports its true length', async () => {
    const res = await run('seq 1 200000; echo LAST_LINE');
    const expected = Array.from({ length: 200000 }, (_, i) => `${i + 1}\n`).join('').length + 'LAST_LINE\n'.length;
    expect(res.stdout_truncated).toBe(true);
    expect(res.stdout_original_length).toBe(expected);
    expect(res.stdout.startsWith('1\n2\n3\n')).toBe(true);
    expect(res.stdout.trimEnd().endsWith('199999\n200000\nLAST_LINE')).toBe(true);
    const dropped = res.stdout.match(/\[truncated (\d+) chars\]/);
    expect(dropped).not.toBeNull();
    expect(res.stdout.length).toBeLessThan(256 * 1024 + 100);
    expect(Number(dropped![1]) + 256 * 1024).toBe(expected);
  });

  test('output under the limit comes back whole', async () => {
    const res = await run('seq 1 1000');
    expect(res.stdout_truncated).toBe(false);
    expect(res.stdout).toBe(Array.from({ length: 1000 }, (_, i) => `${i + 1}\n`).join(''));
  });
});
