import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { Tool } from '../../src/classes/LLMExecutor.js';
import { authorizeToolCall, runWithToolPermissionGate } from '../../src/lib/tool-permissions.js';
import {
  DirectoryGrants, getEffectiveWorkingDirectory, runWithWorkingDirectory, switchableDirectories,
} from '../../src/lib/working-directory.js';
import { createFileSystemPlugin } from '../../src/plugins/builtin/file-system/index.js';

const tool = (name: string): Tool => createFileSystemPlugin().tools.find((t) => t.name === name)!;
const run = async (name: string, args: Record<string, unknown>) => JSON.parse(String(await tool(name).executor(args)));

let root: string;
let home: string;
let other: string;
let third: string;
beforeEach(() => {
  const scratch = path.resolve(__dirname, '../../.synagent/scratch/fs-cwd');
  mkdirSync(scratch, { recursive: true });
  root = mkdtempSync(path.join(scratch, 'case-'));
  for (const dir of ['home/sub', 'other', 'third']) mkdirSync(path.join(root, dir), { recursive: true });
  [home, other, third] = ['home', 'other', 'third'].map((dir) => path.join(root, dir));
  writeFileSync(path.join(other, 'note.txt'), 'OTHER-FOLDER');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('fs_cwd', () => {
  test('moves the run: later relative reads and the working directory follow, and the owner hears of it', async () => {
    const onChange = vi.fn();
    await runWithWorkingDirectory(home, async () => {
      expect((await run('fs_read', { path: 'note.txt' })).ok).toBe(false);
      const moved = await run('fs_cwd', { path: other });
      expect(moved).toMatchObject({ ok: true, cwd: other, previous: home });
      expect(getEffectiveWorkingDirectory()).toBe(other);
      expect((await run('fs_read', { path: 'note.txt' })).content).toContain('OTHER-FOLDER');
      expect(switchableDirectories()).toEqual([home, other]);
    }, { onChange });
    expect(onChange).toHaveBeenCalledWith(other);
  });

  test('without a path it reports where the run is; outside any run it cannot move', async () => {
    await runWithWorkingDirectory(home, async () => {
      expect(await run('fs_cwd', {})).toMatchObject({ ok: true, cwd: home, switchable: [home] });
    });
    expect((await run('fs_cwd', { path: other })).error).toContain('no working directory');
  });

  test('takes only an absolute path with no "." or ".." segments, to an existing folder', async () => {
    await runWithWorkingDirectory(home, async () => {
      expect((await run('fs_cwd', { path: 'sub' })).error).toContain('absolute path');
      expect((await run('fs_cwd', { path: `${home}/../other` })).error).toContain(other);
      expect((await run('fs_cwd', { path: ` ${other}` })).ok).toBe(false);
      expect((await run('fs_cwd', { path: path.join(root, 'missing') })).error).toContain('No such folder');
      expect((await run('fs_cwd', { path: path.join(other, 'note.txt') })).error).toContain('Not a folder');
      expect((await run('fs_cwd', { path: `${other}/` })).cwd).toBe(other);
      expect(getEffectiveWorkingDirectory()).toBe(other);
    });
  });

  test('asks the gate only for a folder the session has not had; moving back is free', async () => {
    const gate = vi.fn(async () => ({ allowed: true }));
    const cwd = tool('fs_cwd');
    const authorize = (args: Record<string, unknown>) => authorizeToolCall({ id: 'c', name: 'fs_cwd', arguments: args }, cwd);
    await runWithToolPermissionGate(gate, () => runWithWorkingDirectory(home, async () => {
      await authorize({});
      await authorize({ path: path.join(home, 'sub') });
      expect(gate).not.toHaveBeenCalled();
      await authorize({ path: other });
      expect(gate).toHaveBeenCalledTimes(1);
      await cwd.executor({ path: other });
      await authorize({ path: home });
      await authorize({ path: other });
      expect(gate).toHaveBeenCalledTimes(1);
      await authorize({ path: third });
      expect(gate).toHaveBeenCalledTimes(2);
    }));
  });

  test('a symlink inside a granted folder that leads out of it is not granted', async () => {
    symlinkSync(third, path.join(home, 'link'));
    const cwd = tool('fs_cwd');
    await runWithWorkingDirectory(home, async () => {
      expect(cwd.permissionExempt!({ path: path.join(home, 'link') })).toBe(false);
      expect(cwd.permissionExempt!({ path: path.join(home, 'sub') })).toBe(true);
    });
  });

  test('a nested run moves only itself, but what it is granted the whole session has', async () => {
    const grants = new DirectoryGrants([home]);
    const cwd = tool('fs_cwd');
    await runWithWorkingDirectory(home, async () => {
      await runWithWorkingDirectory(undefined, async () => {
        expect(getEffectiveWorkingDirectory()).toBe(home);
        await cwd.executor({ path: other });
        expect(getEffectiveWorkingDirectory()).toBe(other);
      }, {});
      expect(getEffectiveWorkingDirectory()).toBe(home);
      expect(cwd.permissionExempt!({ path: other })).toBe(true);
    }, { grants });
    expect(grants.list()).toEqual([home, other]);
  });

  test('a run that has moved keeps its first folder open through `home`', async () => {
    const grants = new DirectoryGrants([], vi.fn());
    const cwd = tool('fs_cwd');
    await runWithWorkingDirectory(other, async () => {
      expect(cwd.permissionExempt!({ path: home })).toBe(true);
      expect(cwd.permissionExempt!({ path: third })).toBe(false);
    }, { grants, home });
  });

  test('grants tell their owner of each new folder, once', () => {
    const onAdd = vi.fn();
    const grants = new DirectoryGrants([home, undefined, home], onAdd);
    expect(grants.list()).toEqual([home]);
    expect(grants.add(other)).toBe(true);
    expect(grants.add(other)).toBe(false);
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd).toHaveBeenCalledWith(other, [home, other]);
    expect(grants.covers(path.join(home, 'sub'))).toBe(true);
    expect(grants.covers(third)).toBe(false);
  });

  test('file:cwd is the ability that carries it', () => {
    expect(createFileSystemPlugin().abilities?.['file:cwd']).toEqual(['fs_cwd']);
    expect(tool('fs_cwd').readOnly).not.toBe(true);
  });
});
