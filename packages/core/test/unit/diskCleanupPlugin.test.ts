import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createDiskCleanupPlugin } from '../../src/plugins/builtin/disk-cleanup/index.js';
import * as disk from '../../src/services/disk-space.js';

let base: string;
let work: string;

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const tool = createDiskCleanupPlugin().tools.find((t) => t.name === name)!;
  return JSON.parse(String(await tool.executor(args)));
}

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'disk-plugin-')));
  work = path.join(base, 'work');
  await fs.mkdir(work);
  vi.spyOn(disk, 'reclaimContext').mockResolvedValue({
    roots: [work], synagentDir: path.join(base, 'home'), artifactsDir: path.join(base, 'shared-artifacts'), config: { ...disk.DEFAULT_DISK_CONFIG },
  });
  vi.stubEnv('SYNDATIS_DISK_CONFIG_FILE', path.join(base, 'disk.json'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

describe('disk_inspect', () => {
  test('both abilities provide the same read-only inspection tool and schema', () => {
    const plugin = createDiskCleanupPlugin();
    expect(plugin.abilities['disk:survey']).toContain('disk_inspect');
    expect(plugin.abilities['disk:reclaim']).toContain('disk_inspect');
    expect(plugin.abilities['disk:survey']).not.toContain('disk_reclaim');
    expect(plugin.tools.find((t) => t.name === 'disk_inspect')?.parameters).toMatchObject([
      { name: 'path', type: 'string', required: true },
      { name: 'depth', type: 'integer', default: 1, minimum: 1, maximum: 3, required: false },
      { name: 'limit', type: 'integer', default: 50, minimum: 1, maximum: 500, required: false },
    ]);
  });

  test('lists metadata largest first, defaults to one level and skips .git', async () => {
    await fs.writeFile(path.join(work, 'small'), 'small');
    await fs.writeFile(path.join(work, 'large'), Buffer.alloc(64 * 1024));
    await fs.mkdir(path.join(work, 'folder'));
    await fs.mkdir(path.join(work, '.git'));
    const expected = await Promise.all(['small', 'large', 'folder'].map(async (name) => {
      const target = path.join(work, name);
      const st = await fs.lstat(target);
      return { name, path: target, type: st.isDirectory() ? 'directory' : 'file', bytes: st.blocks ? st.blocks * 512 : st.size, newest: st.mtime.toISOString() };
    }));
    expected.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
    const result = await call('disk_inspect', { path: work });
    expect(result).toMatchObject({ ok: true, path: work, limited: false });
    expect(result.entries).toMatchObject(expected);
    expect(result.entries.every((e: disk.DiskInspectEntry) => e.entries === undefined)).toBe(true);
  });

  test.each([
    { blocks: 0, size: 73, bytes: 73 },
    { blocks: 8, size: 73, bytes: 4096 },
  ])('uses $bytes bytes for a directory with blocks=$blocks and size=$size', async ({ blocks, size, bytes }) => {
    const target = path.join(work, 'folder');
    await fs.mkdir(target);
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
      const st = await lstat(...args);
      return args[0] === target ? Object.assign(st, { blocks, size }) : st;
    });
    const result = await call('disk_inspect', { path: work });
    expect(result.ok).toBe(true);
    expect(result.entries).toMatchObject([{ name: 'folder', path: target, type: 'directory', bytes }]);
  });

  test.each([
    [{}, /required/],
    [{ path: 'relative' }, /absolute/],
    [{ depth: 4 }, /depth/],
    [{ depth: 0 }, /depth/],
    [{ depth: 1.5 }, /depth/],
    [{ depth: '2' }, /depth/],
    [{ limit: 501 }, /limit/],
    [{ limit: 0 }, /limit/],
    [{ limit: '2' }, /limit/],
  ])('refuses invalid parameters %j', async (over, error) => {
    const args = Object.keys(over).length ? { path: work, ...over } : {};
    expect(await call('disk_inspect', args)).toMatchObject({ ok: false, error: expect.stringMatching(error) });
  });

  test('refuses outside roots, traversal, root-prefix lookalikes, files and .git', async () => {
    await fs.mkdir(path.join(base, 'work-elsewhere'));
    await fs.writeFile(path.join(work, 'file'), 'data');
    for (const target of [base, path.join(work, '..'), path.join(base, 'work-elsewhere')]) {
      expect(await call('disk_inspect', { path: target })).toMatchObject({ ok: false, error: expect.stringMatching(/outside every watched/) });
    }
    expect(await call('disk_inspect', { path: path.join(work, 'file') })).toMatchObject({ ok: false, error: expect.stringMatching(/ENOTDIR/) });
    expect(await call('disk_inspect', { path: path.join(work, '.git') })).toMatchObject({ ok: false, error: expect.stringMatching(/excluded/) });
  });

  test('refuses target and ancestor symlinks and never traverses a listed link', async () => {
    await fs.mkdir(path.join(base, 'outside/child'), { recursive: true });
    await fs.symlink(path.join(base, 'outside'), path.join(work, 'escape'));
    await fs.symlink(path.join(work, 'escape'), path.join(work, 'chain'));
    for (const name of ['escape', 'escape/child', 'chain']) {
      expect(await call('disk_inspect', { path: path.join(work, name) })).toMatchObject({ ok: false, error: expect.stringMatching(/symbolic link/) });
    }
    const result = await call('disk_inspect', { path: work, depth: 3 });
    expect(result.entries).toHaveLength(2);
    expect(result.entries.every((e: disk.DiskInspectEntry) => e.type === 'symlink' && !e.entries)).toBe(true);
  });

  test('honours the per-directory limit and depth, without reading file contents', async () => {
    for (const name of ['a', 'b', 'c']) {
      await fs.mkdir(path.join(work, name, 'nested/deeper'), { recursive: true });
      for (const child of ['one', 'two', 'three']) await fs.writeFile(path.join(work, name, child), child);
    }
    const read = vi.spyOn(fs, 'readFile');
    const result = await call('disk_inspect', { path: work, depth: 2, limit: 2 });
    expect(read).not.toHaveBeenCalled();
    const check = (entries: disk.DiskInspectEntry[], level: number): void => {
      expect(entries.length).toBeLessThanOrEqual(2);
      for (const entry of entries) {
        if (level === 2) expect(entry.entries).toBeUndefined();
        else if (entry.type === 'directory') { expect(entry.entries).toBeDefined(); check(entry.entries!, level + 1); }
      }
    };
    expect(result.ok).toBe(true);
    expect(result.limited).toBe(true);
    check(result.entries, 1);
    const deep = await call('disk_inspect', { path: work, depth: 3, limit: 500 });
    expect(deep.entries[0].entries.find((e: disk.DiskInspectEntry) => e.name === 'nested').entries[0].name).toBe('deeper');
  });

  test('bounds metadata reads as well as the returned listing', async () => {
    for (let i = 0; i < 10; i++) await fs.writeFile(path.join(work, `file-${i}`), 'data');
    const stat = vi.spyOn(fs, 'lstat');
    const result = await call('disk_inspect', { path: work, limit: 2 });
    expect(result).toMatchObject({ ok: true, limited: true });
    expect(result.entries).toHaveLength(2);
    expect(stat.mock.calls.filter(([p]) => path.dirname(String(p)) === work)).toHaveLength(2);
  });

  test.skipIf(process.getuid?.() === 0)('marks unreadable children with EACCES but refuses an unreadable requested folder', async () => {
    const target = path.join(work, 'unreadable');
    await fs.mkdir(path.join(target, 'child'), { recursive: true });
    await fs.writeFile(path.join(work, 'readable'), 'data');
    await fs.chmod(target, 0);
    const st = await fs.lstat(target);
    try {
      expect(await call('disk_inspect', { path: target })).toMatchObject({ ok: false, error: expect.stringMatching(/EACCES/) });
      expect(await call('disk_inspect', { path: path.join(target, 'child') })).toMatchObject({ ok: false, error: expect.stringMatching(/EACCES/) });
      const result = await call('disk_inspect', { path: work, depth: 3 });
      expect(result).toMatchObject({ ok: true, limited: false });
      const entry = result.entries.find((e: disk.DiskInspectEntry) => e.path === target);
      expect(entry).toMatchObject({ name: 'unreadable', path: target, type: 'directory', bytes: st.blocks ? st.blocks * 512 : st.size, newest: st.mtime.toISOString(), unreadable: true, code: 'EACCES' });
      expect(entry.entries).toBeUndefined();
      expect(result.entries).toContainEqual(expect.objectContaining({ name: 'readable', type: 'file' }));
    } finally { await fs.chmod(target, 0o755); }
    const file = path.join(work, 'secret');
    await fs.writeFile(file, 'secret');
    await fs.chmod(file, 0);
    try {
      const result = await call('disk_inspect', { path: work });
      expect(result.ok).toBe(true);
      expect(result.entries).toContainEqual(expect.objectContaining({ name: 'secret', path: file, type: 'file', unreadable: true, code: 'EACCES' }));
      expect(result.entries).toContainEqual(expect.objectContaining({ name: 'readable', type: 'file' }));
    } finally { await fs.chmod(file, 0o644); }
  });

  test.skipIf(process.getuid?.() === 0)('keeps listing siblings of a nested unreadable directory', async () => {
    const target = path.join(work, 'assets/secret');
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(work, 'assets/readable'), 'data');
    await fs.writeFile(path.join(work, 'sibling'), 'data');
    await fs.chmod(target, 0);
    try {
      const result = await call('disk_inspect', { path: work, depth: 3 });
      expect(result).toMatchObject({ ok: true, limited: false });
      const assets = result.entries.find((e: disk.DiskInspectEntry) => e.name === 'assets');
      const secret = assets.entries.find((e: disk.DiskInspectEntry) => e.name === 'secret');
      expect(secret).toMatchObject({ path: target, type: 'directory', unreadable: true, code: 'EACCES' });
      expect(secret.entries).toBeUndefined();
      expect(assets.entries).toContainEqual(expect.objectContaining({ name: 'readable', type: 'file' }));
      expect(result.entries).toContainEqual(expect.objectContaining({ name: 'sibling', type: 'file' }));
      expect(await call('disk_inspect', { path: target })).toMatchObject({ ok: false, error: expect.stringMatching(/EACCES/) });
    } finally { await fs.chmod(target, 0o755); }
  });

  test('marks a directory that cannot be opened after its access check and continues with siblings', async () => {
    const target = path.join(work, 'unreadable');
    await fs.mkdir(target);
    await fs.mkdir(path.join(work, 'readable'));
    await fs.writeFile(path.join(work, 'readable/data'), 'data');
    const opendir = fs.opendir.bind(fs);
    vi.spyOn(fs, 'opendir').mockImplementation(async (...args) => {
      if (args[0] === target) throw Object.assign(new Error('permission denied'), { code: 'EACCES', path: target });
      return opendir(...args);
    });
    const result = await call('disk_inspect', { path: work, depth: 2 });
    expect(result.ok).toBe(true);
    const entry = result.entries.find((e: disk.DiskInspectEntry) => e.path === target);
    expect(entry).toMatchObject({ name: 'unreadable', path: target, type: 'directory', unreadable: true, code: 'EACCES' });
    expect(entry.entries).toBeUndefined();
    expect(result.entries.find((e: disk.DiskInspectEntry) => e.name === 'readable').entries).toContainEqual(expect.objectContaining({ name: 'data', type: 'file' }));
    expect(await call('disk_inspect', { path: target })).toMatchObject({ ok: false, error: expect.stringMatching(/EACCES/) });
  });
});

describe('disk_survey and disk_reclaim', () => {
  test.skipIf(process.getuid?.() === 0)('reports skipped errno and blocks three real permission failures across plugin instances', async () => {
    const parent = path.join(work, '.synagent/scratch');
    const target = path.join(parent, 'old');
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'data'), 'throwaway');
    const old = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    await fs.utimes(path.join(target, 'data'), old, old);
    await fs.utimes(target, old, old);
    await fs.chmod(parent, 0o555);
    try {
      for (let i = 0; i < 3; i++) expect(await call('disk_reclaim', { path: target, reason: 'test' })).toMatchObject({ ok: false, freedBytes: 0, error: expect.stringContaining('EACCES') });
      const survey = await call('disk_survey');
      expect(survey).toMatchObject({ ok: true, skipped: expect.any(Array), skippedTotal: expect.any(Number) });
      expect(survey.candidates.find((c: disk.ReclaimCandidate) => c.path === target)).toMatchObject({ blocked: true, failures: 3, lastError: { code: 'EACCES', at: expect.any(String) } });
      const rm = vi.spyOn(fs, 'rm');
      expect(await call('disk_reclaim', { path: target, reason: 'retry' })).toMatchObject({ ok: false, error: expect.stringMatching(/failed 3 times with EACCES/) });
      expect(rm).not.toHaveBeenCalled();
      rm.mockRestore();
      await fs.chmod(target, 0);
      const unreadable = await call('disk_survey');
      expect(unreadable.skipped).toContainEqual(expect.objectContaining({ path: target, code: 'EACCES', operation: 'readdir' }));
      await fs.chmod(target, 0o755);
    } finally { await fs.chmod(target, 0o755); await fs.chmod(parent, 0o755); }
    expect((await call('disk_survey')).candidates.find((c: disk.ReclaimCandidate) => c.path === target).blocked).toBeUndefined();
    expect(await call('disk_reclaim', { path: target, reason: 'fixed' })).toMatchObject({ ok: true, removed: 1 });
  });
});
