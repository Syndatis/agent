import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { codexSkipGitCheckReason } from '../../../../src/services/coding/git-check.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codex-git-check-'));
  vi.stubEnv('GIT_CEILING_DIRECTORIES', dir);
  vi.stubEnv('SYNDATIS_CODEX_SKIP_GIT_CHECK', '');
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

function folder(name: string): string {
  const path = join(dir, name);
  mkdirSync(path, { recursive: true });
  return path;
}
function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}
function failingGit(stderr: string): void {
  const bin = folder('bin');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' '${stderr}' >&2\nexit 128\n`, { mode: 0o700 });
  vi.stubEnv('PATH', bin);
}

test('skips a plain directory, including one with a repository only in a child', async () => {
  const plain = folder('plain');
  expect(await codexSkipGitCheckReason(plain)).toContain('not inside');
  git(plain, 'init', 'child');
  expect(await codexSkipGitCheckReason(plain)).toContain('not inside');
  expect(await codexSkipGitCheckReason(join(plain, 'child'))).toBeUndefined();
});

test('retains the check in a repository and its nested directories', async () => {
  const repo = folder('repo');
  git(repo, 'init');
  expect(await codexSkipGitCheckReason(repo)).toBeUndefined();
  expect(await codexSkipGitCheckReason(folder('repo/nested'))).toBeUndefined();
});

test('retains the check in a worktree with a .git file', async () => {
  const repo = folder('repo');
  git(repo, 'init');
  const worktree = join(dir, 'worktree');
  git(repo, 'worktree', 'add', '--orphan', worktree);
  expect(await codexSkipGitCheckReason(worktree)).toBeUndefined();
});

test('retains the check in a bare repository', async () => {
  const repo = folder('bare');
  git(repo, 'init', '--bare');
  expect(await codexSkipGitCheckReason(repo)).toBeUndefined();
});

test('does not guess when git is missing, but honors explicit overrides', async () => {
  const plain = folder('plain');
  vi.stubEnv('PATH', folder('empty-bin'));
  expect(await codexSkipGitCheckReason(plain)).toBeUndefined();
  expect(await codexSkipGitCheckReason(plain, true)).toContain('session operator');
  vi.stubEnv('SYNDATIS_CODEX_SKIP_GIT_CHECK', '1');
  expect(await codexSkipGitCheckReason(plain)).toBe('SYNDATIS_CODEX_SKIP_GIT_CHECK=1');
});

test('operator overrides apply to real repositories; false and values other than 1 still detect', async () => {
  const repo = folder('repo');
  git(repo, 'init');
  expect(await codexSkipGitCheckReason(repo, true)).toContain('session operator');
  vi.stubEnv('SYNDATIS_CODEX_SKIP_GIT_CHECK', '1');
  expect(await codexSkipGitCheckReason(repo)).toContain('SYNDATIS_CODEX');
  vi.stubEnv('SYNDATIS_CODEX_SKIP_GIT_CHECK', 'true');
  expect(await codexSkipGitCheckReason(repo, false)).toBeUndefined();
  expect(await codexSkipGitCheckReason(folder('plain'), false)).toContain('not inside');
});

test('keeps the check on safe.directory or unrecognized failures, even without a visible marker', async () => {
  failingGit('fatal: detected dubious ownership in repository');
  expect(await codexSkipGitCheckReason(folder('plain'))).toBeUndefined();
  failingGit('fatal: permission denied');
  expect(await codexSkipGitCheckReason(join(dir, 'plain'))).toBeUndefined();
});

test.each(['directory', 'file'])('marker fallback retains the check for a .git %s in a parent', async (kind) => {
  const repo = folder('repo');
  if (kind === 'directory') mkdirSync(join(repo, '.git'));
  else writeFileSync(join(repo, '.git'), 'gitdir: unavailable');
  failingGit('fatal: not a git repository');
  expect(await codexSkipGitCheckReason(folder('repo/nested'))).toBeUndefined();
});
