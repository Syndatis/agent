/**
 * fs_write's missing-parent safety boundary.
 *
 * A relative path that resolves somewhere unintended still WRITES, and used to
 * report nothing but `ok: true` — so an agent that meant `/devel/tools/x` but
 * typed `.devel/tools/x` got a success for a file it then could not find, and
 * rewrote it twelve times. Missing parents now require an explicit opt-in.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runWithWorkingDirectory } from '../../src/lib/working-directory';
import { createFileSystemPlugin } from '../../src/plugins/builtin/file-system/index';

const writeTool = () => {
  const tool = createFileSystemPlugin().tools.find((t) => t.name === 'fs_write');
  if (!tool) throw new Error('fs_write not found');
  return tool;
};

const write = async (cwd: string, args: Record<string, unknown>) =>
  JSON.parse(String(await runWithWorkingDirectory(cwd, () => writeTool().executor(args))));

let cwd: string;

beforeEach(async () => {
  cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'fswrite-'));
});

afterEach(async () => {
  await fs.rm(cwd, { recursive: true, force: true });
});

describe('fs_write missing-parent safety', () => {
  it('refuses a relative path that would silently invent a deep tree', async () => {
    // The real shape of the bug: a leading dot turns an intended absolute path
    // into a relative one that burrows into the working directory.
    const res = await write(cwd, {
      path: '.devel/tools/llama.cpp/.synagent/reports/analysis.md',
      content: 'hello',
    });

    expect(res.ok).toBe(false);
    expect(res.path).toBe(path.join(cwd, '.devel/tools/llama.cpp/.synagent/reports/analysis.md'));
    expect(res.error).toContain('create_dirs=true');
    await expect(fs.readFile(res.path, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('stays quiet for an ordinary write into an existing directory', async () => {
    const res = await write(cwd, { path: 'notes.md', content: 'x' });
    expect(res.ok).toBe(true);
    expect(res.warning).toBeUndefined();
  });

  it('also refuses one missing parent, catching the common misspelled-directory shape', async () => {
    const res = await write(cwd, { path: 'src/index.ts', content: 'x' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('create_dirs=true');
  });

  it('creates a deliberate deep path only with explicit opt-in and reports the resolved target', async () => {
    const target = path.join(cwd, 'a/b/c/deep.md');
    const res = await write(cwd, { path: target, content: 'x', create_dirs: true });
    expect(res.ok).toBe(true);
    expect(res.warning).toContain(target);
    expect(res.warning).not.toMatch(/resolved from the relative path/);
    expect(await fs.readFile(target, 'utf-8')).toBe('x');
  });

  it('does not create parents when create_dirs is explicitly false', async () => {
    const res = await write(cwd, {
      path: 'x/y/z/deep.md',
      content: 'x',
      create_dirs: false,
    });
    expect(res.ok).toBe(false);
    expect(res.warning).toBeUndefined();
  });

  it('requires opt-in again for a second write after a refused typo', async () => {
    const args = { path: 'src/compnents/Foo.tsx', content: 'x' };
    expect((await write(cwd, args)).ok).toBe(false);
    expect((await write(cwd, args)).ok).toBe(false);
    await expect(fs.stat(path.join(cwd, 'src/compnents'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('fs_write shrink guard', () => {
  // The shape of the 2026-11-06 incident: a 1,966-line component rewritten as
  // 257 lines after a 50-line read.
  const big = Array.from({ length: 400 }, (_, i) => `export const line${i} = ${i};`).join('\n') + '\n';

  it('refuses to replace a large file with much less, naming both sizes', async () => {
    await fs.writeFile(path.join(cwd, 'View.tsx'), big);
    const res = await write(cwd, { path: 'View.tsx', content: 'export const only = 1;\n' });

    expect(res.ok).toBe(false);
    expect(res.existing_lines).toBe(400);
    expect(res.new_lines).toBe(1);
    expect(res.error).toContain('fs_edit');
    expect(res.error).toContain('allow_shrink=true');
    expect(await fs.readFile(path.join(cwd, 'View.tsx'), 'utf-8')).toBe(big);
  });

  it('writes it when allow_shrink is set', async () => {
    await fs.writeFile(path.join(cwd, 'View.tsx'), big);
    const res = await write(cwd, { path: 'View.tsx', content: 'x\n', allow_shrink: true });
    expect(res.ok).toBe(true);
    expect(await fs.readFile(path.join(cwd, 'View.tsx'), 'utf-8')).toBe('x\n');
  });

  it('lets through small files, rewrites of similar size, and new files', async () => {
    await fs.writeFile(path.join(cwd, 'small.md'), 'a'.repeat(3000));
    expect((await write(cwd, { path: 'small.md', content: 'b' })).ok).toBe(true);

    await fs.writeFile(path.join(cwd, 'View.tsx'), big);
    expect((await write(cwd, { path: 'View.tsx', content: big.slice(0, big.length * 0.6) })).ok).toBe(true);

    expect((await write(cwd, { path: 'fresh.md', content: 'x' })).ok).toBe(true);
  });
});
