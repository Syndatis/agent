import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';

import type { KnowledgeBase } from '../../../services/knowledge/KnowledgeBase.js';
import type { ScopeVisibility } from '../../../services/knowledge/types.js';

import { readSkillFiles, type Skill } from './skills-store.js';

async function directory(parent: string, name: string): Promise<string> {
  const dir = path.join(parent, name);
  try { await fs.mkdir(dir, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Skill directory is not a plain directory: ${dir}`);
  return dir;
}

export class SkillFiles {
  private root?: string;
  private base?: string;
  private owned = new Set<string>();

  async materialize(kb: KnowledgeBase, skill: Skill, workingDirectory: string, visibleTo?: ScopeVisibility): Promise<string | undefined> {
    const files = await readSkillFiles(kb, skill, visibleTo);
    if (!files.length) return undefined;
    if (!/^[a-f0-9-]{36}$/.test(skill.id)) throw new Error('Invalid skill entry id.');
    const base = await fs.realpath(workingDirectory);
    if (this.base && this.base !== base) await this.dispose();
    if (!this.root) {
      const parent = await directory(await directory(base, '.synagent'), 'skills');
      this.root = await fs.mkdtemp(path.join(parent, 'run-'));
      this.base = base;
    }
    await this.checkRoot();
    const target = await directory(this.root, skill.id);
    const wasOwned = this.owned.has(target);
    if (!wasOwned) this.owned.add(target);
    try {
      for (const file of files) {
        const parts = file.path.split('/');
        let parent = target;
        for (const part of parts.slice(0, -1)) parent = await directory(parent, part);
        const filename = path.join(parent, parts[parts.length - 1]);
        if (wasOwned) {
          const stat = await fs.lstat(filename);
          if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600 || await fs.readFile(filename, 'utf8') !== file.text) {
            throw new Error('Materialized skill file changed; refusing to overwrite it.');
          }
        } else {
          const handle = await fs.open(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          try { await handle.writeFile(file.text, 'utf8'); } finally { await handle.close(); }
        }
      }
      // Refuse a version superseded while its files were being written.
      await readSkillFiles(kb, skill, visibleTo);
      return target;
    } catch (error) {
      if (!wasOwned) await this.remove(target);
      throw error;
    }
  }

  private async checkRoot(): Promise<void> {
    if (!this.root || !this.base) return;
    let current = this.base;
    for (const part of path.relative(this.base, this.root).split(path.sep)) {
      current = path.join(current, part);
      const stat = await fs.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Skill directory was replaced or became a symlink.');
    }
  }

  private async remove(target: string): Promise<void> {
    if (!this.owned.has(target)) return;
    await this.checkRoot();
    await fs.rm(target, { recursive: true, force: true });
    this.owned.delete(target);
  }

  async retain(ids: Set<string>): Promise<void> {
    for (const target of this.owned) if (!ids.has(path.basename(target))) await this.remove(target);
  }

  async dispose(): Promise<void> {
    if (this.root) {
      await this.checkRoot();
      for (const target of [...this.owned]) await this.remove(target);
      await fs.rmdir(this.root);
    }
    this.root = undefined;
    this.base = undefined;
  }
}
