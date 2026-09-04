import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as path from 'path';

const FILE_STEM = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EXTENSION = /^[A-Za-z0-9]+$/;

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

/** Write a private UTF-8 file and repair permissions when it already existed. */
export async function writePrivateFile(file: string, content: string): Promise<void> {
  await fsPromises.writeFile(file, content, { encoding: 'utf-8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      await fsPromises.chmod(file, 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EROFS' && code !== 'EPERM') throw error;
    }
  }
}

export function writePrivateFileSync(file: string, content: string): void {
  fs.writeFileSync(file, content, { encoding: 'utf-8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(file, 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EROFS' && code !== 'EPERM') throw error;
    }
  }
}
