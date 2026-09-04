import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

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
    // _fullOutputPath is a string when persistence succeeded, null otherwise.
    expect(['string', 'object']).toContain(typeof parsed._fullOutputPath);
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

  test('a top-level JSON scalar is enveloped (not head+tail spliced)', async () => {
    const bigNumber = '1'.repeat(50000); // a valid (huge) top-level JSON number
    const r = await captureToolResult(bigNumber, { maxChars: 2000 });
    expect(r.truncated).toBe(true);
    // Enveloped → still valid JSON, not a corrupted head+tail of digits.
    expect(() => JSON.parse(r.text)).not.toThrow();
    expect((JSON.parse(r.text) as Record<string, unknown>)._truncated).toBe(true);
  });
});
