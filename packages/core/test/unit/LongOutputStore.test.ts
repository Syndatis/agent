import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import { createFileSystemPlugin } from '../../src/plugins/builtin/file-system/index.js';
import { FileService } from '../../src/services/FileService';
import { captureIfTooLong, captureToolResult } from '../../src/services/LongOutputStore';

let testDataDir: string;

beforeEach(async () => {
  testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'long-output-store-'));
  vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(testDataDir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(testDataDir, { recursive: true, force: true });
});

/** A tool result as the file-system plugin emits it (JSON in `content`). */
type ToolResult = { ok: boolean; error?: string; [key: string]: unknown };

async function runFileSystemTool(
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const tool = createFileSystemPlugin().tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no such file-system tool: ${name}`);
  const result = await tool.executor(args);
  const text = typeof result === 'string' ? result : result.content;
  return JSON.parse(text) as ToolResult;
}

/** The window the hint tells the reader to use, read back from the hint. */
function windowFromHint(hint: string): number {
  const m = /\^\.\{(\d+)\}/.exec(hint);
  if (!m) throw new Error(`hint names no search window: ${hint}`);
  return Number(m[1]);
}

type SearchMatch = { line: number; column: number; match: string };

/**
 * The recovery procedure `_readHint` documents, driven through the REAL fs
 * tools: the head probe names the first long line, and fs_read's character
 * windows on THAT line, stepped by the window, are joined until one names no
 * next_start_char.
 */
async function recoverFirstLongLine(fullPath: string, window: number): Promise<string> {
  const head = await runFileSystemTool('fs_search', {
    path: fullPath,
    pattern: `^.{${window}}`,
    context_lines: 0,
    max_matches: 1,
  });
  const line = (head.matches as SearchMatch[])[0].line;
  let joined = '';
  for (let offset = 0; ;) {
    const part = await runFileSystemTool('fs_read', {
      path: fullPath,
      start_line: line,
      end_line: line,
      start_char: offset,
      max_chars: window,
    });
    expect(part).toMatchObject({ ok: true, line });
    joined += part.content as string;
    if (part.next_start_char === undefined) return joined;
    offset = Number(part.next_start_char);
  }
}

describe('captureToolResult — structure-aware tool-result truncation', () => {
  it('persists into an explicitly supplied project-local directory', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'long-output-project-'));
    const directory = path.join(root, '.synagent', 'logs');
    try {
      const r = await captureToolResult('x'.repeat(5000), {
        maxChars: 2000,
        label: 'subagent',
        directory,
      });
      expect(r.truncated).toBe(true);
      expect(r.fullPath).toContain(directory);
      await expect(fs.access(r.fullPath!)).resolves.toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  test('returns content unchanged when under budget', async () => {
    const small = JSON.stringify({ a: 1, b: 'x' });
    const r = await captureToolResult(small, { maxChars: 4096 });
    expect(r.truncated).toBe(false);
    expect(r.text).toBe(small);
  });

  test('a large JSON object is replaced by a VALID JSON envelope (no mid-marker corruption)', async () => {
    const big = JSON.stringify({
      items: Array.from({ length: 5000 }, (_, i) => ({ id: i, note: 'x'.repeat(20) })),
    });
    expect(big.length).toBeGreaterThan(2000);

    const r = await captureToolResult(big, { maxChars: 2000, label: 'fs_read' });

    expect(r.truncated).toBe(true);
    expect(r.text.length).toBeLessThan(big.length);
    // The whole point of the fix: the truncated payload must STILL parse as
    // JSON. The old head+tail+marker path threw here.
    const parsed = JSON.parse(r.text) as Record<string, unknown>;
    expect(parsed._truncated).toBe(true);
    expect(parsed._originalLength).toBe(big.length);
    expect(typeof parsed._preview).toBe('string');
    expect((parsed._preview as string).length).toBeGreaterThan(0);
    // Persistence succeeded (FileService.getSynagentDir is mocked to a temp
    // dir), so _fullOutputPath must be a real, readable path — not null.
    // (`typeof null === 'object'`, so the old ['string','object'] check
    // passed even when persistence had failed.)
    expect(typeof parsed._fullOutputPath).toBe('string');
    await expect(fs.access(parsed._fullOutputPath as string)).resolves.toBeUndefined();
  });

  test('a large JSON array also yields a valid envelope', async () => {
    const arr = JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ i })));
    const r = await captureToolResult(arr, { maxChars: 2000 });
    expect(r.truncated).toBe(true);
    expect(() => JSON.parse(r.text)).not.toThrow();
    expect((JSON.parse(r.text) as Record<string, unknown>)._truncated).toBe(true);
  });

  test('non-JSON (a plain build log) keeps the head+tail+marker treatment', async () => {
    const log = Array.from({ length: 5000 }, (_, i) => `line ${i}: building target ...`).join('\n');
    const r = await captureToolResult(log, { maxChars: 2000, label: 'build' });

    expect(r.truncated).toBe(true);
    expect(r.text).toContain('TRUNCATED'); // the mid-payload marker
    expect(r.text).toContain('line 0:'); // head preserved
    expect(r.text).toContain('line 4999:'); // tail preserved
    // It must NOT be wrapped as a JSON envelope — logs stay logs.
    let isJson = true;
    try {
      JSON.parse(r.text);
    } catch {
      isJson = false;
    }
    expect(isJson).toBe(false);
  });

  test('captureIfTooLong itself is unchanged (still head+tail+marker)', async () => {
    const log = Array.from({ length: 4000 }, (_, i) => `log line ${i}`).join('\n');
    const r = await captureIfTooLong(log, { maxChars: 1500 });
    expect(r.truncated).toBe(true);
    expect(r.text).toContain('TRUNCATED');
    expect(r.text.length).toBeLessThan(log.length);
  });

  test('the envelope never exceeds maxChars, even when JSON.stringify expands the preview', async () => {
    // A valid JSON string of backslashes: every char re-escapes under
    // JSON.stringify, so a raw-length preview budget would overshoot the cap.
    const content = JSON.stringify('\\'.repeat(50000)); // valid JSON, ~100k chars
    expect(content.length).toBeGreaterThan(2000);
    const maxChars = 2000;
    const r = await captureToolResult(content, { maxChars });
    expect(r.truncated).toBe(true);
    expect(() => JSON.parse(r.text)).not.toThrow();
    expect(r.text.length).toBeLessThanOrEqual(maxChars);
  });

  test('a top-level JSON scalar is enveloped, and a lossy round trip persists the RAW bytes', async () => {
    const bigNumber = '1'.repeat(50000); // a valid (huge) top-level JSON number
    // JSON.parse overflows it to Infinity, which JSON.stringify renders as
    // "null" — so pretty-printing it would persist 4 bytes in place of 50,000.
    expect(JSON.stringify(JSON.parse(bigNumber))).toBe('null');
    const r = await captureToolResult(bigNumber, { maxChars: 2000 });
    expect(r.truncated).toBe(true);
    // Enveloped → still valid JSON, not a corrupted head+tail of digits.
    expect(() => JSON.parse(r.text)).not.toThrow();
    expect((JSON.parse(r.text) as Record<string, unknown>)._truncated).toBe(true);
    // The identity guard keeps the spill equal to the tool result.
    const persisted = await fs.readFile(r.fullPath!, 'utf-8');
    expect(persisted).toBe(bigNumber);
  });

  test('a kb-get-shaped payload is persisted PRETTY-PRINTED with its body on ONE long line', async () => {
    // The shape the search-window procedure exists for: compact JSON (ONE
    // line, like kb_* output) whose single long string value stays on one
    // line even after indenting. (The old fixture — 400 tiny objects — was
    // the one shape that needs no procedure, since every line is short.)
    const body = Array.from({ length: 300 }, (_, i) => `line ${i}: ${'x'.repeat(20)}`).join('\n');
    const payload = { ok: true, entry: { id: 'abc', title: 't', content: body, evidence: 'e' } };
    const content = JSON.stringify(payload); // compact: ONE line
    expect(content.length).toBeGreaterThan(4000);
    expect(content.includes('\n')).toBe(false);

    const r = await captureToolResult(content, { maxChars: 4000, label: 'kb_get' });
    expect(r.truncated).toBe(true);
    expect(r.fullPath).toBeTruthy();

    const persisted = await fs.readFile(r.fullPath!, 'utf-8');
    const lines = persisted.split('\n');
    // Multi-line: the property that makes a line-range read possible at all.
    expect(lines.length).toBeGreaterThan(1);
    // ...but exactly ONE line is long (the string value); the rest are short
    // structural lines. A line-range read alone cannot window that one line.
    const longLines = lines.filter((line) => line.length >= 2000);
    expect(longLines).toHaveLength(1);
    expect(longLines[0]).toContain('"content"');
    // ...and it is still the SAME document, deep-equal to the original.
    expect(JSON.parse(persisted)).toEqual(payload);

    // The envelope the model sees is unchanged: length and preview still
    // derive from the RAW compact content, not the pretty-printed spill.
    const envelope = JSON.parse(r.text) as Record<string, unknown>;
    expect(envelope._originalLength).toBe(content.length);
    expect((envelope._preview as string).startsWith(content.slice(0, 32))).toBe(true);
  });

  test('pretty-printing round-trips embedded newlines/quotes without corrupting the document', async () => {
    const payload = {
      note: 'line one\nline two\t"quoted" \\ backslash',
      items: Array.from({ length: 400 }, (_, i) => ({ i })),
    };
    const content = JSON.stringify(payload);
    const r = await captureToolResult(content, { maxChars: 2000 });
    const persisted = await fs.readFile(r.fullPath!, 'utf-8');

    expect(JSON.parse(persisted)).toEqual(payload);
    // Every line stays short, so a line-range read over the whole file is
    // itself under the read tool's byte cap.
    const lines = persisted.split('\n');
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) expect(line.length).toBeLessThan(500);
  });

  test('a non-JSON payload is persisted byte-identical to the raw content', async () => {
    const log = Array.from({ length: 3000 }, (_, i) => `line ${i}: building ${'y'.repeat(20)}`).join('\n');
    expect(log.length).toBeGreaterThan(2000);

    const r = await captureToolResult(log, { maxChars: 2000, label: 'build' });
    expect(r.truncated).toBe(true);
    expect(r.fullPath).toBeTruthy();

    // The non-JSON path must keep writing the raw bytes — the spill is the
    // build log itself, not a reformatted copy of it.
    const persisted = await fs.readFile(r.fullPath!, 'utf-8');
    expect(persisted).toBe(log);
  });

  test('_readHint names the head read, the derived windows, and the empty-result fallback', async () => {
    const content = JSON.stringify({ items: Array.from({ length: 2000 }, (_, i) => ({ i })) });
    // A 4,000-char budget still fits the hint (~1,400 chars); the tiny-budget
    // branch drops it below that (see the over-budget test). The window is
    // still DERIVED from the budget.
    const maxChars = 4000;
    const r = await captureToolResult(content, { maxChars });
    const envelope = JSON.parse(r.text) as Record<string, unknown>;
    const hint = envelope._readHint as string;
    const window = Math.floor(maxChars / 2);
    expect(window).toBe(2000);

    expect(typeof hint).toBe('string');
    // Points at the file holding the complete result.
    expect(hint).toContain('_fullOutputPath');
    // Line-range read, for the structural lines / total_lines.
    expect(hint).toContain('start_line=1');
    expect(hint).toContain('end_line=1');
    // Finding the long line: the head probe at the derived window.
    expect(hint).toContain(`fs_search(path=_fullOutputPath, pattern="^.{${window}}"`);
    // The empty-result fallback, and the single-line case (a line-range read
    // of the long line is spilled again).
    expect(hint).toContain('THAT head probe returns match_count 0');
    expect(hint).toContain('no byte cap');
    expect(hint).toContain('total_lines is 1');
    // Reading it: character windows on THAT line (so a walk cannot drift onto
    // a later, longer one), stepped by the window until the last.
    expect(hint).toContain(`start_line=N, end_line=N, start_char=OFFSET, max_chars=${window}`);
    expect(hint).toContain('starting at OFFSET=0');
    expect(hint).toContain('setting OFFSET to the returned next_start_char until it is absent');
    // The lookbehind tiling it replaced is named as what not to do, not offered.
    expect(hint).not.toContain('(?<=^.{OFFSET})');
    expect(hint).toMatch(/Do not tile a line with fs_search lookbehind patterns: they are quadratic/);
    // The shell route slices by UTF-16 code unit — the unit start_char, the
    // regex `.` and fs_search's column use. `tail -c`/`head -c` count BYTES,
    // so on non-ASCII text they start in the wrong place. The recipe writes
    // with process.stdout.write, not `-p`, so no newline follows the slice.
    expect(hint).toContain("sed -n 'Np'");
    expect(hint).toContain(
      "node -e 'process.stdout.write(require(\"fs\").readFileSync(0,\"utf8\").slice(OFFSET,OFFSET+",
    );
    expect(hint).toContain('slice = UTF-16 units');
    expect(hint).not.toContain('tail -c');
    expect(hint).not.toContain('head -c');
    expect(hint).toContain('shell_exec is not confined to the working directory');
  });

  test('the recovery hint does not starve the preview at the production budget', async () => {
    const content = JSON.stringify({
      items: Array.from({ length: 4000 }, (_, i) => ({ i, note: 'z'.repeat(20) })),
    });
    const maxChars = 45000; // production: 15,000 tokens * 3 chars
    expect(content.length).toBeGreaterThan(maxChars);

    const r = await captureToolResult(content, { maxChars });
    expect(r.text.length).toBeLessThanOrEqual(maxChars);
    const envelope = JSON.parse(r.text) as Record<string, unknown>;
    const hint = envelope._readHint as string;
    const preview = envelope._preview as string;

    // The hint is a few hundred chars — a negligible slice of the budget.
    expect(hint.length).toBeLessThan(maxChars * 0.05);
    // The preview is a head slice of RAW COMPACT JSON, so every quote in it
    // is re-escaped inside the envelope (~1 extra char each); that escaping,
    // not the hint, is what keeps the preview under the cap. It must still
    // carry the great majority of the budget.
    expect(preview.length).toBeGreaterThan(maxChars * 0.8);
  });

  // The tests below drive the REAL fs_read / fs_search handlers over a
  // persisted spill and recover the payload using only the steps _readHint
  // documents. The hint test pins wording, these pin the procedure. Most use a
  // 4,000-char budget (window 2,000); the production budget has its own test.

  test('the documented steps recover a kb-get-shaped body from the REAL fs tools (one long line)', async () => {
    const body = Array.from({ length: 300 }, (_, i) => `line ${i}: ${'q'.repeat(20)}`).join('\n');
    const original = { ok: true, entry: { id: 'abc', title: 't', content: body, evidence: 'e' } };
    const content = JSON.stringify(original);
    const maxChars = 4000;
    expect(content.length).toBeGreaterThan(maxChars);

    await runWithWorkingDirectory(testDataDir, async () => {
      const r = await captureToolResult(content, { maxChars, label: 'kb_get' });
      expect(r.truncated).toBe(true);
      const hint = (JSON.parse(r.text) as Record<string, unknown>)._readHint as string;
      const window = windowFromHint(hint);
      const fullPath = r.fullPath!;

      const persisted = await fs.readFile(fullPath, 'utf-8');
      const lines = persisted.split('\n');
      const longIndex = lines.findIndex((line) => line.length >= window);
      expect(longIndex).toBeGreaterThanOrEqual(0);
      const longLine = lines[longIndex];

      // Step 1 (hint): a single-line read learns total_lines.
      const first = await runFileSystemTool('fs_read', {
        path: fullPath,
        start_line: 1,
        end_line: 1,
      });
      expect(first.total_lines).toBe(lines.length);

      // Step 2 (hint): find the long line with the head pattern.
      const found = await runFileSystemTool('fs_search', {
        path: fullPath,
        pattern: `^.{${window}}`,
        context_lines: 0,
        max_matches: 1,
      });
      expect(found.match_count).toBe(1);
      const foundMatches = found.matches as Array<{ line: number; column: number; match: string }>;
      expect(foundMatches[0].line).toBe(longIndex + 1);

      // Step 3 (hint): character windows on that line, stepped by the window.
      const line = await recoverFirstLongLine(fullPath, window);
      expect(line).toBe(longLine);

      // ...and decode the body out of the reconstructed line.
      const trimmed = line.trim().replace(/,$/, '');
      const valueLiteral = trimmed.slice(trimmed.indexOf(': ') + 2);
      expect(JSON.parse(valueLiteral)).toBe(body);
      expect(JSON.parse(valueLiteral)).toBe(original.entry.content);
    });
  });

  test('match_count 0 (no line as wide as the window) falls back to line-range reads', async () => {
    // The many-short-lines shape: a kb_query-style result whose every
    // pretty-printed line is shorter than the window. The head probe returns
    // 0, so the hint's fallback (plain line ranges, no byte cap) is the route
    // — the case issue 1 of the review found the old hint silent about.
    const original = {
      ok: true,
      entries: Array.from({ length: 50 }, (_, i) => ({
        id: `entry-${i}`,
        title: 't'.repeat(200),
        evidence: 'e'.repeat(100),
      })),
    };
    const content = JSON.stringify(original);
    const maxChars = 4000;
    expect(content.length).toBeGreaterThan(maxChars);

    await runWithWorkingDirectory(testDataDir, async () => {
      const r = await captureToolResult(content, { maxChars, label: 'kb_query' });
      expect(r.truncated).toBe(true);
      const hint = (JSON.parse(r.text) as Record<string, unknown>)._readHint as string;
      const window = windowFromHint(hint);
      const fullPath = r.fullPath!;

      const persisted = await fs.readFile(fullPath, 'utf-8');
      const lines = persisted.split('\n');
      expect(lines.every((line) => line.length < window)).toBe(true);

      const probe = await runFileSystemTool('fs_search', {
        path: fullPath,
        pattern: `^.{${window}}`,
        context_lines: 0,
        max_matches: 1,
      });
      expect(probe.match_count).toBe(0);

      // The fallback the hint names: read line ranges (no byte cap).
      const first = await runFileSystemTool('fs_read', {
        path: fullPath,
        start_line: 1,
        end_line: 1,
      });
      const total = first.total_lines as number;
      expect(total).toBe(lines.length);
      const whole = await runFileSystemTool('fs_read', {
        path: fullPath,
        start_line: 1,
        end_line: total,
      });
      expect(whole.content).toBe(persisted);
      expect(JSON.parse(whole.content as string)).toEqual(original);
    });
  });

  test.skipIf(process.platform === 'win32')(
    "the hint's shell route slices the same UTF-16 units as fs_read's character window",
    async () => {
      // The recipe used to be `tail -c +$((OFFSET+1)) | head -c W`: both count
      // BYTES, while `column` and the regex `.` count UTF-16 code units. On a
      // line with non-ASCII text the byte route starts in the wrong place and
      // returns a shifted window — silently wrong, like the splice the
      // splice the old one-line guard fixed. This runs the recipe the hint
      // NOW gives, over a line full of multibyte characters, and requires it
      // to equal fs_read's window at the same offset; the byte recipe it
      // replaced must not.
      const multibyte = 'αβ≤—'.repeat(600); // 2,400 chars / 6,000 bytes
      const original = { ok: true, entry: { content: multibyte + 'M'.repeat(4000) } };
      const content = JSON.stringify(original);
      const maxChars = 4000; // window 2,000, as in the tests above

      await runWithWorkingDirectory(testDataDir, async () => {
        const r = await captureToolResult(content, { maxChars, label: 'kb_get' });
        expect(r.truncated).toBe(true);
        const hint = (JSON.parse(r.text) as Record<string, unknown>)._readHint as string;
        const window = windowFromHint(hint);
        const fullPath = r.fullPath!;

        const lines = (await fs.readFile(fullPath, 'utf-8')).split('\n');
        const longLine = lines.find((line) => line.length >= window)!;
        // The line really is multibyte: bytes > chars, so a byte offset and a
        // character offset cannot agree.
        expect(Buffer.byteLength(longLine, 'utf8')).toBeGreaterThan(longLine.length);

        // The head probe names the line; fs_read's window at offset = window is
        // what the shell recipe has to reproduce.
        const head = await runFileSystemTool('fs_search', {
          path: fullPath,
          pattern: `^.{${window}}`,
          context_lines: 0,
          max_matches: 1,
        });
        const lineNumber = (head.matches as Array<{ line: number }>)[0].line;
        const offset = window;
        const viaRead = await runFileSystemTool('fs_read', {
          path: fullPath,
          start_line: lineNumber,
          end_line: lineNumber,
          start_char: offset,
          max_chars: window,
        });
        const match = { match: viaRead.content as string };
        expect(match.match).toBe(longLine.slice(offset, offset + window));

        // The recipe, taken out of the hint and specialised for this call.
        const recipe = /sed -n 'Np' _fullOutputPath \| node -e '[^']*'/.exec(hint);
        expect(recipe).not.toBeNull();
        const command = recipe![0]
          .replace("'Np'", `'${lineNumber}p'`)
          .replace('_fullOutputPath', fullPath)
          .replace(/OFFSET/g, String(offset));
        const viaShell = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
        expect(viaShell).toBe(match.match);

        // The byte-based recipe it replaced does not: it starts `offset` BYTES
        // in, which on this line is far past `offset` characters.
        const viaBytes = execFileSync(
          '/bin/sh',
          ['-c', `sed -n '${lineNumber}p' ${fullPath} | tail -c +${offset + 1} | head -c ${window}`],
          { encoding: 'utf8' },
        );
        expect(viaBytes).not.toBe(match.match);
      });
    },
  );

  test('an unwritable project-local spill directory falls back to the default log dir, and the hint names a readable path', async () => {
    // N1: BaseLLMExecutor always passes <wd>/.synagent/logs. Where that is not
    // writable — a read-only install tree, a packaged app, a container's
    // read-only rootfs, or <wd>/.synagent existing as a FILE — the payload used
    // to be lost: persistFullOutput returned null, the envelope carried no
    // _fullOutputPath and no hint, and the executor returned it without ever
    // reaching the legacy trimmer. The fix is the fallback to
    // FileService.getSynagentDir()/logs.
    const fallbackDir = path.join(testDataDir, 'home', '.synagent', 'logs');
    vi.mocked(FileService.getSynagentDir).mockReturnValue(
      path.join(testDataDir, 'home', '.synagent'),
    );
    // Make the project-local path unwritable: <wd>/.synagent is a file (ENOTDIR).
    await fs.writeFile(path.join(testDataDir, '.synagent'), 'not a directory');

    const content = JSON.stringify({ items: Array.from({ length: 2000 }, (_, i) => ({ i })) });
    const maxChars = 4000;
    expect(content.length).toBeGreaterThan(maxChars);

    await runWithWorkingDirectory(testDataDir, async () => {
      const r = await captureToolResult(content, {
        maxChars,
        label: 'kb_get',
        directory: path.join(testDataDir, '.synagent', 'logs'),
      });

      // The payload is still persisted — just not where it was asked for.
      expect(r.truncated).toBe(true);
      expect(typeof r.fullPath).toBe('string');
      expect(r.fullPath!.startsWith(fallbackDir)).toBe(true);
      expect(JSON.parse(await fs.readFile(r.fullPath!, 'utf-8'))).toEqual(JSON.parse(content));

      const envelope = JSON.parse(r.text) as Record<string, unknown>;
      expect(envelope._fullOutputPath).toBe(r.fullPath);
      const hint = envelope._readHint as string;
      // The hint names the path actually used (it points at _fullOutputPath)
      // and says the requested directory was not writable.
      expect(typeof hint).toBe('string');
      expect(hint).toContain('not writable');
      expect(hint).toContain('_fullOutputPath');

      // ...and the REAL read tool opens the path the hint names.
      const read = await runFileSystemTool('fs_read', {
        path: envelope._fullOutputPath as string,
        start_line: 1,
        end_line: 1,
      });
      expect(read.ok).toBe(true);
    });
  });

  test('two long lines: windows on the named line keep the second line out of the first', async () => {
    // N2: `content` is ~1.5 windows and `evidence` is > 2 windows. The head
    // probe returns the CONTENT line, but an interior probe at OFFSET=window
    // needs len >= 2*window, so it lands on the EVIDENCE line and reports its
    // text with line=evidence. A walk that trusts offsets and not the reported
    // `line` splices evidence into content — a wrong value that still parses.
    const window = 2000;
    const maxChars = 4000;
    const body = 'a'.repeat(2900); // the content line is ~1.5 windows
    const evidence = 'b'.repeat(4200); // the evidence line is > 2 windows
    const original = { ok: true, entry: { id: 'abc', title: 't', content: body, evidence } };
    const content = JSON.stringify(original);
    expect(content.length).toBeGreaterThan(maxChars);

    await runWithWorkingDirectory(testDataDir, async () => {
      const r = await captureToolResult(content, { maxChars, label: 'kb_get' });
      expect(r.truncated).toBe(true);
      const hint = (JSON.parse(r.text) as Record<string, unknown>)._readHint as string;
      expect(windowFromHint(hint)).toBe(window);

      const fullPath = r.fullPath!;
      const lines = (await fs.readFile(fullPath, 'utf-8')).split('\n');
      const longLines = lines.filter((line) => line.length >= window);
      expect(longLines.length).toBeGreaterThanOrEqual(2);

      // The hazard is real: the head probe returns line A; the first interior
      // probe returns a DIFFERENT line, because A is shorter than 2*window.
      const head = await runFileSystemTool('fs_search', {
        path: fullPath,
        pattern: `^.{${window}}`,
        context_lines: 0,
        max_matches: 1,
      });
      const headMatch = (head.matches as SearchMatch[])[0];
      const probe = await runFileSystemTool('fs_search', {
        path: fullPath,
        pattern: `(?<=^.{${window}}).{${window}}`,
        context_lines: 0,
        max_matches: 1,
      });
      const probeMatch = (probe.matches as SearchMatch[])[0];
      expect(probeMatch.line).not.toBe(headMatch.line);

      const longLine = lines[headMatch.line - 1];

      // The documented procedure names line A in every window, so it
      // reconstructs A where an offset-only walk over fs_search spliced in B.
      const documented = await recoverFirstLongLine(fullPath, window);
      expect(documented).toBe(longLine);
      const trimmed = documented.trim().replace(/,$/, '');
      expect(JSON.parse(trimmed.slice(trimmed.indexOf(': ') + 2))).toBe(body);
    });
  });

  test('the documented steps recover a long body at the PRODUCTION budget (maxChars 45000, window 20000)', async () => {
    // N5b: the other real-tool test runs at maxChars 4000 (window 2000) with a
    // long line shorter than the production window, so the production window,
    // the fullReadRefused branch and the real cost path were never exercised.
    //
    // The lookbehind walk this replaced took seconds here (each interior
    // probe re-scans `offset` characters at every position); character
    // windows decode the file once per window.
    const maxChars = 45000;
    const window = 20000;
    const body = 'x'.repeat(46000); // longer than two production windows
    const original = { ok: true, entry: { id: 'abc', title: 't', content: body, evidence: 'e' } };
    const content = JSON.stringify(original);
    expect(content.length).toBeGreaterThan(maxChars);

    await runWithWorkingDirectory(testDataDir, async () => {
      const r = await captureToolResult(content, { maxChars, label: 'kb_get' });
      expect(r.truncated).toBe(true);
      const envelope = JSON.parse(r.text) as Record<string, unknown>;
      const hint = envelope._readHint as string;
      expect(windowFromHint(hint)).toBe(window);
      // 45,000 > the read tool's 30,720-byte cap, so the refusal branch is live.
      expect(hint).toContain('30,720-byte cap');

      const fullPath = r.fullPath!;
      const lines = (await fs.readFile(fullPath, 'utf-8')).split('\n');
      const longLine = lines.find((line) => line.length >= window)!;
      expect(longLine).toBeDefined();

      const documented = await recoverFirstLongLine(fullPath, window);
      expect(documented).toBe(longLine);
      const trimmed = documented.trim().replace(/,$/, '');
      expect(JSON.parse(trimmed.slice(trimmed.indexOf(': ') + 2))).toBe(body);
    });
  });
});
