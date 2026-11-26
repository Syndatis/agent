import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The pnpm workspace this server runs from: the nearest directory above `start` holding pnpm-workspace.yaml. */
export function workspaceRoot(start = process.cwd()): string {
  let current = start;
  while (!existsSync(join(current, 'pnpm-workspace.yaml'))) {
    const parent = dirname(current);
    if (parent === current) throw new Error(`No pnpm workspace (pnpm-workspace.yaml) above ${start}.`);
    current = parent;
  }
  return current;
}

/**
 * packages/server: the nearest directory above this module holding a
 * package.json. The same from `src/server/` under tsx and from
 * `dist/src/server/`, and whatever the working directory.
 */
export function serverPackageDir(start = dirname(fileURLToPath(import.meta.url))): string {
  let current = start;
  while (!existsSync(join(current, 'package.json'))) {
    const parent = dirname(current);
    if (parent === current) throw new Error(`No package.json above ${start}.`);
    current = parent;
  }
  return current;
}
