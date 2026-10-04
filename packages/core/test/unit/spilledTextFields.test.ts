/**
 * A spilled tool result's long text values are saved again as plain text with
 * their real line breaks, so they page with ordinary line-range reads.
 *
 * Seen in session sess_1000000000000_00000000: a Codex report of 150 KB came
 * back from run_coding_agent, was spilled as pretty-printed JSON — where the
 * report is ONE line — and every line-range read of that line was spilled
 * again the same way. The chat could only ever see its first 45,000 chars.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import { createFileSystemPlugin } from '../../src/plugins/builtin/file-system/index.js';
import { FileService } from '../../src/services/FileService';
import { captureToolResult } from '../../src/services/LongOutputStore';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'spilled-text-'));
  vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(dir);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

async function fsRead(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = createFileSystemPlugin().tools.find((t) => t.name === 'fs_read')!;
  const out = await tool.executor(args);
  return JSON.parse(typeof out === 'string' ? out : out.content);
}

// A delegate's report: thousands of short lines, 150 KB in all.
const report = Array.from({ length: 3000 }, (_, i) => `- hit ${i}: src/models/glm5-next.cpp:${600 + i} ${'x'.repeat(24)}`).join('\n');

test('a delegate report spilled at the production budget pages with line ranges, not one giant line', async () => {
  const content = JSON.stringify({ ok: true, provider: 'codex', sessionId: 'sess_x', report });
  await runWithWorkingDirectory(dir, async () => {
    const r = await captureToolResult(content, { maxChars: 45_000, label: 'run_coding_agent' });
    const envelope = JSON.parse(r.text) as { _textFields: Array<{ field: string; path: string; lines: number; chars: number }>; _readHint: string };
    expect(r.text.length).toBeLessThanOrEqual(45_000);
    expect(envelope._textFields).toEqual([{ field: 'report', path: expect.any(String), lines: 3000, chars: report.length }]);
    expect(envelope._readHint.startsWith('Its long text values are ALSO saved as plain text')).toBe(true);

    const saved = envelope._textFields[0].path;
    expect(await fs.readFile(saved, 'utf8')).toBe(report);
    // The read the session kept making, now on the text file: a window, inline.
    const window = await fsRead({ path: saved, start_line: 1500, end_line: 1799 });
    expect(window.ok).toBe(true);
    expect(String(window.content).split('\n')[0]).toBe(report.split('\n')[1499]);
    expect(JSON.stringify(window).length).toBeLessThan(45_000);
  });
});

test('nested values are named by where they sit; one-line strings stay in the JSON spill', async () => {
  const flat = 'y'.repeat(20_000);
  const content = JSON.stringify({ ok: true, results: [{ ok: false }, { ok: true, report }], blob: flat });
  const r = await captureToolResult(content, { maxChars: 8_000, label: 'run_subagents' });
  const envelope = JSON.parse(r.text) as { _textFields: Array<{ field: string }> };
  expect(envelope._textFields.map((f) => f.field)).toEqual(['results[1].report']);
});

test('a spill with no long multi-line text adds nothing', async () => {
  const content = JSON.stringify({ rows: Array.from({ length: 2000 }, (_, i) => ({ i, name: `row ${i}` })) });
  const r = await captureToolResult(content, { maxChars: 4_000, label: 'list' });
  const envelope = JSON.parse(r.text) as Record<string, unknown>;
  expect(envelope._textFields).toBeUndefined();
  expect(String(envelope._readHint)).not.toContain('ALSO saved as plain text');
});
