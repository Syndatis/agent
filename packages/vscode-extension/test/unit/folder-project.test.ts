/**
 * A new chat defaults to the project whose default directory is the folder
 * this editor has open — when exactly one project claims it.
 */
import { describe, expect, it } from 'vitest';

import type { ProjectWithTasks } from '../../src/api/types';
import { canonicalDirectory, projectForFolders } from '../../src/commands/folder-project';

const project = (id: string, defaultDirectory?: string, archived = false): ProjectWithTasks =>
  ({ id, name: id, defaultDirectory, archived, builtin: false, createdAt: '', updatedAt: '', tasks: [] }) as ProjectWithTasks;
const plain = (dir: string) => canonicalDirectory(dir, (p) => p);

describe('projectForFolders', () => {
  it('picks the one project whose directory is the open folder', () => {
    const projects = [project('general'), project('lemonade', '/home/dev/lemonade/'), project('xdna', '/home/dev/xdna-wt')];
    expect(projectForFolders(projects, ['/home/dev/lemonade'], plain)?.id).toBe('lemonade');
    expect(projectForFolders(projects, ['/devel/tools/other', '/home/dev/xdna-wt'], plain)?.id).toBe('xdna');
  });

  it('picks none when no project, or more than one, claims the folder', () => {
    const shared = [project('llama-cpp', '/home/dev/llama.cpp'), project('glm', '/home/dev/llama.cpp')];
    expect(projectForFolders(shared, ['/home/dev/llama.cpp'], plain)).toBeUndefined();
    expect(projectForFolders([project('a', '/x')], ['/y'], plain)).toBeUndefined();
    expect(projectForFolders([project('a', '/x')], [], plain)).toBeUndefined();
  });

  it('ignores archived projects, and compares directories by where they really are', () => {
    expect(projectForFolders([project('old', '/x', true), project('new', '/x')], ['/x'], plain)?.id).toBe('new');
    const real = (p: string) => (p === '/home/u/link' ? '/devel/real' : p);
    expect(projectForFolders([project('a', '/devel/real')], ['/home/u/link'], (d) => canonicalDirectory(d, real))?.id).toBe('a');
  });
});
