import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { workflowCanWrite } from '../../src/agents/write-capability.js';
import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import { createGitReadPlugin } from '../../src/plugins/builtin/git-read/index.js';
import { allowedInReadOnlyRun } from '../../src/plugins/builtin/read-only.js';

type ToolResult = { ok: boolean; error?: string; [key: string]: unknown };

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const tool = createGitReadPlugin().tools.find((t) => t.name === name)!;
  const res = await tool.executor(args);
  return JSON.parse(typeof res === 'string' ? res : res.content) as ToolResult;
}

describe('git-read plugin', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'git-read-plugin-'));
    git(root, ['init']);
    await fs.writeFile(path.join(root, 'a.txt'), 'line 1\nline 2\n');
    await fs.writeFile(path.join(root, 'b.txt'), 'unchanged\n');
    git(root, ['add', '.']);
    git(root, ['commit', '-m', 'initial commit']);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  test('all tools are readOnly and git:read does not mark a workflow writable', async () => {
    const plugin = createGitReadPlugin();
    expect(plugin.abilities['git:read']).toEqual(['git_status', 'git_diff', 'git_log']);
    for (const tool of plugin.tools) {
      expect(tool.readOnly).toBe(true);
      expect(allowedInReadOnlyRun(tool)).toBe(true);
    }
    expect(await workflowCanWrite({ states: [{ name: 'inspect', abilities: ['git:read', 'file:read', 'file:search'] }] })).toBe(false);
  });

  test('git_status, git_diff, and git_log inspect working tree, staged changes, and history', async () => {
    await fs.writeFile(path.join(root, 'a.txt'), 'line 1\nline 2 modified\n');
    await fs.writeFile(path.join(root, 'c.txt'), 'new file\n');

    await runWithWorkingDirectory(root, async () => {
      const status = await call('git_status');
      expect(status.ok).toBe(true);
      expect(status.changed_count).toBe(2);
      expect(String(status.output)).toContain(' M a.txt');
      expect(String(status.output)).toContain('?? c.txt');

      const stat = await call('git_diff', { stat_only: true });
      expect(stat.ok).toBe(true);
      expect(String(stat.diff)).toContain('a.txt');

      const diff = await call('git_diff', { paths: ['a.txt'] });
      expect(diff.ok).toBe(true);
      expect(String(diff.diff)).toContain('+line 2 modified');

      git(root, ['add', 'a.txt']);
      const staged = await call('git_diff', { staged: true });
      expect(staged.ok).toBe(true);
      expect(String(staged.diff)).toContain('+line 2 modified');

      const log = await call('git_log', { max_count: 5, stat: true });
      expect(log.ok).toBe(true);
      expect(String(log.log)).toContain('initial commit');
      expect(String(log.log)).toContain('a.txt');
    });
  });

  test('rejects option-like refs and paths outside the working directory', async () => {
    await runWithWorkingDirectory(root, async () => {
      const badRef = await call('git_diff', { ref: '--output=/tmp/pwn' });
      expect(badRef.ok).toBe(false);
      expect(badRef.error).toMatch(/must not start with "-"/);

      const badLogRef = await call('git_log', { ref: '--exec=sh' });
      expect(badLogRef.ok).toBe(false);

      const escaped = await call('git_diff', { paths: ['../outside.txt'] });
      expect(escaped.ok).toBe(false);
      expect(escaped.error).toMatch(/outside the project working directory/);
    });
  });
});
