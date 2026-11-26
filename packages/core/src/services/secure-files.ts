import * as fs from 'fs';
import * as path from 'path';

import { writeFileAtomic, writeFileAtomicSync } from '../lib/atomic-write.js';

const FILE_STEM = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EXTENSION = /^[A-Za-z0-9]+$/;

/** Ids of connections and personas: what a registry file name allows, without dots. */
const CONFIG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Whether `id` can name a connection or persona (and so its registry file). */
export function isConfigId(id: string): boolean {
  return CONFIG_ID.test(id);
}

/** Resolve a registry id to one direct child file, rejecting traversal and nested paths. */
export function resolveRegistryFile(
  directory: string,
  id: string,
  extension = 'json',
): string {
  if (!FILE_STEM.test(id) || id === '.' || id === '..') {
    throw new Error(`Invalid registry id '${id}'. Use letters, digits, dots, underscores, or hyphens.`);
  }
  if (!EXTENSION.test(extension)) throw new Error(`Invalid file extension '${extension}'.`);
  return path.join(path.resolve(directory), `${id}.${extension}`);
}

/** Resolve an existing filename directly below a directory. */
export function resolveContainedFilename(directory: string, filename: string): string {
  if (!filename || filename === '.' || filename === '..' || path.basename(filename) !== filename) {
    throw new Error(`Invalid filename '${filename}'. Nested paths are not allowed.`);
  }
  return path.join(path.resolve(directory), filename);
}

/** Create (and repair permissions on) a directory containing private user data. */
export function ensurePrivateDirectory(directory: string): string {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      if ((fs.statSync(directory).mode & 0o777) !== 0o700) fs.chmodSync(directory, 0o700);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EROFS' && code !== 'EPERM') throw error;
    }
  }
  return directory;
}

/**
 * Write a private (0600) UTF-8 file atomically: a crash or a full disk
 * leaves the previous file whole, never an empty or half-written one.
 */
export async function writePrivateFile(file: string, content: string): Promise<void> {
  await writeFileAtomic(file, content, { mode: 0o600 });
}

export function writePrivateFileSync(file: string, content: string): void {
  writeFileAtomicSync(file, content, { mode: 0o600 });
}
