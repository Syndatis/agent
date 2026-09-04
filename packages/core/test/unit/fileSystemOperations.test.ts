import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import { createFileSystemPlugin } from '../../src/plugins/builtin/file-system/index.js';

type ToolResult = { ok: boolean; error?: string; [key: string]: unknown };

function tool(name: string) {
  return createFileSystemPlugin().tools.find((candidate) => candidate.name === name)!;
}

async function execute(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const result = await tool(name).executor(args);
  const text = typeof result === 'string' ? result : result.content;
  return JSON.parse(text) as ToolResult;
}

describe('file-system operation contracts', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-operations-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  test('fs_read returns an exact one-indexed line window', async () => {
    await fs.writeFile(path.join(root, 'large.txt'), 'one\ntwo\nthree\nfour\nfive');

    await runWithWorkingDirectory(root, async () => {
      const result = await execute('fs_read', {
        path: 'large.txt',
        start_line: 2,
        end_line: 4,
      });
      expect(result).toMatchObject({
        ok: true,
        mode: 'line_range',
        total_lines: 5,
        start_line: 2,
        end_line: 4,
        line_count: 3,
        content: 'two\nthree\nfour',
      });
    });
  });

  test('fs_read refuses ambiguous, reversed, oversized, and over-cap reads', async () => {
    await fs.writeFile(path.join(root, 'large.txt'), Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n'));

    await runWithWorkingDirectory(root, async () => {
      expect((await execute('fs_read', { path: 'large.txt', start_line: 2 })).error)
        .toMatch(/Both start_line and end_line/);
      expect((await execute('fs_read', { path: 'large.txt', start_line: 4, end_line: 2 })).error)
        .toMatch(/must be >=/);
      expect((await execute('fs_read', { path: 'large.txt', start_line: 1, end_line: 5001 })).error)
        .toMatch(/capped at 5,000 lines/);

      const capped = await execute('fs_read', { path: 'large.txt', max_bytes: 10 });
      expect(capped).toMatchObject({ ok: false, total_lines: 20, max_bytes: 10 });
      expect(capped.error).toMatch(/too large for a full read/);
    });
  });

  test('fs_edit refuses multiple matches without changing the file', async () => {
    const target = path.join(root, 'edit.txt');
    await fs.writeFile(target, 'same middle same');

    await runWithWorkingDirectory(root, async () => {
      const refused = await execute('fs_edit', {
        path: 'edit.txt',
        old_string: 'same',
        new_string: 'changed',
      });
      expect(refused.ok).toBe(false);
      expect(refused.error).toMatch(/matches 2 times/);
      expect(await fs.readFile(target, 'utf8')).toBe('same middle same');

      const replaced = await execute('fs_edit', {
        path: 'edit.txt',
        old_string: 'same',
        new_string: 'changed',
        replace_all: true,
      });
      expect(replaced).toMatchObject({ ok: true, replacements: 2 });
      expect(await fs.readFile(target, 'utf8')).toBe('changed middle changed');
    });
  });

  test('fs_search reports context and only marks a genuinely truncated result', async () => {
    await fs.writeFile(path.join(root, 'search.txt'), 'before\nneedle\nafter\nneedle');

    await runWithWorkingDirectory(root, async () => {
      const exact = await execute('fs_search', {
        path: 'search.txt',
        pattern: 'needle',
        context_lines: 1,
        max_matches: 2,
      });
      expect(exact).toMatchObject({ ok: true, match_count: 2, truncated: false });
      expect(exact.matches).toEqual([
        expect.objectContaining({ line: 2, column: 1, before: ['before'], after: ['after'] }),
        expect.objectContaining({ line: 4, column: 1, before: ['after'], after: [] }),
      ]);

      const truncated = await execute('fs_search', {
        path: 'search.txt',
        pattern: 'needle',
        max_matches: 1,
      });
      expect(truncated).toMatchObject({ ok: true, match_count: 1, truncated: true });
    });
  });

  test('fs_glob stays project-relative and distinguishes exact from truncated results', async () => {
    await fs.writeFile(path.join(root, 'a.ts'), '');
    await fs.writeFile(path.join(root, 'b.ts'), '');

    await runWithWorkingDirectory(root, async () => {
      const exact = await execute('fs_glob', { pattern: '*.ts', max_results: 2 });
      expect(exact).toMatchObject({ ok: true, count: 2, truncated: false });

      const truncated = await execute('fs_glob', { pattern: '*.ts', max_results: 1 });
      expect(truncated).toMatchObject({ ok: true, count: 1, truncated: true });

      const escaped = await execute('fs_glob', { pattern: '../*.ts' });
      expect(escaped.ok).toBe(false);
      expect(escaped.error).toMatch(/inside the project/);
    });
  });
});
