import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface AtomicWriteOptions {
  /**
   * Mode of the written file. Without one, a file that already exists keeps
   * its mode, and a new one gets the default (0o666 less the umask).
   */
  mode?: number;
  /** Encoding of string data (default utf-8). */
  encoding?: BufferEncoding;
  /** Flush the data to disk before the rename (default true). */
  fsync?: boolean;
  /**
   * Write through a symlink to its target (default true). False replaces
   * whatever is at the path itself, for folders that must hold no links.
   */
  followSymlinks?: boolean;
}

const TEMP_NAME = /^\..+\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

/** A file name a write in progress uses, for listings that must leave half-written files out. */
export function isAtomicWriteTemp(name: string): boolean {
  return TEMP_NAME.test(name);
}

/** Errors a chmod raises on filesystems that keep no Unix modes (exFAT, some network mounts). */
const CHMOD_UNSUPPORTED = new Set(['EPERM', 'EROFS', 'ENOTSUP', 'ENOSYS', 'EINVAL']);

/** Pending writes per target, so overlapping saves of one file land in call order. */
const chains = new Map<string, Promise<void>>();

/**
 * Replace `file` with `data` in one step: the data goes to a temp file of
 * its own beside the target (unique name, opened `wx`), is flushed and
 * renamed over it. A crash, a full disk or a concurrent writer leaves the
 * previous file whole. Writes to one path are queued, so the last call
 * wins. Through a symlink, the link's target is replaced, not the link.
 */
export function writeFileAtomic(
  file: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const key = path.resolve(file);
  const previous = chains.get(key) ?? Promise.resolve();
  const run = previous.then(() => writeOnce(key, data, options));
  const settled = run.catch(() => undefined);
  chains.set(key, settled);
  void settled.then(() => {
    if (chains.get(key) === settled) chains.delete(key);
  });
  return run;
}

/** The synchronous `writeFileAtomic` (no queue: sync writes cannot overlap). */
export function writeFileAtomicSync(
  file: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): void {
  const resolved = path.resolve(file);
  const target = options.followSymlinks === false ? resolved : realTargetSync(resolved);
  const mode = options.mode ?? existingModeSync(target);
  const tmp = tempNameFor(target);
  try {
    const fd = fs.openSync(tmp, 'wx', mode ?? 0o666);
    try {
      if (mode !== undefined) chmodQuietlySync(fd, mode);
      if (typeof data === 'string') fs.writeFileSync(fd, data, { encoding: options.encoding ?? 'utf-8' });
      else fs.writeFileSync(fd, data);
      if (options.fsync !== false) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

async function writeOnce(file: string, data: string | Uint8Array, options: AtomicWriteOptions): Promise<void> {
  const target = options.followSymlinks === false ? file : await fs.promises.realpath(file).catch(() => file);
  const mode = options.mode ?? (await fs.promises.lstat(target).then((s) => (s.isFile() ? s.mode & 0o7777 : undefined), () => undefined));
  const tmp = tempNameFor(target);
  try {
    const handle = await fs.promises.open(tmp, 'wx', mode ?? 0o666);
    try {
      if (mode !== undefined) {
        await handle.chmod(mode).catch((error: NodeJS.ErrnoException) => {
          if (!CHMOD_UNSUPPORTED.has(error.code ?? '')) throw error;
        });
      }
      if (typeof data === 'string') await handle.writeFile(data, { encoding: options.encoding ?? 'utf-8' });
      else await handle.writeFile(data);
      if (options.fsync !== false) await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.promises.rename(tmp, target);
  } catch (error) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function tempNameFor(target: string): string {
  return path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
}

function realTargetSync(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

function existingModeSync(target: string): number | undefined {
  try {
    const stat = fs.lstatSync(target);
    return stat.isFile() ? stat.mode & 0o7777 : undefined;
  } catch {
    return undefined;
  }
}

function chmodQuietlySync(fd: number, mode: number): void {
  try {
    fs.fchmodSync(fd, mode);
  } catch (error) {
    if (!CHMOD_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}
