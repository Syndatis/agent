import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { runWithToolAbortSignal } from '../../src/lib/tool-abort.js';
import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import { createFileSystemPlugin, quadraticConstruct } from '../../src/plugins/builtin/file-system/index.js';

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

  test('fs_read fills in a missing bound and names where to continue', async () => {
    // A model sent start_line alone 1,463 times against the old refusal.
    const lines = Array.from({ length: 1000 }, (_, i) => `line-${i + 1}`);
    await fs.writeFile(path.join(root, 'long.txt'), lines.join('\n'));

    await runWithWorkingDirectory(root, async () => {
      expect(await execute('fs_read', { path: 'long.txt', start_line: 900 })).toMatchObject({
        ok: true, start_line: 900, end_line: 1000, line_count: 101,
      });
      const open = await execute('fs_read', { path: 'long.txt', start_line: 2 });
      expect(open).toMatchObject({ ok: true, start_line: 2, end_line: 401, next_start_line: 402 });
      expect(String(open.content).split('\n')[0]).toBe('line-2');
      expect(await execute('fs_read', { path: 'long.txt', end_line: 3 })).toMatchObject({
        ok: true, start_line: 1, end_line: 3, content: 'line-1\nline-2\nline-3', next_start_line: 4,
      });
    });
  });

  test('fs_read refuses reversed, oversized, and over-cap reads', async () => {
    await fs.writeFile(path.join(root, 'large.txt'), Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n'));

    await runWithWorkingDirectory(root, async () => {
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

  test('fs_search refuses a quadratic pattern on a megabyte line, at once and with the way round', async () => {
    // One 1 MB line, the shape of a spilled tool result. Run, this lookbehind
    // takes minutes (3.1 s at 100 KB), synchronously in the server process.
    const line = JSON.stringify({ content: 'lorem ipsum dolor sit amet, '.repeat(37_500) });
    await fs.writeFile(path.join(root, 'spill.json'), `{\n${line}\n}`);

    await runWithWorkingDirectory(root, async () => {
      const started = Date.now();
      const refused = await execute('fs_search', { path: 'spill.json', pattern: '(?<=^.{20000}).{1000}' });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain('".{20000}"');
      expect(refused.error).toContain(`line 2 is ${line.length} characters long`);
      expect(refused.error).toContain('fs_read(path, start_line=2, end_line=2, start_char=OFFSET');

      for (const pattern of ['.*xyz', '.{35000}$', '/ipsum[^"]+xyz/', '(?:.|x)*xyz']) {
        expect((await execute('fs_search', { path: 'spill.json', pattern })).ok).toBe(false);
      }
      // Anchored, literal, narrow or small-bounded patterns still run.
      const head = await execute('fs_search', { path: 'spill.json', pattern: '^.{20000}', context_lines: 0, max_matches: 1 });
      expect(head).toMatchObject({ ok: true, match_count: 1 });
      expect((await execute('fs_search', { path: 'spill.json', pattern: 'dolor', max_matches: 3 })).ok).toBe(true);
      expect((await execute('fs_search', { path: 'spill.json', pattern: 'ipsum.{0,200}amet', max_matches: 3 })).ok).toBe(true);
    });
  });

  test('fs_search leaves broad patterns alone on files of ordinary lines', async () => {
    await fs.writeFile(path.join(root, 'short.txt'), 'alpha = 1\nbeta = 2\n'.repeat(5_000));
    await runWithWorkingDirectory(root, async () => {
      const result = await execute('fs_search', { path: 'short.txt', pattern: 'beta.*2', max_matches: 2 });
      expect(result).toMatchObject({ ok: true, match_count: 2, truncated: true });
    });
  });

  test('fs_search bounds missed and anchored backtracking patterns without blocking the event loop', async () => {
    // `\w+missing` is quadratic in the line: at 40,000 characters it finished
    // inside the 1 s budget on a fast machine. Three times that is ~9x the work.
    await fs.writeFile(path.join(root, 'long.txt'), 'a'.repeat(120_000) + '!');
    await runWithWorkingDirectory(root, async () => {
      for (const pattern of ['\\w+missing', '^(a+)+$']) {
        let heartbeat = false;
        const timer = setTimeout(() => { heartbeat = true; }, 20);
        const result = await execute('fs_search', { path: 'long.txt', pattern });
        clearTimeout(timer);
        expect(heartbeat).toBe(true);
        expect(result.ok).toBe(false);
        expect(result.error).toContain('time budget');
        expect(result.error).toContain('fs_read');
      }
    });
  }, 10_000);

  test('fs_search preserves long-line match columns, contexts and caps in the worker', async () => {
    await fs.writeFile(path.join(root, 'long.txt'), 'before\n' + 'a'.repeat(40_000) + ' hit hit\nafter');
    await runWithWorkingDirectory(root, async () => {
      const result = await execute('fs_search', { path: 'long.txt', pattern: 'hit', max_matches: 1, context_lines: 1 });
      expect(result).toMatchObject({ ok: true, total_lines: 3, match_count: 1, truncated: true,
        matches: [{ line: 2, column: 40_002, match: 'hit', before: ['before'], after: ['after'] }] });
    });
  });

  test('interrupting fs_search terminates a busy long-line worker', async () => {
    await fs.writeFile(path.join(root, 'long.txt'), 'a'.repeat(40_000) + '!');
    const controller = new AbortController();
    await runWithWorkingDirectory(root, async () => {
      const timer = setTimeout(() => controller.abort(), 50);
      try {
        const result = await runWithToolAbortSignal(controller.signal, () =>
          execute('fs_search', { path: 'long.txt', pattern: '^(a+)+$' }));
        expect(result).toMatchObject({ ok: false, error: 'Search was interrupted.' });
      } finally {
        clearTimeout(timer);
      }
    });
  });

  test('fs_search advances zero-width Unicode matches past whole code points', async () => {
    for (const text of ['😀', '😀'.repeat(20_000)]) {
      await fs.writeFile(path.join(root, 'unicode.txt'), text);
      await runWithWorkingDirectory(root, async () => {
        const result = await execute('fs_search', { path: 'unicode.txt', pattern: '/(?:)/u', max_matches: 2, context_lines: 0 });
        expect(result).toMatchObject({ ok: true, matches: [
          expect.objectContaining({ column: 1 }), expect.objectContaining({ column: 3 }),
        ] });
      });
    }
  });

  test('quadraticConstruct names the broad repetition a long line makes quadratic', () => {
    expect(quadraticConstruct('(?<=^.{20000}).{1000}')).toBe('.{20000}');
    expect(quadraticConstruct('.{35000}$')).toBe('.{35000}');
    expect(quadraticConstruct('.*xyz')).toBe('.*');
    expect(quadraticConstruct('foo.+?bar')).toBe('.+?');
    expect(quadraticConstruct('a[^"]*b')).toBe('[^"]*');
    expect(quadraticConstruct('[\\s\\S]{1000,}')).toBe('[\\s\\S]{1000,}');
    expect(quadraticConstruct('\\S+=')).toBe('\\S+');
    expect(quadraticConstruct('(.|\\n)*end')).toBe('(.|\\n)*');
    expect(quadraticConstruct('^a|.*b')).toBe('.*');
    expect(quadraticConstruct('^(?<=.{5000})x')).toBe('.{5000}');

    expect(quadraticConstruct('^.{100000}')).toBeNull();
    expect(quadraticConstruct('^\\s*export .*')).toBeNull();
    expect(quadraticConstruct('rows_per_cuda_block\\s*=')).toBeNull();
    expect(quadraticConstruct('.{0,999}x')).toBeNull();
    expect(quadraticConstruct('\\.\\*')).toBeNull();
    expect(quadraticConstruct('[.*]+')).toBeNull();
    expect(quadraticConstruct('\\w+\\s+xyz')).toBeNull();
    expect(quadraticConstruct('(?<=sit )amet')).toBeNull();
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

  test('fs_grep searches recursively, skips noise dirs and binary files, honours globs and containment', async () => {
    await fs.mkdir(path.join(root, 'src', 'sub'), { recursive: true });
    await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'const alpha = 1;\nconst target = "hit";\n');
    await fs.writeFile(path.join(root, 'src', 'sub', 'b.md'), 'target in markdown\n');
    await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'c.ts'), 'const target = "ignored";\n');
    await fs.writeFile(path.join(root, 'src', 'bin.dat'), Buffer.from([0x74, 0x61, 0x72, 0x67, 0x65, 0x74, 0x00, 0x01]));

    await runWithWorkingDirectory(root, async () => {
      const all = await execute('fs_grep', { pattern: 'target' });
      expect(all.ok).toBe(true);
      expect(all.match_count).toBe(2);
      expect(all.skipped_binary).toBe(1);
      expect((all.matches as Array<{ path: string }>).map((m) => m.path)).toEqual(['src/a.ts', 'src/sub/b.md']);

      const tsOnly = await execute('fs_grep', { pattern: 'target', glob: '*.ts' });
      expect(tsOnly.ok).toBe(true);
      expect(tsOnly.match_count).toBe(1);
      expect((tsOnly.matches as Array<{ path: string; line: number }>)[0]).toMatchObject({ path: 'src/a.ts', line: 2 });

      const capped = await execute('fs_grep', { pattern: 'target', max_matches: 1 });
      expect(capped).toMatchObject({ ok: true, match_count: 1, truncated: true, matches_truncated: true });

      const escapedPath = await execute('fs_grep', { pattern: 'target', path: '..' });
      expect(escapedPath.ok).toBe(false);
      const escapedGlob = await execute('fs_grep', { pattern: 'target', glob: '../*.ts' });
      expect(escapedGlob.ok).toBe(false);
    });
  });
});
