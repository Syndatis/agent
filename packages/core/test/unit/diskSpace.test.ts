/**
 * What the disk cleanup may remove, and what it must not. Its agent deletes
 * only through `reclaimPath`, so these rules are the whole of its safety.
 */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  DEFAULT_DISK_CONFIG,
  classifyReclaim,
  diskCleanupLogFile,
  loadDiskConfig,
  measureDisks,
  reclaimPath,
  resolveDiskConfig,
  saveDiskConfig,
  surveyReclaimable,
  type ReclaimContext,
} from '../../src/services/disk-space.js';

let base: string;
let work: string;
let home: string;
let harness: string;

const HOUR_AGO = (Date.now() - 2 * 60 * 60_000) / 1000;

async function file(p: string, bytes = 4096): Promise<string> {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, Buffer.alloc(bytes, 1));
  return p;
}

/** Back-date a tree, folders included: a folder's own time counts as a change. */
async function age(p: string): Promise<void> {
  const st = await fs.lstat(p);
  if (st.isDirectory()) for (const name of await fs.readdir(p)) await age(path.join(p, name));
  await fs.utimes(p, HOUR_AGO, HOUR_AGO);
}

function context(over: Partial<ReclaimContext['config']> = {}): ReclaimContext {
  return {
    roots: [work, home, harness],
    synagentDir: home,
    artifactsDir: path.join(home, 'artifacts'),
    harnessRoot: harness,
    config: { ...DEFAULT_DISK_CONFIG, ...over },
  };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
}

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'disk-space-')));
  work = path.join(base, 'work');
  home = path.join(base, 'home');
  harness = path.join(base, 'harness');

  await file(path.join(work, '.synagent/scratch/old-run/data.bin'), 64 * 1024);
  await file(path.join(work, '.synagent/scratch/live-run/data.bin'));
  await file(path.join(work, '.synagent/artifacts/loom/panels-v1/panels.bf16'), 128 * 1024);
  await file(path.join(work, '.synagent/deliverables/report.html'));
  await file(path.join(work, '.synagent/notes.md'));
  await file(path.join(work, 'src/main.c'));
  await file(path.join(work, 'build/libmain.a'), 32 * 1024);
  await file(path.join(work, 'dist/bundle.js'));
  await file(path.join(work, 'target/tracked.txt'));
  await fs.writeFile(path.join(work, '.gitignore'), 'build/\ntarget/\n.synagent/\n');
  git(work, 'init', '-q');
  git(work, 'add', '-f', '.gitignore', 'src/main.c', 'target/tracked.txt');

  await file(path.join(home, 'chat_history.db'));
  await file(path.join(home, 'logs/sess_1/transcript.jsonl'));
  await file(path.join(home, 'artifacts/global/dashboard/files/index.html'));

  await file(path.join(harness, 'packages/core/dist/index.js'));
  await fs.writeFile(path.join(harness, '.gitignore'), 'dist/\n');
  git(harness, 'init', '-q');

  await age(base);
  // Written just now: a session may still be using it.
  await file(path.join(work, '.synagent/scratch/live-run/data.bin'));
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

describe('what may be reclaimed', () => {
  test.each([
    ['.synagent/scratch/old-run', 'scratch-logs'],
    ['.synagent/artifacts/loom/panels-v1', 'work-artifacts'],
    ['build', 'build-trees'],
  ])('%s is %s', async (rel, kind) => {
    expect(await classifyReclaim(path.join(work, rel), context())).toMatchObject({ ok: true, kind, prune: false });
  });

  test.each([
    ['.synagent/deliverables/report.html', /not recoverable/],
    ['.synagent/notes.md', /not recoverable/],
    ['src', /not a build tree/],
    ['dist', /git does not ignore it/],
    // Holding tracked files, it reads as not ignored; either way it stays.
    ['target', /git does not ignore it|git tracks files in it/],
  ])('%s is refused', async (rel, reason) => {
    expect(await classifyReclaim(path.join(work, rel), context())).toMatchObject({ ok: false, reason: expect.stringMatching(reason) });
  });

  test("the harness's own state, its shared artifacts and its own build output are refused; its logs are not", async () => {
    expect((await classifyReclaim(path.join(home, 'chat_history.db'), context())).ok).toBe(false);
    expect(await classifyReclaim(path.join(home, 'artifacts/global/dashboard'), context())).toMatchObject({ ok: false, reason: expect.stringMatching(/shared artifacts store/) });
    expect(await classifyReclaim(path.join(harness, 'packages/core/dist'), context())).toMatchObject({ ok: false, reason: expect.stringMatching(/harness's own checkout/) });
    expect(await classifyReclaim(path.join(home, 'logs/sess_1'), context())).toMatchObject({ ok: true, kind: 'scratch-logs' });
  });

  test('a path outside the watched paths, a watched path itself, a symlink and a switched-off kind are refused', async () => {
    const outside = await file(path.join(base, 'elsewhere/.synagent/scratch/x'));
    expect(await classifyReclaim(outside, context())).toMatchObject({ ok: false, reason: expect.stringMatching(/outside every watched/) });
    expect(await classifyReclaim(work, context())).toMatchObject({ ok: false, reason: expect.stringMatching(/watched storage path itself/) });
    await fs.symlink(path.join(work, 'build'), path.join(work, '.synagent/scratch/link'));
    expect(await classifyReclaim(path.join(work, '.synagent/scratch/link'), context())).toMatchObject({ ok: false, reason: expect.stringMatching(/symbolic link/) });
    expect(await classifyReclaim(path.join(work, 'build'), context({ kinds: ['scratch-logs'] }))).toMatchObject({ ok: false, reason: expect.stringMatching(/switched off/) });
  });
});

describe('reclaimPath', () => {
  test('removes an old recoverable folder, logs it, and leaves a recent one', async () => {
    const result = await reclaimPath(path.join(work, '.synagent/artifacts/loom/panels-v1'), 'old panels, regenerated by the runner', context());
    expect(result).toMatchObject({ ok: true, kind: 'work-artifacts', removed: 1 });
    expect((result as { freedBytes: number }).freedBytes).toBeGreaterThanOrEqual(128 * 1024);
    await expect(fs.stat(path.join(work, '.synagent/artifacts/loom/panels-v1'))).rejects.toThrow();
    const log = (await fs.readFile(diskCleanupLogFile(), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(log.at(-1)).toMatchObject({ kind: 'work-artifacts', reason: 'old panels, regenerated by the runner' });

    const live = await reclaimPath(path.join(work, '.synagent/scratch/live-run'), 'scratch', context());
    expect(live).toMatchObject({ ok: false, error: expect.stringMatching(/a session may be using it/) });
    await expect(fs.stat(path.join(work, '.synagent/scratch/live-run'))).resolves.toBeTruthy();
  });

  test('a scratch folder itself is pruned: its old entries go, the recent ones stay', async () => {
    const result = await reclaimPath(path.join(work, '.synagent/scratch'), 'throwaway', context());
    expect(result).toMatchObject({ ok: true, kind: 'scratch-logs', removed: 1, kept: 1 });
    expect(await fs.readdir(path.join(work, '.synagent/scratch'))).toEqual(['live-run']);
  });

  test('never removes what it refuses', async () => {
    expect(await reclaimPath(path.join(work, 'src'), 'looks big', context())).toMatchObject({ ok: false });
    await expect(fs.stat(path.join(work, 'src/main.c'))).resolves.toBeTruthy();
  });
});

describe('surveyReclaimable', () => {
  test('lists only what reclaimPath accepts, largest first, marking what is too recent', async () => {
    const found = await surveyReclaimable(context());
    const byPath = new Map(found.map((c) => [path.relative(base, c.path), c]));
    expect([...byPath.keys()]).toEqual(expect.arrayContaining([
      'work/.synagent/scratch/old-run', 'work/.synagent/scratch/live-run', 'work/.synagent/artifacts/loom',
      'work/.synagent/artifacts/loom/panels-v1', 'work/build', 'home/logs/sess_1',
    ]));
    for (const refused of ['work/dist', 'work/target', 'work/src', 'harness/packages/core/dist', 'home/artifacts/global']) {
      expect(byPath.has(refused)).toBe(false);
    }
    expect(byPath.get('work/.synagent/scratch/live-run')!.eligible).toBe(false);
    expect(byPath.get('work/build')!.eligible).toBe(true);
    expect(found.map((c) => c.bytes)).toEqual([...found.map((c) => c.bytes)].sort((a, b) => b - a));
  });
});

describe('settings and disks', () => {
  test('a hand-edited file falls back per setting; an API write refuses a bad value', async () => {
    expect(resolveDiskConfig({ thresholdPercent: 'lots', kinds: ['build-trees', 'everything'], checkMinutes: 10 }))
      .toMatchObject({ thresholdPercent: 5, kinds: DEFAULT_DISK_CONFIG.kinds, checkMinutes: 10 });
    const file = path.join(base, 'disk.json');
    await expect(saveDiskConfig({ thresholdPercent: 90 }, file)).rejects.toThrow(/thresholdPercent/);
    await expect(saveDiskConfig({ paths: ['relative/path'] }, file)).rejects.toThrow(/absolute paths/);
    expect(await saveDiskConfig({ thresholdPercent: 8, paths: ['~/data'] }, file)).toMatchObject({ thresholdPercent: 8, paths: [path.join(os.homedir(), 'data')] });
    expect(await saveDiskConfig({ kinds: ['scratch-logs'] }, file)).toMatchObject({ thresholdPercent: 8, kinds: ['scratch-logs'] });
    expect(await loadDiskConfig(file)).toMatchObject({ thresholdPercent: 8, kinds: ['scratch-logs'] });
  });

  test('paths on one disk are measured as one', async () => {
    const disks = await measureDisks([work, home, path.join(base, 'missing')]);
    expect(disks).toHaveLength(1);
    expect(disks[0].paths).toEqual([work, home]);
    expect(disks[0].freePercent).toBeGreaterThan(0);
    expect(disks[0].freeBytes).toBeLessThanOrEqual(disks[0].totalBytes);
  });
});
