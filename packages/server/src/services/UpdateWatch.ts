/**
 * Watches the upstream repository (Syndatis/agent by default) for commits the
 * running server does not have, and on request, or by itself when the user
 * turned that on, updates the checkout, rebuilds and restarts.
 *
 * - Off until the user turns it on (`~/.synagent/updates.json`): a check
 *   reaches the network. The settings are read again on every check.
 *   `SYNDATIS_UPDATE_WATCH_DISABLED=1` turns the schedule off.
 * - "Behind" counts from the commit the server booted on, not from the
 *   checkout's HEAD: a checkout pulled by hand but not restarted still runs
 *   the old code.
 * - An update is a fast-forward of the checkout's branch only, then
 *   `pnpm install --frozen-lockfile`, `pnpm build`, the web bundle when the
 *   server serves one, and the restart checks (ServerRestart). A checkout
 *   with commits the upstream lacks is reported, never merged.
 * - A checkout with workspace packages the repository does not track (a
 *   private extension in `packages/`) has a lockfile that lists them: it is
 *   set aside when the upstream changes it, and the install is not frozen.
 * - An automatic update waits until no session is running; one that failed
 *   is not tried again for the same upstream commit.
 */
import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomic } from '@syndatis-agent/core/lib/atomic-write';
import { FileService } from '@syndatis-agent/core/services';

import { conflict } from '../server/http-error.js';
import { serverPackageDir, workspaceRoot } from '../server/paths.js';

import { RestartError, type CommandResult } from './ServerRestart.js';

export interface UpdateConfig {
  /** Check the repository for new commits every `checkMinutes`. */
  watch: boolean;
  /** Update, rebuild and restart when the check finds new commits and no session is running. */
  autoUpdate: boolean;
  checkMinutes: number;
  /** The repository to follow; the checkout must have a remote pointing at it. */
  repository: string;
  branch: string;
}

export const DEFAULT_UPDATE_CONFIG: UpdateConfig = {
  watch: false,
  autoUpdate: false,
  checkMinutes: 30,
  repository: 'https://github.com/Syndatis/agent',
  branch: 'main',
};

export interface UpdateCommit {
  sha: string;
  subject: string;
  author: string;
  date: string;
}

export interface UpdateRun {
  trigger: 'auto' | 'manual';
  state: 'updating' | 'restarting' | 'done' | 'failed';
  /** What it is doing now, or what failed. */
  step?: string;
  /** The commit the server ran when the update started, and the one it updates to. */
  from: string | null;
  to: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  /** The end of the failed command's output. */
  output?: string;
}

export interface UpdateStatus {
  /** Whether the schedule may run at all (`SYNDATIS_UPDATE_WATCH_DISABLED` unset). */
  enabled: boolean;
  config: UpdateConfig;
  checkedAt?: string;
  /** The checkout the server runs from. */
  root?: string;
  /** The checkout's remote that points at the repository. */
  remote?: string;
  /** The branch the checkout has out (none when detached). */
  checkoutBranch?: string | null;
  /** The commit the server booted on. */
  running: string | null;
  checkout?: string;
  upstream?: string;
  /** Upstream commits the running server does not have. */
  behind: number;
  /** The newest of them (at most 20). */
  commits: UpdateCommit[];
  /** The checkout has commits the upstream lacks and lacks some of its own: no fast-forward. */
  diverged: boolean;
  /** Tracked files changed in the checkout. */
  dirty: boolean;
  /** Workspace packages the repository does not track; with any, the install is not frozen. */
  localPackages?: string[];
  /** Running sessions an automatic update waits for. */
  waitingFor: number;
  update?: UpdateRun;
  /** Why the last check failed. */
  error?: string;
}

export type UpdateConfigPatch = Partial<UpdateConfig>;

/** `output` is the end of stdout and stderr together, for a person; `stdout` alone is what git answers are parsed from. */
export type ProcessResult = CommandResult & { stdout?: string };
export type ProcessRunner = (command: string, args: string[], cwd: string, timeoutMs: number) => Promise<ProcessResult>;

export interface UpdateWatchOptions {
  /** Prepares and then commits a restart (ServerRestart). */
  restart: { prepare(buildCore: boolean): Promise<{ commit(): void; cancel(): void }> };
  /** How many sessions are running now. */
  busy?: () => number;
  root?: string;
  configFile?: string;
  stateFile?: string;
  run?: ProcessRunner;
  scheduled?: boolean;
  now?: () => number;
}

/** The first check waits this long after startup, out of the way of resuming sessions. */
const STARTUP_DELAY_MS = 90_000;
/** How soon a held automatic update looks again whether the sessions have finished. */
const WAITING_RECHECK_MS = 60_000;
const GIT_TIMEOUT_MS = 120_000;
const STEP_TIMEOUT_MS = 30 * 60_000;
const MAX_COMMITS = 20;
const LOCKFILE = 'pnpm-lock.yaml';
const OUTPUT_TAIL = 12_000;
const STDOUT_LIMIT = 1_000_000;

export function updateConfigPath(): string {
  return process.env.SYNDATIS_UPDATES_CONFIG_FILE || path.join(FileService.getSynagentDir(), 'updates.json');
}

/** `patch` applied over `base`, or an error naming the field that is wrong. */
export function validateUpdateConfig(patch: unknown, base: UpdateConfig = DEFAULT_UPDATE_CONFIG): UpdateConfig {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Update settings must be an object.');
  const input = patch as Record<string, unknown>;
  const unknown = Object.keys(input).filter((key) => !(key in DEFAULT_UPDATE_CONFIG));
  if (unknown.length) throw new Error(`Unknown update setting: ${unknown.join(', ')}.`);
  const next = { ...base };
  for (const key of ['watch', 'autoUpdate'] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') throw new Error(`${key} must be true or false.`);
    next[key] = input[key];
  }
  if (input.checkMinutes !== undefined) {
    const minutes = input.checkMinutes;
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 5 || minutes > 1440) throw new Error('checkMinutes must be a whole number from 5 to 1440.');
    next.checkMinutes = minutes;
  }
  if (input.repository !== undefined) {
    if (typeof input.repository !== 'string' || !repositoryKey(input.repository)) throw new Error('repository must be a git URL such as https://github.com/Syndatis/agent.');
    next.repository = input.repository.trim();
  }
  if (input.branch !== undefined) {
    // Refused here rather than by git: the name goes into a refspec.
    if (typeof input.branch !== 'string' || !/^[A-Za-z0-9._/-]{1,200}$/.test(input.branch) || input.branch.includes('..') || input.branch.startsWith('-')) {
      throw new Error('branch must be a plain branch name.');
    }
    next.branch = input.branch;
  }
  return next;
}

export async function loadUpdateConfig(file = updateConfigPath()): Promise<UpdateConfig> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_UPDATE_CONFIG };
    throw err;
  }
  try {
    return validateUpdateConfig(JSON.parse(text));
  } catch (err) {
    // A file the user broke by hand reads as the defaults (watching off) and says why.
    console.warn(`[updates] ${file} is not usable, so updates are off: ${err instanceof Error ? err.message : String(err)}`);
    return { ...DEFAULT_UPDATE_CONFIG };
  }
}

export async function saveUpdateConfig(patch: unknown, file = updateConfigPath()): Promise<UpdateConfig> {
  const next = validateUpdateConfig(patch, await loadUpdateConfig(file));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(next, null, 2) + '\n');
  return next;
}

/**
 * `host/owner/name` of a git URL in any of its forms (https, ssh, scp-like),
 * lower-cased, or `file:<path>` for a local repository; undefined when it is
 * none of those. Two remotes for one repository give the same key.
 */
export function repositoryKey(url: string): string | undefined {
  const trimmed = url.trim();
  const strip = (value: string) => value.replace(/\.git\/?$/i, '').replace(/\/+$/, '');
  if (path.isAbsolute(trimmed)) return `file:${strip(path.normalize(trimmed))}`;
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(trimmed);
  let hostAndPath: string;
  if (scp) hostAndPath = `${scp[1]}/${scp[2]}`;
  else {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'file:') return parsed.pathname ? `file:${strip(path.normalize(decodeURIComponent(parsed.pathname)))}` : undefined;
      if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol) || !parsed.hostname) return undefined;
      hostAndPath = `${parsed.hostname}${parsed.pathname}`;
    } catch {
      return undefined;
    }
  }
  const key = strip(hostAndPath).toLowerCase();
  return /^[^/]+\/.+/.test(key) ? key : undefined;
}

/** Runs a command and keeps the end of its output; never throws. */
export const runProcess: ProcessRunner = (command, args, cwd, timeoutMs) => new Promise((resolve) => {
  let output = '';
  let stdout = '';
  const child = spawn(command, args, {
    cwd, timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'],
    // A fetch that wants credentials fails at once rather than waiting at a prompt nobody sees.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const append = (data: Buffer) => { output = (output + data.toString()).slice(-OUTPUT_TAIL); };
  child.stdout?.on('data', (data: Buffer) => { append(data); if (stdout.length < STDOUT_LIMIT) stdout += data.toString(); });
  child.stderr?.on('data', append);
  child.once('error', (err) => resolve({ exitCode: -1, output: err.message }));
  child.once('close', (code, signal) => resolve({ exitCode: code ?? -1, stdout, output: signal ? `${output}\n[stopped by ${signal}]` : output }));
});

class StepError extends Error {
  constructor(public step: string, message: string, public output?: string) { super(message); }
}

export class UpdateWatch {
  private readonly restart: UpdateWatchOptions['restart'];
  private readonly busy: () => number;
  private readonly configFile: string;
  private readonly stateFile: string;
  private readonly run: ProcessRunner;
  private readonly scheduled: boolean;
  private readonly now: () => number;
  private readonly rootDir?: string;
  private rootError?: string;
  private running: string | null = null;
  private initialized?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private checking?: Promise<UpdateStatus>;
  private last: Omit<UpdateStatus, 'enabled' | 'running' | 'update' | 'waitingFor'> = { config: { ...DEFAULT_UPDATE_CONFIG }, behind: 0, commits: [], diverged: false, dirty: false };
  private waiting = false;
  private job?: UpdateRun;
  /** The upstream commit an automatic update failed for; it is not tried again by itself. */
  private failedFor?: string;

  constructor(options: UpdateWatchOptions) {
    this.restart = options.restart;
    this.busy = options.busy ?? (() => 0);
    this.configFile = options.configFile ?? updateConfigPath();
    this.stateFile = options.stateFile ?? (process.env.SYNDATIS_UPDATE_STATE_FILE || path.join(FileService.getSynagentDir(), 'update-watch.json'));
    this.run = options.run ?? runProcess;
    this.scheduled = options.scheduled ?? process.env.SYNDATIS_UPDATE_WATCH_DISABLED !== '1';
    this.now = options.now ?? Date.now;
    try {
      this.rootDir = options.root ?? workspaceRoot(serverPackageDir());
    } catch (err) {
      this.rootError = err instanceof Error ? err.message : String(err);
    }
  }

  /** Reads the commit the server booted on and the outcome of an update that restarted it. */
  init(): Promise<void> {
    this.initialized ??= (async () => {
      if (this.rootDir) {
        const head = await this.git(['rev-parse', 'HEAD']).catch(() => undefined);
        this.running = head ?? null;
        if (!head) this.rootError = `${this.rootDir} is not a git checkout.`;
      }
      const saved = await this.readState();
      if (saved?.state === 'restarting') {
        const arrived = saved.to === this.running;
        this.job = {
          ...saved, state: arrived ? 'done' : 'failed', finishedAt: new Date(this.now()).toISOString(),
          ...(arrived ? {} : { error: 'The server came back on another commit than the one the update built.' }),
        };
        await this.writeState(this.job);
      } else if (saved) this.job = saved;
    })();
    return this.initialized;
  }

  start(): void {
    if (!this.scheduled || this.timer) return;
    this.stopped = false;
    this.schedule(STARTUP_DELAY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void (async () => {
        const config = await loadUpdateConfig(this.configFile);
        // Automatic updates cannot happen without checking, so they check too.
        if (config.watch || config.autoUpdate) await this.check();
      })()
        .catch((err) => console.warn('[updates] check failed:', err))
        .finally(() => this.schedule(this.waiting ? WAITING_RECHECK_MS : this.last.config.checkMinutes * 60_000));
    }, delay);
    this.timer.unref?.();
  }

  status(): UpdateStatus {
    return {
      ...this.last,
      enabled: this.scheduled,
      running: this.running,
      waitingFor: this.waiting ? this.busy() : 0,
      ...(this.job ? { update: { ...this.job } } : {}),
      ...(this.rootError ? { error: this.rootError } : {}),
    };
  }

  /** The settings as saved, with the status (no fetch). */
  async current(): Promise<UpdateStatus> {
    await this.init();
    this.last.config = await loadUpdateConfig(this.configFile);
    return this.status();
  }

  async saveConfig(patch: unknown): Promise<UpdateStatus> {
    await this.init();
    this.last.config = await saveUpdateConfig(patch, this.configFile);
    return this.status();
  }

  /** Fetch the repository, compare, and start an automatic update when one is due. */
  check(): Promise<UpdateStatus> {
    this.checking ??= this.inspectAndAct().finally(() => { this.checking = undefined; });
    return this.checking;
  }

  /** Update, rebuild and restart now, whatever the sessions are doing. */
  async updateNow(): Promise<UpdateStatus> {
    await this.init();
    if (this.job && (this.job.state === 'updating' || this.job.state === 'restarting')) throw conflict('An update is already under way.');
    const status = await this.check();
    if (this.job && (this.job.state === 'updating' || this.job.state === 'restarting')) return this.status();
    if (status.error) throw conflict(status.error);
    if (status.behind === 0) throw conflict('The server already runs the newest upstream commit.');
    if (status.diverged) throw conflict(divergedMessage(status));
    this.begin('manual');
    return this.status();
  }

  private async inspectAndAct(): Promise<UpdateStatus> {
    await this.init();
    const config = await loadUpdateConfig(this.configFile);
    this.last.config = config;
    try {
      await this.inspect(config, true);
    } catch (err) {
      this.last = { config, behind: 0, commits: [], diverged: false, dirty: false, checkedAt: new Date(this.now()).toISOString(), error: err instanceof Error ? err.message : String(err) };
    }
    this.waiting = false;
    const due = config.autoUpdate && !this.last.error && this.last.behind > 0 && !this.last.diverged
      && this.last.upstream !== this.failedFor && !(this.job && (this.job.state === 'updating' || this.job.state === 'restarting'));
    if (due) {
      if (this.busy() > 0) this.waiting = true;
      else this.begin('auto');
    }
    return this.status();
  }

  /** Fetch (when asked) and record where the checkout, the server and the upstream stand. */
  private async inspect(config: UpdateConfig, fetch: boolean): Promise<void> {
    if (!this.rootDir) throw new Error(this.rootError ?? 'No checkout to update.');
    if (!this.running) throw new Error(this.rootError ?? `${this.rootDir} is not a git checkout.`);
    const remote = await this.remoteFor(config.repository);
    const ref = `refs/remotes/${remote}/${config.branch}`;
    if (fetch) await this.git(['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${config.branch}:${ref}`], 'Could not fetch the repository');
    const upstream = await this.git(['rev-parse', '--verify', `${ref}^{commit}`], `No branch ${config.branch} at ${remote}`);
    const checkout = await this.git(['rev-parse', 'HEAD']);
    const checkoutBranch = await this.git(['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null);
    const behind = Number(await this.git(['rev-list', '--count', `${this.running}..${upstream}`]));
    const headBehind = Number(await this.git(['rev-list', '--count', `${checkout}..${upstream}`]));
    const headAhead = Number(await this.git(['rev-list', '--count', `${upstream}..${checkout}`]));
    const log = behind > 0
      ? await this.git(['log', `--max-count=${MAX_COMMITS}`, '--format=%H%x1f%s%x1f%an%x1f%cI', `${this.running}..${upstream}`])
      : '';
    const commits = log.split('\n').filter(Boolean).map((line) => {
      const [sha, subject, author, date] = line.split('\x1f');
      return { sha, subject, author, date };
    });
    const dirty = (await this.git(['status', '--porcelain', '--untracked-files=no'])).length > 0;
    const localPackages = await this.localPackages();
    this.last = {
      config, checkedAt: new Date(this.now()).toISOString(), root: this.rootDir, remote, checkoutBranch,
      checkout, upstream, behind, commits, diverged: headBehind > 0 && headAhead > 0, dirty,
      ...(localPackages.length ? { localPackages } : {}),
    };
  }

  /** The checkout's remote whose fetch URL is `repository`. */
  private async remoteFor(repository: string): Promise<string> {
    const wanted = repositoryKey(repository);
    const lines = (await this.git(['remote', '-v'])).split('\n');
    for (const line of lines) {
      const [name, url, kind] = line.split(/\s+/);
      if (kind === '(fetch)' && url && repositoryKey(url) === wanted) return name;
    }
    throw new Error(`No remote of ${this.rootDir} points at ${repository}. Add one (git remote add upstream ${repository}) or follow another repository in the update settings.`);
  }

  private begin(trigger: UpdateRun['trigger']): void {
    const to = this.last.upstream!;
    this.job = { trigger, state: 'updating', step: 'Starting', from: this.running, to, startedAt: new Date(this.now()).toISOString() };
    void this.perform(this.job).catch((err) => {
      // perform() records its own failures; this is only a fault in the recording itself.
      console.error('[updates] update failed:', err);
    });
  }

  private async perform(job: UpdateRun): Promise<void> {
    const config = this.last.config;
    const root = this.rootDir!;
    try {
      job.step = 'Fetching';
      await this.inspect(config, true);
      if (this.last.diverged) throw new StepError(job.step, divergedMessage(this.last));
      job.to = this.last.upstream!;
      const local = this.last.localPackages ?? [];
      if (this.last.checkout !== this.last.upstream && !(await this.contains(this.last.checkout!, this.last.upstream!))) {
        job.step = 'Merging';
        if (this.last.checkoutBranch !== config.branch) {
          throw new StepError(job.step, `The checkout has ${this.last.checkoutBranch ? `branch ${this.last.checkoutBranch}` : 'a detached HEAD'} out, not ${config.branch}; update it by hand.`);
        }
        const aside = local.length ? await this.setLockfileAside(this.last.upstream!) : undefined;
        try {
          await this.step(job, 'git', ['merge', '--ff-only', '--quiet', `refs/remotes/${this.last.remote}/${config.branch}`], GIT_TIMEOUT_MS);
        } catch (err) {
          // The merge's own failure is the one to report; the copy stays where it was kept.
          if (aside) await fs.copyFile(aside, path.join(root, LOCKFILE)).catch((copyErr) => console.warn(`[updates] could not put ${LOCKFILE} back from ${aside}:`, copyErr));
          throw err;
        }
      }
      job.to = await this.git(['rev-parse', 'HEAD']);
      job.step = 'Installing dependencies';
      // The committed lockfile lacks the local packages, and a frozen install refuses a workspace member it does not list.
      await this.step(job, 'pnpm', ['install', local.length ? '--no-frozen-lockfile' : '--frozen-lockfile'], STEP_TIMEOUT_MS);
      job.step = 'Building';
      await this.step(job, 'pnpm', ['build'], STEP_TIMEOUT_MS);
      if (existsSync(path.join(root, 'packages', 'server', 'public'))) {
        job.step = 'Building the web app';
        await this.step(job, 'pnpm', ['desktop:web:build'], STEP_TIMEOUT_MS);
      }
      job.step = 'Restarting';
      // The restart checks run here; a refusal leaves the old server running.
      const restart = await this.restart.prepare(false);
      job.state = 'restarting';
      try {
        await this.writeState(job);
      } catch (err) {
        restart.cancel();
        throw err;
      }
      restart.commit();
    } catch (err) {
      job.state = 'failed';
      job.finishedAt = new Date(this.now()).toISOString();
      job.error = err instanceof Error ? err.message : String(err);
      if (err instanceof StepError && err.output) job.output = err.output;
      if (err instanceof RestartError && err.result) job.output = err.result.output;
      if (job.trigger === 'auto') this.failedFor = this.last.upstream;
      console.warn(`[updates] update to ${job.to.slice(0, 12)} failed at "${job.step}": ${job.error}`);
      await this.writeState(job).catch(() => {});
    }
  }

  private async step(job: UpdateRun, command: string, args: string[], timeoutMs: number): Promise<void> {
    const result = await this.run(command, args, this.rootDir!, timeoutMs);
    if (result.exitCode !== 0) throw new StepError(job.step!, `${command} ${args.join(' ')} failed (exit ${result.exitCode}).`, result.output);
  }

  /**
   * Workspace packages (pnpm-workspace.yaml's `packages/*`) whose package.json
   * the repository does not track: ignored or untracked, such as a private
   * extension checked out into `packages/`.
   */
  private async localPackages(): Promise<string[]> {
    const root = this.rootDir!;
    let names: string[];
    try {
      names = await fs.readdir(path.join(root, 'packages'));
    } catch {
      return [];
    }
    const present = names.filter((name) => existsSync(path.join(root, 'packages', name, 'package.json'))).map((name) => `packages/${name}`);
    if (!present.length) return [];
    const tracked = new Set((await this.git(['ls-files', '--', ...present.map((p) => `${p}/package.json`)])).split('\n').filter(Boolean));
    return present.filter((p) => !tracked.has(`${p}/package.json`)).sort();
  }

  /**
   * Local packages put themselves into the lockfile, so it differs from the
   * committed one, and git refuses to fast-forward over an upstream change to
   * it. The lockfile is derived: the committed version goes back in place and
   * the install adds the local packages again. The local copy is kept beside
   * the update state (put back if the merge fails); when the upstream leaves
   * the lockfile alone it stays as it is, with its versions.
   */
  private async setLockfileAside(upstream: string): Promise<string | undefined> {
    if (!(await this.differs(['HEAD', '--', LOCKFILE])) || !(await this.differs(['HEAD', upstream, '--', LOCKFILE]))) return undefined;
    const copy = path.join(path.dirname(this.stateFile), 'pnpm-lock.before-update.yaml');
    await fs.mkdir(path.dirname(copy), { recursive: true });
    await fs.copyFile(path.join(this.rootDir!, LOCKFILE), copy);
    await this.git(['checkout', 'HEAD', '--', LOCKFILE], `Could not restore the committed ${LOCKFILE}`);
    return copy;
  }

  /** Whether `git diff` finds a difference for `args`. */
  private async differs(args: string[]): Promise<boolean> {
    const result = await this.run('git', ['-C', this.rootDir!, 'diff', '--quiet', ...args], this.rootDir!, GIT_TIMEOUT_MS);
    if (result.exitCode === 0 || result.exitCode === 1) return result.exitCode === 1;
    throw new Error(`git diff ${args.join(' ')} failed: ${result.output.trim().split('\n').slice(-3).join(' ')}`);
  }

  private async contains(commit: string, ancestor: string): Promise<boolean> {
    const result = await this.run('git', ['-C', this.rootDir!, 'merge-base', '--is-ancestor', ancestor, commit], this.rootDir!, GIT_TIMEOUT_MS);
    return result.exitCode === 0;
  }

  private async git(args: string[], failure?: string): Promise<string> {
    const result = await this.run('git', ['-C', this.rootDir!, ...args], this.rootDir!, GIT_TIMEOUT_MS);
    if (result.exitCode !== 0) {
      const detail = result.output.trim().split('\n').slice(-3).join(' ');
      throw new Error(`${failure ?? `git ${args[0]} failed`}${detail ? `: ${detail}` : '.'}`);
    }
    return (result.stdout ?? result.output).trim();
  }

  private async readState(): Promise<UpdateRun | undefined> {
    try {
      const saved = JSON.parse(await fs.readFile(this.stateFile, 'utf8')) as { lastRun?: UpdateRun };
      return saved.lastRun && typeof saved.lastRun.to === 'string' ? saved.lastRun : undefined;
    } catch {
      return undefined;
    }
  }

  private async writeState(run: UpdateRun): Promise<void> {
    await fs.mkdir(path.dirname(this.stateFile), { recursive: true });
    await writeFileAtomic(this.stateFile, JSON.stringify({ lastRun: run }, null, 2) + '\n');
  }
}

function divergedMessage(status: Pick<UpdateStatus, 'checkoutBranch' | 'root'>): string {
  return `The checkout${status.checkoutBranch ? ` (${status.checkoutBranch})` : ''} has commits the upstream lacks, so it cannot be fast-forwarded; update ${status.root ?? 'it'} by hand.`;
}
