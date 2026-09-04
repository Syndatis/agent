import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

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
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, content, 'utf8');
    fs.renameSync(temporary, target);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // A successful rename removes the temporary path; failures are best-effort cleanup.
    }
  }
}
