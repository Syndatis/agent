/**
 * Cross-process locks as files created exclusively (`wx`): of two processes
 * creating one at once, exactly one succeeds. A lock whose holder is gone is
 * taken over; telling that apart is the caller's rule.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface LockHolder {
  pid: number;
}

/**
 * Take the lock at `file`, writing `holder` into it. When a lock is already
 * there, it is taken over if it is this process's own, unreadable, or
 * `isStale` says its holder is gone; otherwise the holder is returned.
 */
export function takeLockFile<T extends LockHolder>(
  file: string,
  holder: T,
  isStale: (existing: T) => boolean,
): { taken: true } | { taken: false; holder?: T } {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = `${JSON.stringify(holder)}\n`;
  let existing: T | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
      return { taken: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    existing = readLockFile<T>(file);
    if (existing && existing.pid !== process.pid && !isStale(existing)) return { taken: false, holder: existing };
    fs.rmSync(file, { force: true });
  }
  // Another process took it between our removal and our create.
  return { taken: false, holder: readLockFile<T>(file) };
}

/** Remove the lock if `owns` says the one on file is ours. */
export function releaseLockFile<T extends LockHolder>(file: string, owns: (existing: T) => boolean): void {
  const existing = readLockFile<T>(file);
  if (existing && owns(existing)) fs.rmSync(file, { force: true });
}

export function readLockFile<T extends LockHolder>(file: string): T | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as T;
    return parsed && typeof parsed.pid === 'number' ? parsed : undefined;
  } catch {
    // Gone, or a write cut short: treated as free.
    return undefined;
  }
}

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists, it is just not ours to signal.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
