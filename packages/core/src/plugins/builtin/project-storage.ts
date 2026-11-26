import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomicSync } from '../../lib/atomic-write.js';
import { getExplicitWorkingDirectory } from '../../lib/working-directory.js';

export function requireProjectCwd(pluginName: string): string {
  const cwd = getExplicitWorkingDirectory();
  if (!cwd) {
    throw new Error(
      `${pluginName} requires a project directory (this session has none configured).`,
    );
  }
  return cwd;
}

/** Write a controlled project-relative file without exposing a truncated old value on crash. */
export function atomicWriteProjectFile(cwd: string, relativePath: string, content: string): void {
  const target = path.join(cwd, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeFileAtomicSync(target, content);
}
