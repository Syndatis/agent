/**
 * Free space on the disks the harness stores data on, and what may be removed
 * to get it back. The server watches (`DiskWatch`) and, when a disk runs low,
 * starts the `disk-cleanup` maintenance workflow, whose agent removes through
 * `reclaimPath` alone. A full disk makes every write to the chat database
 * fail (SQLITE_FULL), so it is caught before it fills.
 *
 * Sessions are told where to keep what must survive (`storage-guidance.ts`),
 * and this file is the other half of that promise. Removal is an allowlist of
 * two kinds, and nothing else is ever removed, whatever the agent says:
 * - `scratch-logs`: a working directory's `.synagent/scratch` and
 *   `.synagent/logs`, and `~/.synagent/logs`;
 * - `build-trees`: a build/dist/target/cmake-build-* folder in a git checkout
 *   that git ignores and tracks nothing in (never the harness's own checkout,
 *   whose build output the running server loads), untouched for a week.
 * Kept without exception: `.synagent/artifacts` (the place sessions are told to
 * put evidence and results), deliverables, notes, histories, reports, the
 * shared artifacts store, everything else in `~/.synagent`, anything modified
 * in the last `minAgeMinutes` (a session may be writing it), and anything under
 * or beside a `.synagent-keep` file, which any session can drop into a folder
 * to protect it.
 */
import { execFile } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

import { getSessionContext } from '../lib/session-context.js';

import { artifactsRoot } from './artifacts.js';
import { FileService } from './FileService.js';
import { damagedStoreError, readJsonFile, writeJsonFile } from './json-store.js';
import { isWithin } from './path-confinement.js';

const exec = promisify(execFile);

export type ReclaimKind = 'build-trees' | 'scratch-logs';
export const RECLAIM_KINDS: readonly ReclaimKind[] = ['build-trees', 'scratch-logs'];
/** A kind that used to exist. Settings files and old clients may still name it; it is read and dropped, never acted on. */
const RETIRED_KINDS: readonly string[] = ['work-artifacts'];

/** A file with this name protects the folder it sits in, everything below it, and every build tree or scratch folder it covers. */
export const KEEP_MARKER = '.synagent-keep';
/** A build tree can take hours to make again, so it is left alone for a week whatever `minAgeMinutes` says. */
export const BUILD_TREE_MIN_AGE_MINUTES = 7 * 24 * 60;

export interface DiskConfig {
  enabled: boolean;
  /** A disk with less free space than this, in percent of its size, is low. */
  thresholdPercent: number;
  checkMinutes: number;
  /** Storage paths watched besides ~/.synagent and the working directories. */
  paths: string[];
  /** Watch the directories sessions work in, and let a cleanup look in them. */
  workingDirectories: boolean;
  kinds: ReclaimKind[];
  /** Nothing modified more recently than this is removed: a session may be writing it. A build tree waits at least a week. */
  minAgeMinutes: number;
  /** A disk's next automatic cleanup starts no sooner than this after its last one. */
  cooldownMinutes: number;
  /** The cleanup's model; the default connection when unset. */
  connectionId?: string;
}

export const DEFAULT_DISK_CONFIG: DiskConfig = {
  enabled: true,
  thresholdPercent: 5,
  checkMinutes: 5,
  paths: [],
  workingDirectories: true,
  kinds: [...RECLAIM_KINDS],
  minAgeMinutes: 24 * 60,
  cooldownMinutes: 60,
};

export const DISK_CONFIG_ENV = 'SYNDATIS_DISK_CONFIG_FILE';

/** `SYNDATIS_DISK_CONFIG_FILE`, else `~/.synagent/disk.json`. */
export function diskConfigFile(env: NodeJS.ProcessEnv = process.env): string {
  return env[DISK_CONFIG_ENV]?.trim() || path.join(FileService.getSynagentDir(), 'disk.json');
}

/** The cleanup's record of what it removed, one JSON line each. */
export function diskCleanupLogFile(): string {
  return path.join(path.dirname(diskConfigFile()), 'disk-cleanup.log');
}

export function diskCleanupFailuresFile(): string {
  return path.join(path.dirname(diskConfigFile()), 'disk-cleanup-failures.json');
}

export interface DiskPathError {
  path: string;
  operation: string;
  code: string;
  message: string;
}

type ErrorCollector = (error: DiskPathError) => void;

function pathError(target: string, operation: string, err: unknown): DiskPathError {
  const error = err as NodeJS.ErrnoException;
  return { path: error.path ?? target, operation, code: error.code ?? 'UNKNOWN', message: error.message ?? String(err) };
}

function pathErrorMessage(error: DiskPathError): string {
  const detail = error.message.includes(error.code) ? error.message : `${error.code}: ${error.message}`;
  return `Could not ${error.operation} ${error.path}: ${detail}`;
}

interface FailureParent {
  uid: number;
  mode: number;
  mtimeMs: number;
}

interface ReclaimFailure extends DiskPathError {
  at: string;
  count: number;
  parent: FailureParent;
}

interface FailureStore {
  failures: Record<string, ReclaimFailure>;
}

const ACCESS_ERRORS = new Set(['EACCES', 'EPERM', 'EBUSY', 'EROFS']);
const FAILURE_MAX_AGE = 30 * 24 * 60 * 60_000;
const FAILURE_LIMIT = 200;
const BLOCK_THRESHOLD = 3;
let failureStoreQueue: Promise<unknown> = Promise.resolve();

function sameParent(a: FailureParent, b: FailureParent): boolean {
  return a.uid === b.uid && a.mode === b.mode && a.mtimeMs === b.mtimeMs;
}

async function failureParent(target: string): Promise<FailureParent> {
  const st = await fs.stat(path.dirname(target));
  return { uid: st.uid, mode: st.mode, mtimeMs: st.mtimeMs };
}

/** Serialize read-modify-write so overlapping tool calls do not lose a failure. */
async function withFailures<T>(action: (store: FailureStore) => Promise<T>): Promise<T> {
  const file = diskCleanupFailuresFile();
  const run = failureStoreQueue.then(async () => {
    let store: FailureStore = { failures: {} };
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8')) as FailureStore;
      if (raw?.failures && typeof raw.failures === 'object' && !Array.isArray(raw.failures)) store = raw;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[disk] Could not read ${file}:`, err);
    }
    const before = JSON.stringify(store);
    for (const [target, failure] of Object.entries(store.failures)) {
      if (!failure || failure.path !== target || !ACCESS_ERRORS.has(failure.code) || !Number.isInteger(failure.count) || failure.count < 1 ||
          !failure.parent || ![failure.parent.uid, failure.parent.mode, failure.parent.mtimeMs].every(Number.isFinite) ||
          !Number.isFinite(Date.parse(failure.at)) || Date.parse(failure.at) < Date.now() - FAILURE_MAX_AGE) {
        delete store.failures[target];
        continue;
      }
      try {
        await fs.lstat(target);
        if (!sameParent(failure.parent, await failureParent(target))) delete store.failures[target];
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') delete store.failures[target];
      }
    }
    const result = await action(store);
    const newest = Object.entries(store.failures).sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at));
    store.failures = Object.fromEntries(newest.slice(0, FAILURE_LIMIT));
    if (JSON.stringify(store) !== before) {
      try {
        await writeJsonFile(file, store);
      } catch (err) {
        console.warn(`[disk] Could not save ${file}:`, err);
      }
    }
    return result;
  });
  failureStoreQueue = run.catch(() => undefined);
  return run;
}

async function recordReclaimFailure(target: string, error: DiskPathError): Promise<void> {
  if (!ACCESS_ERRORS.has(error.code)) return clearReclaimFailure(target);
  await withFailures(async (store) => {
    const parent = await failureParent(target).catch(() => null);
    if (!parent) return;
    const previous = store.failures[target];
    store.failures[target] = {
      ...error,
      path: target,
      at: new Date().toISOString(),
      count: previous?.code === error.code && sameParent(previous.parent, parent) ? previous.count + 1 : 1,
      parent,
    };
  });
}

async function clearReclaimFailure(target: string): Promise<void> {
  await withFailures(async (store) => { delete store.failures[target]; });
}

/**
 * Settings read over `base`. Strict (an API write) refuses a bad value; a
 * hand-edited file falls back to the default for it instead.
 */
function readConfig(raw: unknown, base: DiskConfig, strict: boolean): DiskConfig {
  const isObject = !!raw && typeof raw === 'object' && !Array.isArray(raw);
  if (strict && !isObject) throw new Error('Disk settings must be an object.');
  const value = (isObject ? raw : {}) as Record<string, unknown>;
  const out: DiskConfig = { ...base, paths: [...base.paths], kinds: [...base.kinds] };
  const bad = (key: string, expected: string): void => {
    if (strict) throw new Error(`Disk setting '${key}' must be ${expected}.`);
  };
  const number = (key: string, min: number, max: number, whole: boolean): number | undefined => {
    const v = value[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (whole && !Number.isInteger(v))) {
      bad(key, `a ${whole ? 'whole ' : ''}number from ${min} to ${max}`);
      return undefined;
    }
    return v;
  };
  const flag = (key: string): boolean | undefined => {
    const v = value[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') { bad(key, 'true or false'); return undefined; }
    return v;
  };
  out.enabled = flag('enabled') ?? out.enabled;
  out.workingDirectories = flag('workingDirectories') ?? out.workingDirectories;
  out.thresholdPercent = number('thresholdPercent', 0.1, 50, false) ?? out.thresholdPercent;
  out.checkMinutes = number('checkMinutes', 1, 1440, true) ?? out.checkMinutes;
  out.minAgeMinutes = number('minAgeMinutes', 0, 10_080, true) ?? out.minAgeMinutes;
  out.cooldownMinutes = number('cooldownMinutes', 0, 10_080, true) ?? out.cooldownMinutes;
  if (value.paths !== undefined) {
    const paths = Array.isArray(value.paths) ? value.paths : null;
    const valid = paths?.every((p) => typeof p === 'string' && path.isAbsolute(p.trim().replace(/^~(?=$|\/)/, os.homedir())));
    if (paths && valid) out.paths = [...new Set(paths.map((p) => path.resolve((p as string).trim().replace(/^~(?=$|\/)/, os.homedir()))))];
    else bad('paths', 'a list of absolute paths');
  }
  if (value.kinds !== undefined) {
    const kinds = Array.isArray(value.kinds) ? value.kinds : null;
    if (kinds && kinds.every((k) => RECLAIM_KINDS.includes(k as ReclaimKind) || RETIRED_KINDS.includes(k as string))) {
      out.kinds = [...new Set(kinds.filter((k) => RECLAIM_KINDS.includes(k as ReclaimKind)) as ReclaimKind[])];
    } else bad('kinds', `a list of ${RECLAIM_KINDS.join(', ')}`);
  }
  if (value.connectionId !== undefined) {
    if (value.connectionId === null || value.connectionId === '') delete out.connectionId;
    else if (typeof value.connectionId === 'string') out.connectionId = value.connectionId.trim();
    else bad('connectionId', 'a connection id, or null for the default connection');
  }
  return out;
}

export function resolveDiskConfig(raw: unknown): DiskConfig {
  return readConfig(raw, DEFAULT_DISK_CONFIG, false);
}

/** The stored settings; a file that cannot be read gives the defaults (and a warning). */
export async function loadDiskConfig(file: string = diskConfigFile()): Promise<DiskConfig> {
  const read = await readJsonFile(file);
  if (read.state === 'damaged') {
    console.warn(`[disk] Could not read ${file}; using the defaults:`, read.error);
    return resolveDiskConfig({});
  }
  return resolveDiskConfig(read.state === 'ok' ? read.value ?? {} : {});
}

/** Saves of one settings file, one at a time, so two at once do not lose one. */
const configSaves = new Map<string, Promise<unknown>>();

/**
 * Apply `patch` to the stored settings, refusing any bad value, and save
 * them. A settings file that exists but cannot be read is never written
 * over: the paths and settings in it would be lost.
 */
export async function saveDiskConfig(patch: unknown, file: string = diskConfigFile()): Promise<DiskConfig> {
  const key = path.resolve(file);
  const run = (configSaves.get(key) ?? Promise.resolve()).then(async () => {
    const read = await readJsonFile(file);
    if (read.state === 'damaged') throw damagedStoreError(file, read.error, 'changing disk settings');
    const next = readConfig(patch, resolveDiskConfig(read.state === 'ok' ? read.value ?? {} : {}), true);
    await writeJsonFile(file, next);
    return next;
  });
  const settled = run.catch(() => undefined);
  configSaves.set(key, settled);
  void settled.then(() => {
    if (configSaves.get(key) === settled) configSaves.delete(key);
  });
  return run;
}

/** What only the server knows: where sessions have worked, and its own checkout. */
export interface DiskRootsSource {
  workingDirectories(): Promise<string[]>;
  harnessRoot?: string;
}

let rootsSource: DiskRootsSource | undefined;

export function setDiskRootsSource(source: DiskRootsSource | undefined): void {
  rootsSource = source;
}

/** Every existing path the harness stores data under, as configured, by its real path. */
export async function storageRoots(config: DiskConfig): Promise<string[]> {
  const listed = [
    FileService.getSynagentDir(),
    artifactsRoot(),
    ...config.paths,
    ...(config.workingDirectories ? await rootsSource?.workingDirectories().catch(() => []) ?? [] : []),
  ];
  const roots: string[] = [];
  for (const candidate of listed) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    const real = await fs.realpath(candidate).catch(() => null);
    if (real && !roots.includes(real)) roots.push(real);
  }
  return roots;
}

export interface DiskUsage {
  /** The filesystem's device number, as a string. */
  device: string;
  mount: string;
  /** The watched paths on it. */
  paths: string[];
  totalBytes: number;
  freeBytes: number;
  freePercent: number;
}

/** The disks under `paths`, one entry per filesystem. */
export async function measureDisks(paths: string[]): Promise<DiskUsage[]> {
  const disks = new Map<string, DiskUsage>();
  for (const p of paths) {
    const st = await fs.stat(p).catch(() => null);
    if (!st) continue;
    const device = String(st.dev);
    const known = disks.get(device);
    if (known) {
      known.paths.push(p);
      continue;
    }
    const usage = await fs.statfs(p).catch(() => null);
    if (!usage) continue;
    const totalBytes = usage.blocks * usage.bsize;
    const freeBytes = usage.bavail * usage.bsize;
    disks.set(device, {
      device,
      mount: await mountPoint(p, st.dev),
      paths: [p],
      totalBytes,
      freeBytes,
      freePercent: totalBytes > 0 ? (freeBytes / totalBytes) * 100 : 100,
    });
  }
  return [...disks.values()];
}

async function mountPoint(p: string, dev: number): Promise<string> {
  let current = p;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return current;
    const st = await fs.stat(parent).catch(() => null);
    if (!st || st.dev !== dev) return current;
    current = parent;
  }
}

/** Entries a size or age walk visits at most: past it, a folder is too big to vouch for. */
const WALK_LIMIT = 500_000;

interface TreeInfo {
  bytes: number;
  newestMs: number;
  entries: number;
  truncated: boolean;
  /** A `.synagent-keep` file is somewhere in it. */
  keep: boolean;
}

/** Disk use and the newest modification of everything under `target`, never following a link. */
async function inspectTree(target: string, skipped?: ErrorCollector): Promise<TreeInfo> {
  const info: TreeInfo = { bytes: 0, newestMs: 0, entries: 0, truncated: false, keep: false };
  const stack = [target];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const st = await fs.lstat(current).catch((err) => { skipped?.(pathError(current, 'lstat', err)); return null; });
    if (!st) continue;
    info.entries++;
    info.bytes += st.blocks ? st.blocks * 512 : st.size;
    info.newestMs = Math.max(info.newestMs, st.mtimeMs);
    if (info.entries >= WALK_LIMIT) {
      info.truncated = true;
      break;
    }
    if (st.isDirectory()) {
      const names = await fs.readdir(current).catch((err) => { skipped?.(pathError(current, 'readdir', err)); return [] as string[]; });
      if (names.includes(KEEP_MARKER)) info.keep = true;
      for (const name of names) stack.push(path.join(current, name));
    }
  }
  return info;
}

/** The folder, from `from` up to `root`, that holds a keep file: it protects everything below it. */
async function keepFileAbove(from: string, root: string): Promise<string | undefined> {
  let dir = from;
  for (;;) {
    if (await fs.lstat(path.join(dir, KEEP_MARKER)).then(() => true, () => false)) return dir;
    const parent = path.dirname(dir);
    if (dir === root || parent === dir || !isWithin(root, parent)) return undefined;
    dir = parent;
  }
}

/** How long something must have been left alone before it may be removed. */
export function minAgeFor(kind: ReclaimKind, config: DiskConfig): number {
  return kind === 'build-trees' ? Math.max(config.minAgeMinutes, BUILD_TREE_MIN_AGE_MINUTES) : config.minAgeMinutes;
}

export interface ReclaimContext {
  roots: string[];
  synagentDir: string;
  artifactsDir: string;
  harnessRoot?: string;
  config: DiskConfig;
}

export async function reclaimContext(config?: DiskConfig): Promise<ReclaimContext> {
  const resolved = config ?? await loadDiskConfig();
  const real = async (p: string) => fs.realpath(p).catch(() => path.resolve(p));
  return {
    roots: await storageRoots(resolved),
    synagentDir: await real(FileService.getSynagentDir()),
    artifactsDir: await real(artifactsRoot()),
    ...(rootsSource?.harnessRoot ? { harnessRoot: await real(rootsSource.harnessRoot) } : {}),
    config: resolved,
  };
}

export interface DiskInspectEntry {
  name: string;
  path: string;
  type: 'directory' | 'file' | 'symlink' | 'other';
  /** Allocated bytes of this entry alone; no unbounded subtree size walk. */
  bytes: number;
  newest: string;
  unreadable?: boolean;
  code?: string;
  entries?: DiskInspectEntry[];
}

export type DiskInspectResult = { ok: true; path: string; entries: DiskInspectEntry[]; limited: boolean } | { ok: false; error: string };

/** Metadata only, within watched roots; links are listed but never opened or traversed. */
export async function inspectDiskPath(target: string, ctx: ReclaimContext, depth = 1, limit = 50): Promise<DiskInspectResult> {
  if (!path.isAbsolute(target)) return { ok: false, error: 'Give an absolute path.' };
  if (!Number.isInteger(depth) || depth < 1 || depth > 3) return { ok: false, error: '`depth` must be a whole number from 1 to 3.' };
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) return { ok: false, error: '`limit` must be a whole number from 1 to 500.' };
  const resolved = path.resolve(target);
  if (!ctx.roots.some((root) => isWithin(root, resolved))) return { ok: false, error: 'It is outside every watched storage path.' };
  if (resolved.split(path.sep).includes('.git')) return { ok: false, error: 'The .git directory is excluded from disk inspection.' };
  let current = resolved;
  let operation = 'lstat';
  let limited = false;
  const directory = async (dir: string): Promise<void> => {
    operation = 'lstat';
    let ancestor = path.parse(dir).root;
    for (const name of dir.slice(ancestor.length).split(path.sep)) {
      ancestor = path.join(ancestor, name);
      current = ancestor;
      if ((await fs.lstat(ancestor)).isSymbolicLink()) throw new Error(`A folder on the path is a symbolic link: ${ancestor}.`);
    }
    current = dir;
    const st = await fs.lstat(dir);
    if (st.isSymbolicLink()) throw new Error(`It is a symbolic link: ${dir}.`);
    operation = 'realpath';
    const real = await fs.realpath(dir);
    if (real !== dir) throw new Error(`A folder on the path is a symbolic link: ${dir}.`);
    if (!ctx.roots.some((root) => isWithin(root, real))) throw new Error(`It is outside every watched storage path: ${dir}.`);
    if (!st.isDirectory()) throw Object.assign(new Error(`It is not a directory: ${dir}.`), { code: 'ENOTDIR' });
    operation = 'access';
    await fs.access(dir, fsConstants.R_OK | fsConstants.X_OK);
  };
  const order = (a: DiskInspectEntry, b: DiskInspectEntry): number => b.bytes - a.bytes || a.name.localeCompare(b.name);
  const list = async (dir: string, levels: number): Promise<DiskInspectEntry[]> => {
    await directory(dir);
    operation = 'readdir';
    const handle = await fs.opendir(dir);
    const entries: DiskInspectEntry[] = [];
    for await (const entry of handle) {
      if (entry.name === '.git') continue;
      if (entries.length === limit) { limited = true; break; }
      current = path.join(dir, entry.name);
      operation = 'lstat';
      const st = await fs.lstat(current);
      const type = st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other';
      const inspected: DiskInspectEntry = { name: entry.name, path: current, type, bytes: st.blocks ? st.blocks * 512 : st.size, newest: st.mtime.toISOString() };
      if (type !== 'symlink') {
        operation = 'access';
        try {
          await fs.access(current, fsConstants.R_OK | (type === 'directory' ? fsConstants.X_OK : 0));
        } catch (err) {
          inspected.unreadable = true;
          inspected.code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
        }
      }
      entries.push(inspected);
      current = dir;
      operation = 'readdir';
    }
    entries.sort(order);
    if (levels > 1) {
      for (const entry of entries) if (entry.type === 'directory' && !entry.unreadable) {
        try {
          entry.entries = await list(entry.path, levels - 1);
        } catch (err) {
          if (!(err as NodeJS.ErrnoException).code) throw err;
          entry.unreadable = true;
          entry.code = (err as NodeJS.ErrnoException).code;
        }
      }
    }
    return entries;
  };
  try {
    const entries = await list(resolved, depth);
    return { ok: true, path: resolved, entries, limited };
  } catch (err) {
    if (!(err as NodeJS.ErrnoException).code) return { ok: false, error: (err as Error).message };
    const error = pathError(current, operation, err);
    return { ok: false, error: pathErrorMessage(error) };
  }
}

const BUILD_DIR = /^(?:build|builds|dist|target|out|cmake-build-[\w.-]+|build[-_.][\w.-]+)$/i;

/** `prune`: a scratch, logs or artifacts folder itself, of which only the old entries go. */
/** `keep`: the folder whose keep file refused it. */
type Verdict = { ok: true; path: string; kind: ReclaimKind; prune: boolean } | { ok: false; reason: string; keep?: string };

async function gitVerdict(dir: string): Promise<{ top: string; ignored: boolean; tracked: boolean } | null> {
  try {
    const top = (await exec('git', ['-C', path.dirname(dir), 'rev-parse', '--show-toplevel'], { timeout: 10_000 })).stdout.trim();
    if (!top) return null;
    const ignored = await exec('git', ['-C', top, 'check-ignore', '-q', '--', dir], { timeout: 10_000 })
      .then(() => true, (err: { code?: unknown }) => {
        if (err.code === 1) return false;
        throw err;
      });
    const tracked = await exec('git', ['-C', top, 'ls-files', '-z', '--', dir], { timeout: 30_000, maxBuffer: 64 * 1024 })
      .then(({ stdout }) => stdout.length > 0, () => true);
    return { top: await fs.realpath(top), ignored, tracked };
  } catch {
    return null;
  }
}

/** Whether `target` may be removed, and as what. */
export async function classifyReclaim(target: string, ctx: ReclaimContext): Promise<Verdict> {
  const no = (reason: string): Verdict => ({ ok: false, reason });
  if (!path.isAbsolute(target)) return no('Give an absolute path.');
  const st = await fs.lstat(target).catch(() => null);
  if (!st) return no('Nothing exists at that path.');
  if (st.isSymbolicLink()) return no('It is a symbolic link; name what it points to instead, if that is recoverable.');
  const real = await fs.realpath(target);
  if (real !== path.resolve(target)) return no(`A folder on the path is a symbolic link; give the real path, ${real}.`);
  if (!ctx.roots.some((root) => isWithin(root, real))) return no('It is outside every watched storage path.');
  if (ctx.roots.includes(real)) return no('It is a watched storage path itself, not something in it.');

  const verdict = await kindOf(real, st.isDirectory(), ctx);
  if (!verdict.ok) return verdict;
  if (!ctx.config.kinds.includes(verdict.kind)) return no(`Removing ${verdict.kind} is switched off in the disk settings.`);
  return verdict;
}

async function kindOf(real: string, isDirectory: boolean, ctx: ReclaimContext): Promise<Verdict> {
  const no = (reason: string): Verdict => ({ ok: false, reason });
  if (isWithin(ctx.artifactsDir, real)) return no('The shared artifacts store is never cleaned up.');
  if (isWithin(ctx.synagentDir, real)) {
    const [area, ...rest] = path.relative(ctx.synagentDir, real).split(path.sep);
    if (area === 'logs') return { ok: true, path: real, kind: 'scratch-logs', prune: rest.length === 0 };
    return no("Only ~/.synagent/logs is recoverable there; the rest of ~/.synagent is the harness's own state.");
  }
  // Only classify scratch within a watched root, not an enclosing workspace's scratch tree.
  const root = ctx.roots.filter((candidate) => isWithin(candidate, real)).sort((a, b) => b.length - a.length)[0];
  const kept = await keepFileAbove(real, root);
  if (kept) return { ok: false, keep: kept, reason: `A ${KEEP_MARKER} file in ${kept} protects it. Remove the file first, if the user wants it cleaned.` };
  const parts = path.relative(root, real).split(path.sep);
  // The first .synagent decides: a scratch folder inside an artifact folder is still inside the artifact folder.
  const at = parts.indexOf('.synagent');
  if (at >= 0) {
    const area = parts[at + 1];
    const prune = parts.length === at + 2;
    if (area === 'scratch' || area === 'logs') return { ok: true, path: real, kind: 'scratch-logs', prune };
    if (area === 'artifacts') return no('.synagent/artifacts is where sessions are told to keep their evidence and results; it is never cleaned up. If it is the space the user needs, report it for the user to go through.');
    return no(`.synagent/${area ?? ''} holds what agents and the user keep (deliverables, notes, histories, reports); it is not recoverable.`);
  }
  if (isDirectory && BUILD_DIR.test(path.basename(real))) {
    const git = await gitVerdict(real);
    if (!git) return no('A build tree is only recognised inside a git checkout.');
    if (ctx.harnessRoot && (isWithin(git.top, ctx.harnessRoot) || isWithin(ctx.harnessRoot, git.top))) {
      return no("It is in the harness's own checkout, whose build output the running server and its clients load.");
    }
    if (!git.ignored) return no('git does not ignore it, so it may hold source.');
    if (git.tracked) return no('git tracks files in it, so it is not only build output.');
    return { ok: true, path: real, kind: 'build-trees', prune: false };
  }
  return no('It is not a build tree, scratch or a spilled log in a working directory.');
}

export type ReclaimResult =
  | { ok: true; path: string; kind: ReclaimKind; freedBytes: number; removed: number; kept?: number }
  | { ok: false; path: string; error: string; freedBytes?: number };

async function logReclaim(target: string, kind: ReclaimKind, reason: string, freedBytes: number, removed: number, error?: string): Promise<void> {
  const entry = {
    at: new Date().toISOString(), path: target, kind, freedBytes, removed, reason,
    sessionId: getSessionContext()?.sessionId,
    ...(error ? { partial: true, error } : {}),
  };
  const log = diskCleanupLogFile();
  await fs.mkdir(path.dirname(log), { recursive: true })
    .then(() => fs.appendFile(log, `${JSON.stringify(entry)}\n`))
    .catch((err) => console.warn('[disk] Could not log a removal:', err));
}

/** Remove only recoverable, fully checked old entries; log partial removals as well. */
export async function reclaimPath(target: string, reason: string, ctx: ReclaimContext): Promise<ReclaimResult> {
  if (!path.isAbsolute(target)) return { ok: false, path: target, error: 'Give an absolute path.' };
  const resolved = path.resolve(target);
  const blocked = await withFailures(async (store) => store.failures[resolved]);
  if (blocked && blocked.count >= BLOCK_THRESHOLD) {
    return {
      ok: false, path: target,
      error: `It has failed ${blocked.count} times with ${blocked.code}, last at ${blocked.at}; blocked since that failure. The user must fix the parent directory, ${path.dirname(resolved)}, before retrying.`,
    };
  }
  const fail = async (error: DiskPathError, freedBytes?: number): Promise<Extract<ReclaimResult, { ok: false }>> => {
    await recordReclaimFailure(resolved, error);
    return {
      ok: false, path: target,
      error: pathErrorMessage(error),
      ...(freedBytes !== undefined ? { freedBytes } : {}),
    };
  };
  let verdict: Verdict;
  try {
    await fs.lstat(target);
    verdict = await classifyReclaim(target, ctx);
  } catch (err) {
    return fail(pathError(target, 'inspect', err));
  }
  if (!verdict.ok) return { ok: false, path: target, error: verdict.reason };
  const minAge = minAgeFor(verdict.kind, ctx.config);
  const cutoff = Date.now() - minAge * 60_000;
  const recent = (info: TreeInfo): boolean => info.truncated || info.newestMs > cutoff;

  let freedBytes = 0;
  let removed = 0;
  let kept = 0;
  const remove = async (child: string, info: TreeInfo): Promise<ReclaimResult | undefined> => {
    try {
      await fs.rm(child, { recursive: true, force: true });
      freedBytes += info.bytes;
      removed++;
    } catch (err) {
      const errors: DiskPathError[] = [];
      const left = await inspectTree(child, (error) => { if (error.code !== 'ENOENT') errors.push(error); });
      // An incomplete remainder could overstate reclaimed bytes; count only what we can measure.
      if (!left.truncated && errors.length === 0) freedBytes += Math.max(0, info.bytes - left.bytes);
      const failure = await fail(pathError(child, 'rm', err), freedBytes);
      await logReclaim(verdict.path, verdict.kind, reason, freedBytes, removed, failure.error);
      return failure;
    }
  };
  let targets: string[];
  if (verdict.prune) {
    try {
      targets = (await fs.readdir(verdict.path)).map((name) => path.join(verdict.path, name));
    } catch (err) {
      return fail(pathError(verdict.path, 'readdir', err));
    }
  } else targets = [verdict.path];

  for (const child of targets) {
    const errors: DiskPathError[] = [];
    const info = await inspectTree(child, (error) => errors.push(error));
    if (errors.length > 0) {
      const failure = await fail(errors[0], freedBytes);
      if (freedBytes > 0) await logReclaim(verdict.path, verdict.kind, reason, freedBytes, removed, failure.error);
      return failure;
    }
    if (verdict.prune && (info.keep || recent(info))) { kept++; continue; }
    if (info.keep) return { ok: false, path: verdict.path, error: `A ${KEEP_MARKER} file inside it protects it. Leave it, and report it for the user if its size matters.` };
    if (info.truncated) {
      return { ok: false, path: verdict.path, error: `It holds more than ${WALK_LIMIT.toLocaleString()} entries, too many to check; name a part of it.` };
    }
    if (info.newestMs > cutoff) {
      const minutes = Math.max(1, Math.round((Date.now() - info.newestMs) / 60_000));
      return {
        ok: false, path: verdict.path,
        error: `Something in it was modified ${minutes} min ago, within the last ${minAge} min: a session may be using it.`,
      };
    }
    const failure = await remove(child, info);
    if (failure) return failure;
  }
  await clearReclaimFailure(resolved);
  await logReclaim(verdict.path, verdict.kind, reason, freedBytes, removed);
  return { ok: true, path: verdict.path, kind: verdict.kind, freedBytes, removed, ...(verdict.prune ? { kept } : {}) };
}

/** What the cleanup is not allowed to touch but that holds space: for the user to go through, never for the agent to remove. */
export interface ProtectedFolder {
  path: string;
  bytes: number;
  newest: string;
  /** `artifacts`: where sessions keep results. `keep-file`: a folder a session protected with a keep file. */
  why: 'artifacts' | 'keep-file';
  device: string;
}

/** How many protected folders a survey names. */
const PROTECTED_LISTED = 12;

export interface ReclaimCandidate {
  path: string;
  kind: ReclaimKind;
  bytes: number;
  newest: string;
  /** Old enough to remove now; a pruned folder is listed whole but only its old entries go. */
  eligible: boolean;
  /** A scratch, logs or artifacts folder itself: reclaiming it prunes its old entries. */
  prune?: boolean;
  device: string;
  blocked?: boolean;
  failures?: number;
  lastError?: { code: string; at: string };
}

const SKIP_IN_SEARCH = new Set(['.git', 'node_modules', '.synagent']);

/** Folders matching a build-tree name under `root`, at most `depth` levels down, not inside one another. */
async function findBuildDirs(root: string, depth: number, skipped: ErrorCollector): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, level: number): Promise<void> => {
    if (level > depth) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((err) => { skipped(pathError(dir, 'readdir', err)); return []; });
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_IN_SEARCH.has(entry.name)) continue;
      const child = path.join(dir, entry.name);
      if (BUILD_DIR.test(entry.name)) found.push(child);
      else await walk(child, level + 1);
    }
  };
  await walk(root, 1);
  return found;
}

async function children(dir: string, skipped: ErrorCollector): Promise<string[]> {
  const names = await fs.readdir(dir).catch((err) => { skipped(pathError(dir, 'readdir', err)); return [] as string[]; });
  return names.map((name) => path.join(dir, name));
}

/**
 * What could be removed from the watched paths (on `device`, when given),
 * largest first. A folder's size includes its listed children. Only what
 * `classifyReclaim` accepts is listed.
 */
export async function surveyReclaimable(
  ctx: ReclaimContext,
  options: { device?: string; limit?: number } = {},
): Promise<{ candidates: ReclaimCandidate[]; protectedFolders: ProtectedFolder[]; skipped: DiskPathError[]; skippedTotal: number }> {
  const skipped: DiskPathError[] = [];
  const seen = new Set<string>();
  const collect: ErrorCollector = (error) => {
    const key = `${error.path}\0${error.code}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (skipped.length < 40) skipped.push(error);
  };
  const stat = async (target: string) => fs.stat(target).catch((err) => { collect(pathError(target, 'stat', err)); return null; });
  const failures = await withFailures(async (store) => ({ ...store.failures }));
  const paths = new Set<string>();
  const artifactFolders = new Set<string>();
  for (const failure of Object.values(failures)) {
    if (failure.count >= BLOCK_THRESHOLD && ctx.roots.some((root) => isWithin(root, failure.path))) paths.add(failure.path);
  }
  for (const root of ctx.roots) {
    if (root === ctx.synagentDir) {
      for (const child of await children(path.join(root, 'logs'), collect)) paths.add(child);
      continue;
    }
    if (isWithin(ctx.synagentDir, root) || isWithin(ctx.artifactsDir, root)) continue;
    const dot = path.join(root, '.synagent');
    for (const child of await children(path.join(dot, 'scratch'), collect)) paths.add(child);
    if (await stat(path.join(dot, 'logs'))) paths.add(path.join(dot, 'logs'));
    // Listed for the report only: what sessions keep is never a candidate.
    for (const child of await children(path.join(dot, 'artifacts'), collect)) artifactFolders.add(child);
    for (const build of await findBuildDirs(root, 3, collect)) paths.add(build);
  }

  const candidates: ReclaimCandidate[] = [];
  const protectedFolders: ProtectedFolder[] = [];
  for (const candidate of paths) {
    const st = await stat(candidate);
    if (!st || (options.device && String(st.dev) !== options.device)) continue;
    const verdict = await classifyReclaim(candidate, ctx).catch((err) => { collect(pathError(candidate, 'classify', err)); return null; });
    if (verdict && !verdict.ok && verdict.keep) {
      const held = await inspectTree(candidate, collect);
      protectedFolders.push({ path: candidate, bytes: held.bytes, newest: new Date(held.newestMs).toISOString(), why: 'keep-file', device: String(st.dev) });
    }
    if (!verdict?.ok) continue;
    let unreadable = false;
    const info = await inspectTree(verdict.path, (error) => { unreadable = true; collect(error); });
    if (info.keep && !verdict.prune) {
      protectedFolders.push({ path: verdict.path, bytes: info.bytes, newest: new Date(info.newestMs).toISOString(), why: 'keep-file', device: String(st.dev) });
      continue;
    }
    const cutoff = Date.now() - minAgeFor(verdict.kind, ctx.config) * 60_000;
    const failure = failures[verdict.path];
    candidates.push({
      path: verdict.path,
      kind: verdict.kind,
      bytes: info.bytes,
      newest: new Date(info.newestMs).toISOString(),
      eligible: !unreadable && (verdict.prune || (!info.truncated && info.newestMs <= cutoff)),
      ...(verdict.prune ? { prune: true } : {}),
      device: String(st.dev),
      ...(failure && failure.count >= BLOCK_THRESHOLD ? {
        blocked: true, failures: failure.count, lastError: { code: failure.code, at: failure.at },
      } : {}),
    });
  }
  for (const folder of artifactFolders) {
    const st = await stat(folder);
    if (!st || (options.device && String(st.dev) !== options.device)) continue;
    const info = await inspectTree(folder, collect);
    protectedFolders.push({ path: folder, bytes: info.bytes, newest: new Date(info.newestMs).toISOString(), why: 'artifacts', device: String(st.dev) });
  }
  candidates.sort((a, b) => b.bytes - a.bytes);
  const listed = new Set(candidates.slice(0, options.limit ?? 80));
  for (const candidate of candidates) if (candidate.blocked) listed.add(candidate);
  protectedFolders.sort((a, b) => b.bytes - a.bytes);
  return {
    candidates: [...listed].sort((a, b) => b.bytes - a.bytes),
    protectedFolders: protectedFolders.slice(0, PROTECTED_LISTED),
    skipped, skippedTotal: seen.size,
  };
}
