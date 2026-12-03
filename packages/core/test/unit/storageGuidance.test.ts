/**
 * The storage block sessions read and the cleanup's own rules must say the
 * same thing: a folder the block calls KEEP is refused by `classifyReclaim`,
 * one it calls DISPOSABLE is accepted.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { classifyReclaim, DEFAULT_DISK_CONFIG, KEEP_MARKER, type ReclaimContext } from '../../src/services/disk-space.js';
import { appendStorageGuidance, STORAGE_GUIDANCE, STORAGE_GUIDANCE_TAG } from '../../src/services/storage-guidance.js';

let base: string;
let work: string;

const touch = async (rel: string): Promise<string> => {
  const target = path.join(work, rel);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, 'x');
  return target;
};

const context = (): ReclaimContext => ({
  roots: [work], synagentDir: path.join(base, 'home'), artifactsDir: path.join(base, 'home', 'artifacts'), config: { ...DEFAULT_DISK_CONFIG },
});

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'storage-guidance-')));
  work = path.join(base, 'work');
});
afterEach(async () => { await fs.rm(base, { recursive: true, force: true }); });

describe('the block sessions are given', () => {
  test('is added once, and names the keep file the cleanup honours', () => {
    const once = appendStorageGuidance('BASE');
    expect(once).toBe(`BASE\n\n${STORAGE_GUIDANCE}`);
    expect(appendStorageGuidance(once)).toBe(once);
    expect(appendStorageGuidance('')).toBe(STORAGE_GUIDANCE);
    expect(STORAGE_GUIDANCE.startsWith(STORAGE_GUIDANCE_TAG)).toBe(true);
    expect(STORAGE_GUIDANCE).toContain(KEEP_MARKER);
    expect(STORAGE_GUIDANCE).toContain('~/.synagent/disk-cleanup.log');
  });

  test('puts the places it calls KEEP out of the cleanup\'s reach', async () => {
    const keep = ['.synagent/artifacts/task/result.json', '.synagent/deliverables/report.html', '.synagent/reports/run.md', '.synagent/notes.md', '.synagent/history/s.md'];
    for (const rel of keep) {
      const target = await touch(rel);
      expect(await classifyReclaim(target, context()), rel).toMatchObject({ ok: false });
      expect(STORAGE_GUIDANCE).toContain(rel.split('/').slice(0, 2).join('/'));
    }
  });

  test('puts the places it calls DISPOSABLE in its reach', async () => {
    for (const rel of ['.synagent/scratch/task/run.log', '.synagent/logs/a.log']) {
      expect(await classifyReclaim(await touch(rel), context()), rel).toMatchObject({ ok: true, kind: 'scratch-logs' });
      expect(STORAGE_GUIDANCE).toContain(rel.split('/').slice(0, 2).join('/'));
    }
  });
});
