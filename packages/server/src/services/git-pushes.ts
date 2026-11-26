/**
 * Pushes made from the checkouts the user's sessions work in, read from git's
 * own record of them: every `git push` updates the remote-tracking ref it
 * pushed and logs it as "update by push" in that ref's reflog
 * (`<common dir>/logs/refs/remotes/<remote>/<branch>`). Worktrees share the
 * common dir, so a repository is read once however many checkouts it has.
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export interface GitPush {
  /** The repository's common git dir. */
  repo: string;
  /** When, in epoch milliseconds. */
  at: number;
  remote: string;
  branch: string;
  /** What the branch was pushed to; empty when the push deleted it. */
  sha: string;
  deleted: boolean;
  subject?: string;
}

const ZERO = /^0+$/;
const REFLOG_LINE = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) .*? (\d+) [+-]\d{4}\t(.*)$/;

/** How long a directory's repository, and a repository's pushes, are remembered. */
const CACHE_MS = 60_000;

const commonDirs = new Map<string, { at: number; dir: string | undefined }>();
const pushCache = new Map<string, { at: number; since: number; pushes: GitPush[] }>();
const subjects = new Map<string, string>();

/** The common git dir of the checkout `dir` is in (a worktree's is its main repository's), if any. */
export async function gitCommonDir(dir: string, now = Date.now()): Promise<string | undefined> {
  const cached = commonDirs.get(dir);
  if (cached && now - cached.at < CACHE_MS) return cached.dir;
  const found = await findCommonDir(dir);
  commonDirs.set(dir, { at: now, dir: found });
  return found;
}

async function findCommonDir(dir: string): Promise<string | undefined> {
  let current = path.resolve(dir);
  for (;;) {
    const dotGit = path.join(current, '.git');
    const stat = await fs.stat(dotGit).catch(() => undefined);
    if (stat?.isDirectory()) return dotGit;
    if (stat?.isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(dotGit, 'utf8').catch(() => ''))?.[1]?.trim();
      if (!pointer) return undefined;
      const gitDir = path.resolve(current, pointer);
      const common = (await fs.readFile(path.join(gitDir, 'commondir'), 'utf8').catch(() => '')).trim();
      return common ? path.resolve(gitDir, common) : gitDir;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Parse one remote-tracking reflog: the pushes in it since `since`. */
export function parsePushReflog(text: string, repo: string, ref: string, since: number): GitPush[] {
  const [remote, ...branch] = ref.split('/');
  const out: GitPush[] = [];
  for (const line of text.split('\n')) {
    const match = REFLOG_LINE.exec(line);
    if (!match || !match[4].startsWith('update by push')) continue;
    const at = Number(match[3]) * 1000;
    if (at < since) continue;
    const deleted = ZERO.test(match[2]);
    out.push({ repo, at, remote, branch: branch.join('/'), sha: deleted ? '' : match[2], deleted });
  }
  return out;
}

async function reflogFiles(root: string, prefix = ''): Promise<Array<{ file: string; ref: string }>> {
  const entries = await fs.readdir(path.join(root, prefix), { withFileTypes: true }).catch(() => []);
  const out: Array<{ file: string; ref: string }> = [];
  for (const entry of entries) {
    const ref = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...await reflogFiles(root, ref));
    else if (entry.isFile()) out.push({ file: path.join(root, ref), ref });
  }
  return out;
}

/** Commit subjects for these shas, from one `git log` (missing objects are skipped). */
async function readSubjects(repo: string, shas: string[]): Promise<void> {
  const missing = shas.filter((sha) => sha && !subjects.has(sha));
  if (missing.length === 0) return;
  const output = await new Promise<string>((resolve) => {
    execFile(
      'git',
      ['--git-dir', repo, 'log', '--no-walk=unsorted', '--ignore-missing', '--format=%H%x09%s', ...missing],
      { timeout: 5_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => resolve(error ? '' : stdout),
    );
  });
  for (const line of output.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab > 0) subjects.set(line.slice(0, tab), line.slice(tab + 1));
  }
}

/** The pushes recorded in a repository since `since`, oldest first, with their commit subjects. */
export async function readPushes(repo: string, since: number, now = Date.now()): Promise<GitPush[]> {
  const cached = pushCache.get(repo);
  if (cached && now - cached.at < CACHE_MS && cached.since <= since) return cached.pushes.filter((p) => p.at >= since);
  const root = path.join(repo, 'logs', 'refs', 'remotes');
  const pushes: GitPush[] = [];
  for (const { file, ref } of await reflogFiles(root)) {
    const stat = await fs.stat(file).catch(() => undefined);
    // A reflog not written since `since` has nothing newer in it.
    if (!stat || stat.mtimeMs < since) continue;
    pushes.push(...parsePushReflog(await fs.readFile(file, 'utf8').catch(() => ''), repo, ref, since));
  }
  pushes.sort((a, b) => a.at - b.at);
  await readSubjects(repo, pushes.map((p) => p.sha));
  for (const push of pushes) push.subject = subjects.get(push.sha);
  pushCache.set(repo, { at: now, since, pushes });
  return pushes;
}

/** Forget what was read. @internal For tests only. */
export function resetGitPushCache(): void {
  commonDirs.clear();
  pushCache.clear();
  subjects.clear();
}
