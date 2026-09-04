import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { describe, expect, test } from 'vitest';

import {
  runWithWorkingDirectory,
  getEffectiveWorkingDirectory,
  resolveProjectWorkingDirectory,
} from '../../src/lib/working-directory';
import { createFileSystemPlugin } from '../../src/plugins/builtin/file-system/index';

describe('working-directory async context', () => {
  test('falls back to process.cwd() outside any run', () => {
    expect(getEffectiveWorkingDirectory()).toBe(process.cwd());
  });

  test('scopes the value and nests, then restores', () => {
    const out = runWithWorkingDirectory('/tmp/outer', () => {
      const outer = getEffectiveWorkingDirectory();
      const inner = runWithWorkingDirectory('/tmp/inner', () => getEffectiveWorkingDirectory());
      return { outer, inner };
    });
    expect(out.outer).toBe('/tmp/outer');
    expect(out.inner).toBe('/tmp/inner');
    // Restored after the scope ends.
    expect(getEffectiveWorkingDirectory()).toBe(process.cwd());
  });

  test('a falsy dir runs fn unchanged (inherits outer)', () => {
    expect(runWithWorkingDirectory(undefined, () => getEffectiveWorkingDirectory())).toBe(process.cwd());
    const v = runWithWorkingDirectory('/tmp/x', () =>
      runWithWorkingDirectory(undefined, () => getEffectiveWorkingDirectory()),
    );
    expect(v).toBe('/tmp/x');
  });
});

describe('resolveProjectWorkingDirectory', () => {
  test('absolute projectDirectory is used as-is', () => {
    expect(resolveProjectWorkingDirectory({ projectDirectory: '/home/dev/llama.cpp' })).toBe(
      '/home/dev/llama.cpp',
    );
  });

  test('projectFolder key is honored too', () => {
    expect(resolveProjectWorkingDirectory({ projectFolder: '/x/y' })).toBe('/x/y');
  });

  test('a relative value resolves against process.cwd()', () => {
    expect(resolveProjectWorkingDirectory({ projectDirectory: 'sub/dir' })).toBe(
      path.resolve(process.cwd(), 'sub/dir'),
    );
  });

  test('explicit workingDirectory wins over projectDirectory', () => {
    expect(resolveProjectWorkingDirectory({ workingDirectory: '/a', projectDirectory: '/b' })).toBe('/a');
  });

  test('no recognised param falls back to process.cwd()', () => {
    expect(resolveProjectWorkingDirectory({ foo: 'bar' })).toBe(process.cwd());
    expect(resolveProjectWorkingDirectory(undefined)).toBe(process.cwd());
    expect(resolveProjectWorkingDirectory({ projectDirectory: '   ' })).toBe(process.cwd());
  });
});

describe('native fs tools honor the working-directory context', () => {
  test('fs_read resolves a relative path against the run dir, not process.cwd()', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'wd-test-'));
    try {
      writeFileSync(path.join(dir, 'hello.txt'), 'AUDIT-TARGET-CONTENT', 'utf8');
      const fsRead = createFileSystemPlugin().tools.find(t => t.name === 'fs_read')!;
      expect(fsRead).toBeDefined();

      // Inside the context: a relative path resolves under `dir`.
      const inside = (await runWithWorkingDirectory(dir, () =>
        fsRead.executor({ path: 'hello.txt' }),
      )) as string;
      const insideObj = JSON.parse(inside) as Record<string, unknown>;
      expect(insideObj.ok).toBe(true);
      expect(inside).toContain('AUDIT-TARGET-CONTENT');

      // Outside the context: the same relative path resolves under
      // process.cwd() (the test dir), where the file does not exist.
      const outside = JSON.parse((await fsRead.executor({ path: 'hello.txt' })) as string) as Record<
        string,
        unknown
      >;
      expect(outside.ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('shell tool working-directory contract', () => {
  test('describes the same project-directory default that the executor uses', async () => {
    const { createShellExecPlugin } = await import('../../src/plugins/builtin/shell-exec/index');
    const tool = createShellExecPlugin().tools.find((candidate) => candidate.name === 'shell_exec')!;
    const cwd = tool.parameters.find((parameter) => parameter.name === 'cwd');
    expect(cwd?.description).toContain('agent project directory');
    expect(cwd?.description).not.toContain('process cwd');
  });
});
