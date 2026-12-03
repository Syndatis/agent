/**
 * What the disk cleanup may remove, and what it must not. Its agent deletes
 * only through `reclaimPath`, so these rules are the whole of its safety.
 * Sessions are told to keep their evidence in `.synagent/artifacts`: nothing
 * here may remove it, whatever reason the agent gives.
 */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  BUILD_TREE_MIN_AGE_MINUTES,
  DEFAULT_DISK_CONFIG,
  KEEP_MARKER,
  classifyReclaim,
  diskCleanupLogFile,
  diskCleanupFailuresFile,
  loadDiskConfig,
  measureDisks,
  minAgeFor,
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

const DAY = 24 * 60 * 60_000;
/** Older than the longest age anything waits for: a build tree's week. */
const LONG_AGO = (Date.now() - 8 * DAY) / 1000;

async function file(p: string, bytes = 4096): Promise<string> {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, Buffer.alloc(bytes, 1));
  return p;
}

async function entryBytes(p: string): Promise<number> {
  const st = await fs.lstat(p);
  return st.blocks ? st.blocks * 512 : st.size;
}

/** Back-date a tree, folders included: a folder's own time counts as a change. */
async function age(p: string): Promise<void> {
  const st = await fs.lstat(p);
  if (st.isDirectory()) for (const name of await fs.readdir(p)) await age(path.join(p, name));
  await fs.utimes(p, LONG_AGO, LONG_AGO);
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
  vi.stubEnv('SYNDATIS_DISK_CONFIG_FILE', path.join(base, 'disk.json'));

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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

describe('what may be reclaimed', () => {
  test('an enclosing scratch tree does not make a watched workspace source disposable', async () => {
    const nested = path.join(base, '.synagent', 'scratch', 'nested-workspace');
    const source = await file(path.join(nested, 'src', 'main.ts'));
    const scratch = await file(path.join(nested, '.synagent', 'scratch', 'run', 'data.bin'));
    const ctx = { ...context(), roots: [base, nested] };
    expect(await classifyReclaim(source, ctx)).toMatchObject({ ok: false, reason: expect.stringMatching(/not a build tree/) });
    expect(await classifyReclaim(scratch, ctx)).toMatchObject({ ok: true, kind: 'scratch-logs' });
  });

  test.each([
    ['.synagent/scratch/old-run', 'scratch-logs'],
    ['build', 'build-trees'],
  ])('%s is %s', async (rel, kind) => {
    expect(await classifyReclaim(path.join(work, rel), context())).toMatchObject({ ok: true, kind, prune: false });
  });

  test.each([
    ['.synagent/artifacts', /never cleaned up/],
    ['.synagent/artifacts/loom', /never cleaned up/],
    ['.synagent/artifacts/loom/panels-v1', /never cleaned up/],
    ['.synagent/artifacts/loom/panels-v1/panels.bf16', /never cleaned up/],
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

  test('a scratch or logs folder inside an artifact folder is still inside it', async () => {
    const hidden = await file(path.join(work, '.synagent/artifacts/loom/.synagent/scratch/run/data.bin'));
    await age(path.join(work, '.synagent/artifacts'));
    for (const target of [hidden, path.dirname(hidden), path.join(work, '.synagent/artifacts/loom/.synagent/scratch')]) {
      expect(await classifyReclaim(target, context())).toMatchObject({ ok: false, reason: expect.stringMatching(/never cleaned up/) });
    }
  });

  test.each([
    ['inside a scratch folder', '.synagent/scratch/old-run/sub', '.synagent/scratch/old-run/.synagent-keep'],
    ['beside a scratch folder, on the folder above', '.synagent/scratch/old-run', '.synagent/scratch/.synagent-keep'],
    ['in a build tree', 'build', 'build/.synagent-keep'],
    ['at the checkout root', 'build', '.synagent-keep'],
  ])('a keep file %s protects it', async (_where, target, marker) => {
    await file(path.join(work, target, 'x.bin'));
    await file(path.join(work, marker), 1);
    await age(work);
    const ctx = context();
    // A file at or above the folder blocks the folder itself; one inside it blocks the removal.
    const verdict = await classifyReclaim(path.join(work, target), ctx);
    const result = await reclaimPath(path.join(work, target), 'old', ctx);
    expect(KEEP_MARKER).toBe('.synagent-keep');
    expect(result.ok).toBe(false);
    await expect(fs.stat(path.join(work, target, 'x.bin'))).resolves.toBeTruthy();
    if (!verdict.ok) expect(verdict.reason).toMatch(/\.synagent-keep/);
    else expect((result as { error: string }).error).toMatch(/\.synagent-keep/);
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
  test('removes an old scratch folder, logs it, and leaves a recent one', async () => {
    const target = path.join(work, '.synagent/scratch/old-run');
    const bytes = await entryBytes(target) + await entryBytes(path.join(target, 'data.bin'));
    const result = await reclaimPath(target, 'old run data', context());
    expect(result).toMatchObject({ ok: true, kind: 'scratch-logs', removed: 1 });
    expect((result as { freedBytes: number }).freedBytes).toBe(bytes);
    await expect(fs.stat(target)).rejects.toThrow();
    const log = (await fs.readFile(diskCleanupLogFile(), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(log.at(-1)).toMatchObject({ kind: 'scratch-logs', reason: 'old run data' });

    const live = await reclaimPath(path.join(work, '.synagent/scratch/live-run'), 'scratch', context());
    expect(live).toMatchObject({ ok: false, error: expect.stringMatching(/a session may be using it/) });
    await expect(fs.stat(path.join(work, '.synagent/scratch/live-run'))).resolves.toBeTruthy();
  });

  test.each(['.synagent/artifacts', '.synagent/artifacts/loom', '.synagent/artifacts/loom/panels-v1'])(
    'never removes %s, however old and however good the reason',
    async (rel) => {
      const result = await reclaimPath(path.join(work, rel), 'regenerable renders; the final report is kept elsewhere', context());
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/never cleaned up/) });
      await expect(fs.stat(path.join(work, '.synagent/artifacts/loom/panels-v1/panels.bf16'))).resolves.toBeTruthy();
      expect(await fs.readFile(diskCleanupLogFile(), 'utf8').catch(() => '')).toBe('');
    },
  );

  test('every kind and age setting leaves artifacts alone', async () => {
    const ctx = context({ minAgeMinutes: 0, kinds: ['build-trees', 'scratch-logs'] });
    expect((await reclaimPath(path.join(work, '.synagent/artifacts/loom'), 'x', ctx)).ok).toBe(false);
    // A settings file from before the kind was retired still names it: it is read and dropped.
    expect(resolveDiskConfig({ kinds: ['work-artifacts', 'build-trees'] }).kinds).toEqual(['build-trees']);
    expect(await saveDiskConfig({ kinds: ['work-artifacts', 'scratch-logs'] }, path.join(base, 'old-client.json'))).toMatchObject({ kinds: ['scratch-logs'] });
  });

  test('a build tree waits a week, whatever the age setting says', async () => {
    expect(minAgeFor('build-trees', { ...DEFAULT_DISK_CONFIG, minAgeMinutes: 5 })).toBe(BUILD_TREE_MIN_AGE_MINUTES);
    expect(minAgeFor('scratch-logs', { ...DEFAULT_DISK_CONFIG, minAgeMinutes: 5 })).toBe(5);
    expect(DEFAULT_DISK_CONFIG.minAgeMinutes).toBe(24 * 60);
    const threeDaysAgo = (Date.now() - 3 * DAY) / 1000;
    await fs.utimes(path.join(work, 'build/libmain.a'), threeDaysAgo, threeDaysAgo);
    expect(await reclaimPath(path.join(work, 'build'), 'rebuildable', context({ minAgeMinutes: 60 })))
      .toMatchObject({ ok: false, error: expect.stringMatching(/within the last 10080 min/) });
    await expect(fs.stat(path.join(work, 'build/libmain.a'))).resolves.toBeTruthy();
    // An old tree is still removed, and so is an old scratch folder under the same short setting.
    await fs.utimes(path.join(work, 'build/libmain.a'), LONG_AGO, LONG_AGO);
    await fs.utimes(path.join(work, 'build'), LONG_AGO, LONG_AGO);
    expect(await reclaimPath(path.join(work, 'build'), 'rebuildable', context({ minAgeMinutes: 60 }))).toMatchObject({ ok: true, kind: 'build-trees' });
  });

  test('a scratch folder itself is pruned: its old entries go, the recent ones and the protected ones stay', async () => {
    await file(path.join(work, '.synagent/scratch/precious/results.json'));
    await file(path.join(work, '.synagent/scratch/precious', KEEP_MARKER), 1);
    await age(path.join(work, '.synagent/scratch/precious'));
    const result = await reclaimPath(path.join(work, '.synagent/scratch'), 'throwaway', context());
    expect(result).toMatchObject({ ok: true, kind: 'scratch-logs', removed: 1, kept: 2 });
    expect((await fs.readdir(path.join(work, '.synagent/scratch'))).sort()).toEqual(['live-run', 'precious']);
  });

  test('never removes what it refuses', async () => {
    expect(await reclaimPath(path.join(work, 'src'), 'looks big', context())).toMatchObject({ ok: false });
    await expect(fs.stat(path.join(work, 'src/main.c'))).resolves.toBeTruthy();
  });
});

describe('surveyReclaimable', () => {
  test('lists only what reclaimPath accepts, largest first, marking what is too recent', async () => {
    const { candidates: found } = await surveyReclaimable(context());
    const byPath = new Map(found.map((c) => [path.relative(base, c.path), c]));
    expect([...byPath.keys()]).toEqual(expect.arrayContaining([
      'work/.synagent/scratch/old-run', 'work/.synagent/scratch/live-run', 'work/build', 'home/logs/sess_1',
    ]));
    for (const refused of ['work/dist', 'work/target', 'work/src', 'harness/packages/core/dist', 'home/artifacts/global']) {
      expect(byPath.has(refused)).toBe(false);
    }
    for (const rel of byPath.keys()) expect(rel).not.toMatch(/\.synagent\/artifacts/);
    expect(byPath.get('work/.synagent/scratch/live-run')!.eligible).toBe(false);
    expect(byPath.get('work/build')!.eligible).toBe(true);
    expect(found.map((c) => c.bytes)).toEqual([...found.map((c) => c.bytes)].sort((a, b) => b - a));
  });

  test('a build tree touched in the last week is listed as not eligible', async () => {
    const threeDaysAgo = (Date.now() - 3 * DAY) / 1000;
    await fs.utimes(path.join(work, 'build/libmain.a'), threeDaysAgo, threeDaysAgo);
    const { candidates } = await surveyReclaimable(context({ minAgeMinutes: 60 }));
    expect(candidates.find((c) => c.path === path.join(work, 'build'))).toMatchObject({ kind: 'build-trees', eligible: false });
  });

  test('names what it may not touch, for the user: artifacts by size, and folders a session protected', async () => {
    await file(path.join(work, '.synagent/scratch/precious/results.json'), 256 * 1024);
    await file(path.join(work, '.synagent/scratch/precious', KEEP_MARKER), 1);
    await age(work);
    const { candidates, protectedFolders } = await surveyReclaimable(context());
    expect(protectedFolders).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: path.join(work, '.synagent/artifacts/loom'), why: 'artifacts' }),
      expect.objectContaining({ path: path.join(work, '.synagent/scratch/precious'), why: 'keep-file' }),
    ]));
    expect(candidates.some((c) => c.path === path.join(work, '.synagent/scratch/precious'))).toBe(false);
    expect(protectedFolders.map((f) => f.bytes)).toEqual([...protectedFolders.map((f) => f.bytes)].sort((a, b) => b - a));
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

  test('an API write never replaces a settings file that does not parse; overlapping writes keep both changes', async () => {
    const file = path.join(work, 'disk.json');
    await fs.writeFile(file, '{ "paths": ["/data/a"], ');
    expect(await loadDiskConfig(file)).toMatchObject({ paths: [] });
    await expect(saveDiskConfig({ thresholdPercent: 8 }, file)).rejects.toThrow(/disk\.json is not valid JSON/);
    expect(await fs.readFile(file, 'utf8')).toBe('{ "paths": ["/data/a"], ');

    await fs.rm(file);
    await Promise.all([saveDiskConfig({ thresholdPercent: 8 }, file), saveDiskConfig({ checkMinutes: 9 }, file)]);
    expect(await loadDiskConfig(file)).toMatchObject({ thresholdPercent: 8, checkMinutes: 9 });
  });

  test('paths on one disk are measured as one', async () => {
    const disks = await measureDisks([work, home, path.join(base, 'missing')]);
    expect(disks).toHaveLength(1);
    expect(disks[0].paths).toEqual([work, home]);
    expect(disks[0].freePercent).toBeGreaterThan(0);
    expect(disks[0].freeBytes).toBeLessThanOrEqual(disks[0].totalBytes);
  });
});

const permissionTest = test.skipIf(process.getuid?.() === 0);

describe('access failures and failure memory', () => {
  permissionTest('whole-tree and prune removals return EACCES without throwing', async () => {
    const scratch = path.join(work, '.synagent/scratch');
    const old = path.join(scratch, 'old-run');
    await fs.chmod(scratch, 0o555);
    try {
      for (const target of [old, scratch]) {
        const result = await reclaimPath(target, 'permission test', context());
        expect(result).toMatchObject({ ok: false, path: target, error: expect.stringMatching(/EACCES.*old-run|old-run.*EACCES/), freedBytes: 0 });
      }
    } finally { await fs.chmod(scratch, 0o755); }
    const store = JSON.parse(await fs.readFile(diskCleanupFailuresFile(), 'utf8'));
    expect(store.failures[old]).toMatchObject({ count: 1, code: 'EACCES', operation: 'rm' });
    expect(store.failures[scratch]).toMatchObject({ count: 1, code: 'EACCES', operation: 'rm' });
  });

  permissionTest('an unreadable prune returns a structured readdir failure', async () => {
    const scratch = path.join(work, '.synagent/scratch');
    await fs.chmod(scratch, 0o111);
    try {
      expect(await reclaimPath(scratch, 'permission test', context())).toMatchObject({ ok: false, error: expect.stringMatching(/readdir.*EACCES/) });
    } finally { await fs.chmod(scratch, 0o755); }
  });

  permissionTest('three failures block without walking or removing, and a parent mode change clears the block', async () => {
    const parent = path.join(work, '.synagent/scratch');
    const target = path.join(parent, 'old-run');
    await fs.chmod(parent, 0o555);
    try {
      for (let i = 0; i < 3; i++) expect((await reclaimPath(target, 'permission test', context())).ok).toBe(false);
      const survey = await surveyReclaimable(context());
      expect(survey.candidates.find((c) => c.path === target)).toMatchObject({ blocked: true, failures: 3, lastError: { code: 'EACCES' } });
      const rm = vi.spyOn(fs, 'rm');
      const readdir = vi.spyOn(fs, 'readdir');
      const result = await reclaimPath(target, 'retry', context());
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/failed 3 times with EACCES.*user must fix the parent/) });
      expect(rm).not.toHaveBeenCalled();
      expect(readdir).not.toHaveBeenCalled();
      await expect(fs.stat(target)).resolves.toBeTruthy();
      rm.mockRestore();
      readdir.mockRestore();
    } finally { await fs.chmod(parent, 0o755); }
    const survey = await surveyReclaimable(context());
    expect(survey.candidates.find((c) => c.path === target)?.blocked).toBeUndefined();
    expect(JSON.parse(await fs.readFile(diskCleanupFailuresFile(), 'utf8')).failures[target]).toBeUndefined();
    expect((await reclaimPath(target, 'fixed', context())).ok).toBe(true);
  });

  test('partial rm measures and logs what was freed, in both removal branches', async () => {
    for (const prune of [false, true]) {
      const target = path.join(work, '.synagent/scratch', prune ? 'prune-case' : 'whole-case');
      const tree = target;
      const gone = await file(path.join(tree, 'a.bin'), 64 * 1024);
      await file(path.join(tree, 'z.bin'), 64 * 1024);
      await age(target);
      const goneBytes = await entryBytes(gone);
      const nativeRm = fs.rm.bind(fs);
      const rm = vi.spyOn(fs, 'rm').mockImplementation(async (p, options) => {
        if (String(p) !== tree) return nativeRm(p, options);
        await nativeRm(gone);
        throw Object.assign(new Error(`EACCES: permission denied, unlink '${path.join(tree, 'z.bin')}'`), { code: 'EACCES', path: path.join(tree, 'z.bin') });
      });
      // The prune branch is selected only for the area directory itself.
      const requested = prune ? path.join(work, '.synagent/scratch') : target;
      const result = await reclaimPath(requested, 'partial test', context());
      rm.mockRestore();
      expect(result).toMatchObject({ ok: false, freedBytes: expect.any(Number), error: expect.stringContaining('EACCES') });
      expect(result.ok ? 0 : result.freedBytes).toBeGreaterThanOrEqual(goneBytes);
      await expect(fs.stat(path.join(tree, 'z.bin'))).resolves.toBeTruthy();
      const log = (await fs.readFile(diskCleanupLogFile(), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
      expect(log.at(-1)).toMatchObject({ path: requested, partial: true, freedBytes: result.ok ? 0 : result.freedBytes });
    }
  });

  test('only access failures count, error changes reset the count, and success clears it', async () => {
    const target = path.join(work, '.synagent/scratch/old-run');
    for (const code of ['EACCES', 'EACCES', 'EBUSY']) {
      const rm = vi.spyOn(fs, 'rm').mockRejectedValue(Object.assign(new Error(code), { code, path: target }));
      expect((await reclaimPath(target, 'error test', context())).ok).toBe(false);
      rm.mockRestore();
    }
    expect(JSON.parse(await fs.readFile(diskCleanupFailuresFile(), 'utf8')).failures[target]).toMatchObject({ code: 'EBUSY', count: 1 });
    const nonAccess = vi.spyOn(fs, 'rm').mockRejectedValue(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC', path: target }));
    expect((await reclaimPath(target, 'different class', context())).ok).toBe(false);
    nonAccess.mockRestore();
    expect(JSON.parse(await fs.readFile(diskCleanupFailuresFile(), 'utf8')).failures).toEqual({});
    const access = vi.spyOn(fs, 'rm').mockRejectedValue(Object.assign(new Error('EROFS'), { code: 'EROFS', path: target }));
    expect((await reclaimPath(target, 'read-only filesystem', context())).ok).toBe(false);
    access.mockRestore();
    expect(JSON.parse(await fs.readFile(diskCleanupFailuresFile(), 'utf8')).failures[target]).toMatchObject({ code: 'EROFS', count: 1 });
    expect((await reclaimPath(path.join(work, '.synagent/scratch/live-run'), 'too recent', context())).ok).toBe(false);
    expect(Object.keys(JSON.parse(await fs.readFile(diskCleanupFailuresFile(), 'utf8')).failures)).toEqual([target]);
    expect((await reclaimPath(target, 'fixed', context())).ok).toBe(true);
    expect(JSON.parse(await fs.readFile(diskCleanupFailuresFile(), 'utf8')).failures).toEqual({});
  });

  test('the store expires old and missing records, notices parent uid/mtime changes, and keeps at most 200', async () => {
    const parent = path.join(work, '.synagent/scratch');
    const failures: Record<string, unknown> = {};
    for (let i = 0; i < 203; i++) await file(path.join(parent, `record-${i}`));
    const st = await fs.stat(parent);
    const tuple = { uid: st.uid, mode: st.mode, mtimeMs: st.mtimeMs };
    for (let i = 0; i < 203; i++) {
      const target = path.join(parent, `record-${i}`);
      failures[target] = { path: target, at: new Date(Date.now() - i * 1000).toISOString(), code: 'EACCES', operation: 'rm', message: 'denied', count: 3, parent: tuple };
    }
    const extra = (name: string, over: Record<string, unknown>): void => {
      const target = path.join(parent, name);
      failures[target] = { ...(failures[path.join(parent, 'record-0')] as object), path: target, ...over };
    };
    extra('old-run', { at: new Date(Date.now() - 31 * 24 * 60 * 60_000).toISOString() });
    extra('missing', {});
    extra('live-run', { parent: { ...tuple, uid: st.uid + 1 } });
    await fs.writeFile(diskCleanupFailuresFile(), JSON.stringify({ failures }));
    await surveyReclaimable(context());
    const saved = JSON.parse(await fs.readFile(diskCleanupFailuresFile(), 'utf8'));
    expect(Object.keys(saved.failures)).toHaveLength(200);
    for (const name of ['old-run', 'missing', 'live-run', 'record-202']) expect(saved.failures[path.join(parent, name)]).toBeUndefined();
    const nextTime = st.mtimeMs / 1000 + 5;
    await fs.utimes(parent, nextTime, nextTime);
    await surveyReclaimable(context());
    expect(JSON.parse(await fs.readFile(diskCleanupFailuresFile(), 'utf8')).failures).toEqual({});
  });
});

describe('survey diagnostics', () => {
  permissionTest('unreadable candidates and discovery directories report path, operation and errno', async () => {
    const target = path.join(work, '.synagent/scratch/old-run');
    const discovery = path.join(work, 'private');
    await fs.mkdir(discovery);
    await fs.chmod(target, 0);
    await fs.chmod(discovery, 0);
    try {
      const survey = await surveyReclaimable(context());
      expect(survey.skipped).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: target, operation: 'readdir', code: 'EACCES', message: expect.stringContaining('EACCES') }),
        expect.objectContaining({ path: discovery, operation: 'readdir', code: 'EACCES' }),
      ]));
      expect(survey.candidates.find((c) => c.path === target)?.eligible).toBe(false);
    } finally {
      await fs.chmod(target, 0o755);
      await fs.chmod(discovery, 0o755);
    }
  });

  permissionTest('skips are deduplicated and capped at 40 while the total is retained', async () => {
    const dirs = Array.from({ length: 45 }, (_, i) => path.join(work, `private-${i}`));
    for (const dir of dirs) { await fs.mkdir(dir); await fs.chmod(dir, 0); }
    try {
      const survey = await surveyReclaimable({ ...context(), roots: [work, work] });
      expect(survey.skipped).toHaveLength(40);
      expect(survey.skippedTotal).toBeGreaterThanOrEqual(45);
      expect(new Set(survey.skipped.map((s) => `${s.path}:${s.code}`)).size).toBe(40);
    } finally { for (const dir of dirs) await fs.chmod(dir, 0o755); }
  });
});

describe('additional failure boundaries', () => {
  permissionTest('unreadable discovery areas and unsearchable candidate parents identify readdir and stat', async () => {
    const scratch = path.join(work, '.synagent/scratch');
    await fs.chmod(scratch, 0);
    try {
      const survey = await surveyReclaimable(context());
      expect(survey.skipped).toContainEqual(expect.objectContaining({ path: scratch, operation: 'readdir', code: 'EACCES' }));
    } finally { await fs.chmod(scratch, 0o444); }
    try {
      const survey = await surveyReclaimable(context());
      expect(survey.skipped).toContainEqual(expect.objectContaining({ path: path.join(scratch, 'old-run'), operation: 'stat', code: 'EACCES' }));
    } finally { await fs.chmod(scratch, 0o755); }
  });

  test('blocked prune roots survive discovery and the ordinary candidate limit', async () => {
    const target = path.join(work, '.synagent/scratch');
    const rm = vi.spyOn(fs, 'rm').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM', path: target }));
    for (let i = 0; i < 3; i++) expect((await reclaimPath(target, 'blocked prune', context())).ok).toBe(false);
    rm.mockRestore();
    const survey = await surveyReclaimable(context(), { limit: 1 });
    expect(survey.candidates.find((c) => c.path === target)).toMatchObject({ blocked: true, failures: 3, lastError: { code: 'EPERM' }, prune: true });
  });

  test('overlapping failures are serialized without losing increments', async () => {
    const target = path.join(work, '.synagent/scratch/old-run');
    const rm = vi.spyOn(fs, 'rm').mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES', path: target }));
    await Promise.all(Array.from({ length: 3 }, () => reclaimPath(target, 'parallel failure', context())));
    rm.mockRestore();
    expect(JSON.parse(await fs.readFile(diskCleanupFailuresFile(), 'utf8')).failures[target]).toMatchObject({ count: 3, code: 'EACCES' });
  });
});
