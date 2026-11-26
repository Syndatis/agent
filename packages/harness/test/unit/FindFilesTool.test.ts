/**
 * find_files: glob plus regex content filtering.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { runWithWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createFindFilesTool } from '../../src/tools/FindFilesTool.js';

const tool = createFindFilesTool();

async function run(args: Record<string, unknown>): Promise<any> {
  return JSON.parse((await tool.executor(args)) as string);
}

describe('find_files', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'harness-find-files-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('finishes on patterns that match the empty string, with matches capped per file', async () => {
    writeFileSync(join(dir, 'two.txt'), 'first line\nsecond line\n');
    writeFileSync(join(dir, 'long.txt'), 'x\n'.repeat(1000));

    for (const contentExpression of ['.*', '\\s*', '^', '(foo)?']) {
      const res = await run({ pattern: '*.txt', directory: dir, contentExpression });
      expect(res.error).toBeUndefined();
      expect(res.count).toBe(2);
      for (const file of res.files) expect(file.contentMatches.length).toBeLessThanOrEqual(100);
    }

    const res = await run({ pattern: 'long.txt', directory: dir, contentExpression: '.*' });
    expect(res.files[0].contentMatches).toHaveLength(100);
  });

  it('keeps per-file matches when one file in a batch fills the worker limit', async () => {
    writeFileSync(join(dir, 'many.txt'), 'hit '.repeat(150));
    writeFileSync(join(dir, 'some.txt'), 'hit '.repeat(60));

    const res = await run({ pattern: '*.txt', directory: dir, contentExpression: 'hit' });

    const byName = Object.fromEntries(res.files.map((f: any) => [f.path, f.contentMatches.length]));
    expect(byName).toEqual({ 'many.txt': 100, 'some.txt': 60 });
  });

  it('fails a pattern that backtracks badly instead of blocking the process', async () => {
    writeFileSync(join(dir, 'a.txt'), `${'a'.repeat(40)}b`);

    const res = await run({ pattern: '*.txt', directory: dir, contentExpression: '(a+)+$' });

    expect(res.count).toBe(0);
    expect(res.error).toMatch(/time budget/);
  });

  it('reports an invalid regex rather than an empty result', async () => {
    writeFileSync(join(dir, 'a.txt'), 'text');

    const res = await run({ pattern: '*.txt', directory: dir, contentExpression: '(' });

    expect(res.error).toMatch(/Invalid contentExpression/);
  });

  it('searches content in every file, not only the first maxResults', async () => {
    for (let i = 0; i < 150; i++) {
      writeFileSync(join(dir, `f${String(i).padStart(3, '0')}.ts`), i === 120 ? 'const needle = 1;\n' : 'const hay = 1;\n');
    }

    const res = await run({ pattern: '*.ts', directory: dir, contentExpression: 'needle', maxResults: 10 });

    expect(res.count).toBe(1);
    expect(res.files[0].path).toBe('f120.ts');
    expect(res.truncated).toBeUndefined();
  });

  it('says when it stopped at maxResults', async () => {
    for (let i = 0; i < 5; i++) writeFileSync(join(dir, `f${i}.txt`), 'needle');

    expect(await run({ pattern: '*.txt', directory: dir, maxResults: 2 })).toMatchObject({ count: 2, truncated: true });
    expect(await run({ pattern: '*.txt', directory: dir, contentExpression: 'needle', maxResults: 2 }))
      .toMatchObject({ count: 2, truncated: true });
    expect((await run({ pattern: '*.txt', directory: dir, maxResults: 5 })).truncated).toBeUndefined();
  });

  it('searches the run\'s working directory when no directory is given', async () => {
    writeFileSync(join(dir, 'here.md'), '# here');

    const res = await runWithWorkingDirectory(dir, () => run({ pattern: '*.md' }));

    expect(res.searchDirectory).toBe(dir);
    expect(res.files.map((f: any) => f.path)).toEqual(['here.md']);
  });
});
