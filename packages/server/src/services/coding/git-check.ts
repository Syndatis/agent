import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function hasGitMarker(directory: string): Promise<boolean> {
  const ceilings = new Set((process.env.GIT_CEILING_DIRECTORIES ?? '').split(delimiter).filter(Boolean).map((p) => resolve(p)));
  for (let current = resolve(directory);;) {
    try {
      await lstat(join(current, '.git'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
    const parent = dirname(current);
    if (parent === current || ceilings.has(parent)) return false;
    current = parent;
  }
}

export async function codexSkipGitCheckReason(directory: string, override?: boolean): Promise<string | undefined> {
  if (override === true) return 'the session operator enabled skipGitRepoCheck';
  if (process.env.SYNDATIS_CODEX_SKIP_GIT_CHECK === '1') return 'SYNDATIS_CODEX_SKIP_GIT_CHECK=1';
  try {
    // Both true (work tree) and false (bare repository) retain the check.
    await exec('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: directory, timeout: 2_000, maxBuffer: 16_384, env: { ...process.env, LC_ALL: 'C' },
    });
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (failure.code === 'ENOENT') return undefined;
    if (!await hasGitMarker(directory) && /fatal: not a git repository\b/i.test(failure.stderr ?? '')) {
      return 'the working directory is not inside a Git repository';
    }
  }
  return undefined;
}
