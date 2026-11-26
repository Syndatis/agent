import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Run `fn` with a new private directory of its own under the system temp
 * directory (created 0700 by `mkdtemp`), removed afterwards however `fn`
 * ends. Two calls never share a file, and nothing planted in the temp
 * directory beforehand is followed.
 */
export async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(path.join(os.tmpdir(), `${prefix.replace(/[^\w.-]/g, '_')}-`));
    try {
        return await fn(dir);
    } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}
