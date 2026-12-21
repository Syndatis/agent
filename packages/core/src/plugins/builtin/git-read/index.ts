/**
 * `git-read` — read-only git inspection tools (`git_status`, `git_diff`, `git_log`).
 *
 * Gives read-only personas and workflows (such as `Reviewer` and
 * `adversarial-review`) direct access to working-tree diffs, status and commit
 * history without granting `shell:exec`. Every command runs `git` directly
 * without a shell, disables external diff/textconv helpers, confines path
 * filters to the working directory, and rejects option-like refs.
 */
import * as path from 'path';

import type { Tool } from '../../../classes/LLMExecutor.js';
import { runCommand } from '../../../lib/run-command.js';
import { getToolAbortSignal, toolAbortReason } from '../../../lib/tool-abort.js';
import { getEffectiveWorkingDirectory } from '../../../lib/working-directory.js';
import { resolveInsideRoot } from '../../../services/path-confinement.js';
import type { NativePlugin } from '../../types.js';
import { toolFailure as fail, toolSuccess as succeed } from '../tool-response.js';

const GIT_TIMEOUT_MS = 30_000;
const MAX_REF_LENGTH = 200;

function safeGitRef(raw: unknown): string | { error: string } | undefined {
  if (raw === undefined || raw === null) return undefined;
  const ref = String(raw).trim();
  if (!ref) return undefined;
  if (ref.length > MAX_REF_LENGTH) return { error: `Git ref is too long (max ${MAX_REF_LENGTH} chars).` };
  if (ref.startsWith('-')) return { error: `Git ref must not start with "-": ${ref}` };
  if (/[\s\0\x00-\x1f\x7f]/.test(ref)) return { error: `Git ref contains invalid characters: ${ref}` };
  return ref;
}

function resolveGitPaths(cwd: string, raw: unknown): string[] | { error: string } {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : null;
  if (!items) return { error: '`paths` must be a string or array of strings.' };
  const resolved: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string' || !item.trim()) continue;
    try {
      const abs = resolveInsideRoot(cwd, item.trim(), {
        outside: `Path is outside the project working directory: ${item}`,
        symlink: `Path escapes the project working directory through a symlink: ${item}`,
      });
      const rel = path.relative(cwd, abs);
      resolved.push(rel || '.');
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  return resolved;
}

async function execGit(args: string[]): Promise<{ ok: true; cwd: string; stdout: string; truncated: boolean } | { ok: false; error: string }> {
  const cwd = getEffectiveWorkingDirectory();
  const signal = getToolAbortSignal();
  if (signal?.aborted) {
    return { ok: false, error: `Git command interrupted: ${toolAbortReason(signal) ?? 'aborted'}` };
  }
  const result = await runCommand({
    command: 'git',
    args: ['--no-pager', ...args],
    shell: false,
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
    signal,
  });
  if (result.spawnError !== undefined) return { ok: false, error: `Could not run git: ${result.spawnError}` };
  if (result.stoppedBy === 'interrupt') return { ok: false, error: 'Git command was interrupted.' };
  if (result.stoppedBy === 'timeout') return { ok: false, error: 'Git command timed out.' };
  if (result.exitCode !== 0) {
    const msg = result.stderr.text.trim() || result.stdout.text.trim() || `git exited with code ${result.exitCode}`;
    return { ok: false, error: msg };
  }
  return { ok: true, cwd, stdout: result.stdout.text, truncated: result.stdout.truncated };
}

function createGitStatusTool(): Tool {
  return {
    name: 'git_status',
    readOnly: true,
    description:
      'Show git branch and working-tree status (modified, added, deleted, untracked files) in porcelain format. Read-only.',
    parameters: [
      {
        name: 'paths',
        type: 'array',
        items: { type: 'string' },
        description: 'Optional working-directory-relative paths to limit status output.',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>) => {
      const cwd = getEffectiveWorkingDirectory();
      const paths = resolveGitPaths(cwd, args.paths);
      if (!Array.isArray(paths)) return fail(paths.error);
      const gitArgs = ['status', '--porcelain=v1', '-b', ...(paths.length ? ['--', ...paths] : [])];
      const res = await execGit(gitArgs);
      if (!res.ok) return fail(res.error);
      const lines = res.stdout.split('\n').filter((line) => line.length > 0);
      const branch = lines[0]?.startsWith('## ') ? lines[0].slice(3) : undefined;
      const entries = branch ? lines.slice(1) : lines;
      return succeed({
        cwd: res.cwd,
        ...(branch ? { branch } : {}),
        changed_count: entries.length,
        truncated: res.truncated,
        output: res.stdout,
      });
    },
  };
}

function createGitDiffTool(): Tool {
  return {
    name: 'git_diff',
    readOnly: true,
    description:
      'Inspect git diffs in the working directory (unstaged, staged, or against a ref/range). ' +
      'Use `stat_only: true` first on large diffs to list changed files and line counts, then scope `paths` to inspect specific files. Read-only.',
    parameters: [
      {
        name: 'ref',
        type: 'string',
        description: 'Optional commit, branch or range (e.g. "HEAD", "main..HEAD", "HEAD~1"). Omit for unstaged working-tree changes.',
        required: false,
      },
      {
        name: 'staged',
        type: 'boolean',
        description: 'Inspect staged (--cached) changes instead of unstaged changes (default false).',
        required: false,
      },
      {
        name: 'stat_only',
        type: 'boolean',
        description: 'Return only the --stat summary of changed files and line counts (default false).',
        required: false,
      },
      {
        name: 'paths',
        type: 'array',
        items: { type: 'string' },
        description: 'Optional working-directory-relative file or directory paths to diff.',
        required: false,
      },
      {
        name: 'context_lines',
        type: 'number',
        description: 'Lines of unified diff context (0-20, default 3).',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>) => {
      const cwd = getEffectiveWorkingDirectory();
      const ref = safeGitRef(args.ref);
      if (ref && typeof ref !== 'string') return fail(ref.error);
      const paths = resolveGitPaths(cwd, args.paths);
      if (!Array.isArray(paths)) return fail(paths.error);
      const staged = args.staged === true;
      const statOnly = args.stat_only === true;
      const contextLines =
        typeof args.context_lines === 'number' && Number.isFinite(args.context_lines)
          ? Math.max(0, Math.min(20, Math.floor(args.context_lines)))
          : undefined;
      const gitArgs = ['diff', '--no-ext-diff', '--no-textconv'];
      if (staged) gitArgs.push('--cached');
      if (statOnly) gitArgs.push('--stat');
      else if (contextLines !== undefined) gitArgs.push(`-U${contextLines}`);
      if (ref) gitArgs.push(ref);
      if (paths.length) gitArgs.push('--', ...paths);
      const res = await execGit(gitArgs);
      if (!res.ok) return fail(res.error);
      return succeed({
        cwd: res.cwd,
        ...(ref ? { ref } : {}),
        staged,
        stat_only: statOnly,
        truncated: res.truncated,
        diff: res.stdout,
      });
    },
  };
}

function createGitLogTool(): Tool {
  return {
    name: 'git_log',
    readOnly: true,
    description: 'Show recent git commits in the working directory, optionally scoped to a ref/range or file paths. Read-only.',
    parameters: [
      {
        name: 'ref',
        type: 'string',
        description: 'Optional commit, branch or range (e.g. "HEAD", "main..HEAD").',
        required: false,
      },
      {
        name: 'max_count',
        type: 'number',
        description: 'Maximum commits to return (default 20, cap 200).',
        required: false,
      },
      {
        name: 'stat',
        type: 'boolean',
        description: 'Include per-commit changed-file stats (default false).',
        required: false,
      },
      {
        name: 'paths',
        type: 'array',
        items: { type: 'string' },
        description: 'Optional working-directory-relative paths to filter commit history.',
        required: false,
      },
    ],
    executor: async (args: Record<string, unknown>) => {
      const cwd = getEffectiveWorkingDirectory();
      const ref = safeGitRef(args.ref);
      if (ref && typeof ref !== 'string') return fail(ref.error);
      const paths = resolveGitPaths(cwd, args.paths);
      if (!Array.isArray(paths)) return fail(paths.error);
      const maxCount =
        typeof args.max_count === 'number' && Number.isFinite(args.max_count) && args.max_count > 0
          ? Math.min(200, Math.floor(args.max_count))
          : 20;
      const stat = args.stat === true;
      const gitArgs = ['log', `-n`, String(maxCount), '--format=%h %ad %an %s', '--date=short'];
      if (stat) gitArgs.push('--stat');
      if (ref) gitArgs.push(ref);
      if (paths.length) gitArgs.push('--', ...paths);
      const res = await execGit(gitArgs);
      if (!res.ok) return fail(res.error);
      return succeed({
        cwd: res.cwd,
        ...(ref ? { ref } : {}),
        max_count: maxCount,
        truncated: res.truncated,
        log: res.stdout,
      });
    },
  };
}

export function createGitReadPlugin(): NativePlugin {
  const tools = [createGitStatusTool(), createGitDiffTool(), createGitLogTool()];
  return {
    name: 'git-read',
    version: '0.1.0',
    description:
      'Read-only git inspection tools (git_status, git_diff, git_log). Provides the git:read ability without granting shell execution.',
    abilities: {
      'git:read': ['git_status', 'git_diff', 'git_log'],
    },
    tools,
  };
}
