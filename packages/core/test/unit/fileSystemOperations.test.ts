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

describe('fs_read character windows', () => {
  let root: string;
  // 6 UTF-16 units, 11 UTF-8 bytes: a byte offset and a character offset part ways at once.
  const unit = 'ab—c😀';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-char-window-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  test('windows of a 1 MB single-line file are exact String#slice windows, read quickly', async () => {
    const text = unit.repeat(Math.ceil(1_000_000 / unit.length));
    await fs.writeFile(path.join(root, 'one-line.json'), text);

    await runWithWorkingDirectory(root, async () => {
      for (const offset of [0, 500_004, text.length - 1_002]) {
        const started = Date.now();
        const result = await execute('fs_read', { path: 'one-line.json', start_char: offset, max_chars: 20_000 });
        expect(Date.now() - started).toBeLessThan(2_000);
        const end = Math.min(offset + 20_000, text.length);
        expect(result).toMatchObject({ ok: true, mode: 'char_window', total_chars: text.length, start_char: offset, end_char: end });
        expect(result.content).toBe(text.slice(offset, end));
        expect(result.next_start_char).toBe(end < text.length ? end : undefined);
      }
    });
  });

  test('a boundary inside a surrogate pair moves to its start, and cursor windows tile exactly', async () => {
    const text = `x${unit.repeat(40)}😀`;
    await fs.writeFile(path.join(root, 'emoji.txt'), text);
    const emoji = text.indexOf('😀');

    await runWithWorkingDirectory(root, async () => {
      const inside = await execute('fs_read', { path: 'emoji.txt', start_char: emoji + 1, max_chars: 3 });
      expect(inside).toMatchObject({ start_char: emoji });
      expect(String(inside.content).startsWith('😀')).toBe(true);

      for (const size of [1, 2, 5, 7]) {
        let joined = '';
        for (let offset = 0; offset < text.length;) {
          const part = await execute('fs_read', { path: 'emoji.txt', start_char: offset, max_chars: size });
          joined += part.content;
          if (part.next_start_char === undefined) break;
          offset = Number(part.next_start_char);
        }
        expect(joined).toBe(text);
      }
    });
  });

  test('past the end the window is empty and names total_chars', async () => {
    await fs.writeFile(path.join(root, 'short.txt'), 'hello');
    await runWithWorkingDirectory(root, async () => {
      const result = await execute('fs_read', { path: 'short.txt', start_char: 50 });
      expect(result).toMatchObject({ ok: true, content: '', total_chars: 5, start_char: 5, end_char: 5 });
      expect(result.next_start_char).toBeUndefined();
    });
  });

  test('cursor windows always advance over emoji and stay within the maximum inline size', async () => {
    const text = `😀${'a'.repeat(25_000)}😀`;
    await fs.writeFile(path.join(root, 'cursor.txt'), text);
    const short = '😀ab😀';
    await fs.writeFile(path.join(root, 'cursor-short.txt'), short);
    await runWithWorkingDirectory(root, async () => {
      for (const lineArgs of [{}, { start_line: 1, end_line: 1 }]) {
        for (const size of [1, 2, 20_000]) {
          const expected = size < 3 ? short : text;
          const file = size < 3 ? 'cursor-short.txt' : 'cursor.txt';
          let joined = '';
          let offset = 0;
          for (let calls = 0; calls <= expected.length; calls++) {
            const part = await execute('fs_read', { path: file, ...lineArgs, start_char: offset, max_chars: size });
            expect(part.ok).toBe(true);
            expect(String(part.content).length).toBeLessThanOrEqual(Math.max(2, size));
            joined += part.content;
            if (part.next_start_char === undefined) break;
            expect(part.next_start_char).toBeGreaterThan(offset);
            offset = Number(part.next_start_char);
          }
          expect(joined).toBe(expected);
        }
        const inside = await execute('fs_read', { path: 'cursor.txt', ...lineArgs, start_char: 1, max_chars: 20_000 });
        expect(String(inside.content).length).toBeLessThanOrEqual(20_000);
      }
    });
  });

  test('with start_line = end_line the window is within that one line', async () => {
    const long = unit.repeat(10_000);
    await fs.writeFile(path.join(root, 'pretty.json'), `{\n  "value": "${long}",\n  "n": 1\n}\n`);
    const line = `  "value": "${long}",`;

    await runWithWorkingDirectory(root, async () => {
      const result = await execute('fs_read', { path: 'pretty.json', start_line: 2, end_line: 2, start_char: 30_000, max_chars: 600 });
      expect(result).toMatchObject({
        ok: true, mode: 'char_window', line: 2, total_lines: 4, line_chars: line.length,
        start_char: 30_000, end_char: 30_600, next_start_char: 30_600, content: line.slice(30_000, 30_600),
      });
      const tail = await execute('fs_read', { path: 'pretty.json', start_line: 2, end_line: 2, start_char: line.length - 10 });
      expect(tail.content).toBe(line.slice(-10));
      expect(tail.next_start_char).toBeUndefined();
    });
  });

  test('streamed line windows handle CRLF and UTF-8 sequences across buffer boundaries', async () => {
    const lines = ['a'.repeat(65_535), `😀${'b'.repeat(65_529)}😀`, '', 'tail😀'];
    const doc = lines.join('\r\n') + '\r\n';
    await fs.writeFile(path.join(root, 'chunks.txt'), doc);
    await runWithWorkingDirectory(root, async () => {
      for (let i = 0; i < lines.length; i++) {
        const offset = Math.max(0, lines[i].length - 8);
        const part = await execute('fs_read', { path: 'chunks.txt', start_line: i + 1, end_line: i + 1, start_char: offset });
        expect(part).toMatchObject({ ok: true, total_lines: lines.length, line_chars: lines[i].length, content: lines[i].slice(offset) });
      }
      for (const bounds of [{ start_line: 0, end_line: 0 }, { start_line: 1.5, end_line: 1.5 }, { start_line: '1', end_line: '1' }]) {
        expect((await execute('fs_read', { path: 'chunks.txt', start_char: 0, ...bounds })).ok).toBe(false);
      }
    });
  });

  test('refuses a multi-line range, a window over the cap, and bad offsets', async () => {
    await fs.writeFile(path.join(root, 'f.txt'), 'a\nb\nc');
    await runWithWorkingDirectory(root, async () => {
      expect((await execute('fs_read', { path: 'f.txt', start_line: 1, end_line: 3, start_char: 0 })).error)
        .toMatch(/whole file, or ONE line/);
      expect((await execute('fs_read', { path: 'f.txt', start_line: 1, start_char: 0 })).error)
        .toMatch(/whole file, or ONE line/);
      expect((await execute('fs_read', { path: 'f.txt', start_line: 9, end_line: 9, start_char: 0 })).error)
        .toMatch(/past the end of the file \(3 lines\)/);
      expect((await execute('fs_read', { path: 'f.txt', start_char: 0, max_chars: 20_001 })).error)
        .toMatch(/capped at 20,000/);
      expect((await execute('fs_read', { path: 'f.txt', start_char: -1 })).error).toMatch(/start_char must be/);
      expect((await execute('fs_read', { path: 'f.txt', start_char: 0, encoding: 'base64' })).error).toMatch(/UTF-8 text only/);
    });
  });
});
