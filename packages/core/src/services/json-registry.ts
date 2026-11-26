import * as fs from 'fs';

import { resolveRegistryFile, writePrivateFile } from './secure-files.js';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A directory of `<id>.json` records, one per file: private (0600) and
 * written atomically. `label` names a record in errors ("connection config").
 */
export class JsonRegistry<T> {
  constructor(
    private readonly directory: () => string,
    private readonly label: string,
  ) {}

  /** The file of one record, refusing ids that would leave the directory. */
  filePath(id: string, extension = 'json'): string {
    return resolveRegistryFile(this.directory(), id, extension);
  }

  /** The ids on disk; a directory that cannot be read lists as empty. */
  async ids(): Promise<string[]> {
    try {
      const files = await fs.promises.readdir(this.directory());
      return files.filter((file) => file.endsWith('.json')).map((file) => file.replace(/\.json$/, ''));
    } catch (error) {
      console.error(`Error listing ${this.label} files:`, error);
      return [];
    }
  }

  /** One record, or null when there is no file for it. */
  async load(id: string): Promise<T | null> {
    try {
      const content = await fs.promises.readFile(this.filePath(id), 'utf-8');
      return JSON.parse(content) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(`Failed to load ${this.label} for '${id}': ${messageOf(error)}`);
    }
  }

  /** Every record that loads; one that does not is skipped with a warning. */
  async list(): Promise<T[]> {
    const records: T[] = [];
    for (const id of await this.ids()) {
      try {
        const record = await this.load(id);
        if (record) records.push(record);
      } catch (error) {
        console.warn(`Failed to load ${this.label} '${id}':`, error);
      }
    }
    return records;
  }

  async save(id: string, record: T): Promise<void> {
    try {
      await writePrivateFile(this.filePath(id), JSON.stringify(record, null, 2));
    } catch (error) {
      throw new Error(`Failed to save ${this.label} for '${id}': ${messageOf(error)}`);
    }
  }

  /** True when a file was removed, false when there was none. */
  async delete(id: string): Promise<boolean> {
    try {
      await fs.promises.unlink(this.filePath(id));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw new Error(`Failed to delete ${this.label} for '${id}': ${messageOf(error)}`);
    }
  }
}
