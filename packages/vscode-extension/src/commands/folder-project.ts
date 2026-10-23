/**
 * The project this editor's folder belongs to: the one project whose default
 * directory IS the open folder. Exactly one, or none — when two projects share
 * a checkout the folder says nothing about which is meant, so the user picks.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';

import type { ProjectWithTasks } from '../api/types';

/** A directory as a comparable key: resolved, symlinks followed, no trailing separator. */
export function canonicalDirectory(dir: string, realpath: (p: string) => string = realpathSync.native): string {
  const resolved = path.resolve(dir.trim());
  let real = resolved;
  try {
    real = realpath(resolved);
  } catch {
    // A directory that does not exist here (another machine's path) still compares by its name.
  }
  return real.length > 1 ? real.replace(/[\\/]+$/, '') : real;
}

export function projectForFolders(
  projects: ProjectWithTasks[],
  folders: string[],
  canonical: (dir: string) => string = canonicalDirectory,
): ProjectWithTasks | undefined {
  const open = new Set(folders.filter((f) => f.trim()).map(canonical));
  if (open.size === 0) return undefined;
  const matches = projects.filter((p) => !p.archived && p.defaultDirectory?.trim() && open.has(canonical(p.defaultDirectory)));
  return matches.length === 1 ? matches[0] : undefined;
}
