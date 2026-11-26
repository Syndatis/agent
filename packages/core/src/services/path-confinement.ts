import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/**
 * `child` is `root` or inside it, by path alone. A child whose first
 * segment merely starts with two dots (`..cache`) is inside.
 */
export function isWithin(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export interface SymlinkCheckOptions {
  /** Leave the last component unchecked (removing a link removes the link, not its target). */
  skipLast?: boolean;
  /** Error when `target` is outside `root`. */
  outside?: string;
  /** Error when a component is a symlink. */
  symlink?: string;
}

/**
 * Refuse `target` when it leaves `root`, or when any existing component
 * between them is a symlink; components that do not exist yet pass.
 */
export async function rejectSymlinksBelow(root: string, target: string, options: SymlinkCheckOptions = {}): Promise<void> {
  if (!isWithin(root, target)) throw new Error(options.outside ?? 'Path leaves its folder.');
  const parts = path.relative(root, target).split(path.sep).filter(Boolean);
  if (options.skipLast) parts.pop();
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (stat?.isSymbolicLink()) throw new Error(options.symlink ?? 'Symlinks are not allowed here.');
  }
}

export interface InsideRootMessages {
  /** Error when `requested` lies outside the root by path alone. */
  outside: string;
  /** Error when its nearest existing ancestor leads outside through a symlink. */
  symlink: string;
}

/**
 * `requested` resolved against `root` (itself resolved through symlinks when
 * it exists), refused when it lies outside it by path, or when its nearest
 * existing ancestor does once symlinks are followed: a lexical check alone
 * can be escaped through a link inside the root. Synchronous, for tools
 * that resolve a path before every read.
 */
export function resolveInsideRoot(rootDir: string, requested: string, messages: InsideRootMessages): string {
  const configured = path.resolve(rootDir);
  const root = fsSync.existsSync(configured) ? fsSync.realpathSync(configured) : configured;
  const candidate = path.resolve(root, requested);
  if (!isWithin(root, candidate)) throw new Error(messages.outside);
  let ancestor = candidate;
  while (!fsSync.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (fsSync.existsSync(ancestor) && !isWithin(root, fsSync.realpathSync(ancestor))) throw new Error(messages.symlink);
  return candidate;
}
