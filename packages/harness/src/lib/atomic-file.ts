/**
 * Atomic File Writes
 *
 * Helpers for tools that read a JSON store, change it and write it back.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { writeFileAtomic as writeCoreFileAtomic } from '@syndatis-agent/core/lib/atomic-write';

const fileLocks = new Map<string, Promise<unknown>>();

/**
 * Run `fn` once every earlier call for the same path has settled.
 *
 * Serialises read-modify-write within this process only; another process
 * writing the same file can still overwrite an update.
 *
 * @param file - Path of the file the callback reads and writes
 * @param fn - Work to run while holding the path
 * @returns The callback's result
 */
export function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(file);
  const run = (fileLocks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  fileLocks.set(key, tail);
  void tail.then(() => {
    if (fileLocks.get(key) === tail) fileLocks.delete(key);
  });
  return run;
}

/**
 * Replace a file's contents so a reader sees the old or the new version,
 * never a mix (core's `writeFileAtomic`), creating its folder first.
 *
 * @param file - Path of the file to write
 * @param data - New contents
 */
export async function writeFileAtomic(file: string, data: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeCoreFileAtomic(file, data);
}
