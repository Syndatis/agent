/**
 * Free space on the disks the harness stores data on, and what may be removed
 * to get it back. The server watches (`DiskWatch`) and, when a disk runs low,
 * starts the `disk-cleanup` maintenance workflow, whose agent removes through
 * `reclaimPath` alone. On 2026-11-09 the root disk ran down to 2.7 GB and
 * every write to the chat database failed with SQLITE_FULL.
 *
 * Recoverable means it can be made again, and it is one of three kinds:
 * - `build-trees`: a build/dist/target/cmake-build-* folder in a git checkout
 *   that git ignores and tracks nothing in (never the harness's own checkout,
 *   whose build output the running server loads);
 * - `scratch-logs`: a working directory's `.synagent/scratch` and
 *   `.synagent/logs`, and `~/.synagent/logs`;
 * - `work-artifacts`: what agents left in a working directory's
 *   `.synagent/artifacts`.
 * Never deliverables, notes, histories, reports, the shared artifacts store or
 * anything else in `~/.synagent`, and nothing modified in the last
 * `minAgeMinutes`: a session may be writing it.
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

import { getSessionContext } from '../lib/session-context.js';

import { artifactsRoot } from './artifacts.js';
import { FileService } from './FileService.js';

const exec = promisify(execFile);

export type ReclaimKind = 'build-trees' | 'scratch-logs' | 'work-artifacts';
export const RECLAIM_KINDS: readonly ReclaimKind[] = ['build-trees', 'scratch-logs', 'work-artifacts'];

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
  /** Nothing modified more recently than this is removed: a session may be writing it. */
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
  minAgeMinutes: 60,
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
    if (kinds && kinds.every((k) => RECLAIM_KINDS.includes(k as ReclaimKind))) out.kinds = [...new Set(kinds as ReclaimKind[])];
    else bad('kinds', `a list of ${RECLAIM_KINDS.join(', ')}`);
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

export async function loadDiskConfig(file: string = diskConfigFile()): Promise<DiskConfig> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[disk] Could not read ${file}:`, err);
    return resolveDiskConfig({});
  }
  try {
    return resolveDiskConfig(JSON.parse(text));
  } catch (err) {
    console.warn(`[disk] ${file} is not valid JSON; using the defaults:`, err);
    return resolveDiskConfig({});
  }
}

/** Apply `patch` to the stored settings, refusing any bad value, and save them. */
export async function saveDiskConfig(patch: unknown, file: string = diskConfigFile()): Promise<DiskConfig> {
  const next = readConfig(patch, await loadDiskConfig(file), true);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`);
  await fs.rename(temp, file);
  return next;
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

function within(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Entries a size or age walk visits at most: past it, a folder is too big to vouch for. */
const WALK_LIMIT = 500_000;

interface TreeInfo {
  bytes: number;
  newestMs: number;
  entries: number;
  truncated: boolean;
}

/** Disk use and the newest modification of everything under `target`, never following a link. */
async function inspectTree(target: string): Promise<TreeInfo> {
  const info: TreeInfo = { bytes: 0, newestMs: 0, entries: 0, truncated: false };
  const stack = [target];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const st = await fs.lstat(current).catch(() => null);
    if (!st) continue;
    info.entries++;
    info.bytes += st.blocks ? st.blocks * 512 : st.size;
    info.newestMs = Math.max(info.newestMs, st.mtimeMs);
    if (info.entries >= WALK_LIMIT) {
      info.truncated = true;
      break;
    }
    if (st.isDirectory()) {
      const names = await fs.readdir(current).catch(() => [] as string[]);
      for (const name of names) stack.push(path.join(current, name));
    }
  }
  return info;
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

const BUILD_DIR = /^(?:build|builds|dist|target|out|cmake-build-[\w.-]+|build[-_.][\w.-]+)$/i;

/** `prune`: a scratch, logs or artifacts folder itself, of which only the old entries go. */
type Verdict = { ok: true; path: string; kind: ReclaimKind; prune: boolean } | { ok: false; reason: string };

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
  if (!ctx.roots.some((root) => within(root, real))) return no('It is outside every watched storage path.');
  if (ctx.roots.includes(real)) return no('It is a watched storage path itself, not something in it.');

  const verdict = await kindOf(real, st.isDirectory(), ctx);
  if (!verdict.ok) return verdict;
  if (!ctx.config.kinds.includes(verdict.kind)) return no(`Removing ${verdict.kind} is switched off in the disk settings.`);
  return verdict;
}

async function kindOf(real: string, isDirectory: boolean, ctx: ReclaimContext): Promise<Verdict> {
  const no = (reason: string): Verdict => ({ ok: false, reason });
  if (within(ctx.artifactsDir, real)) return no('The shared artifacts store is never cleaned up.');
  if (within(ctx.synagentDir, real)) {
    const [area, ...rest] = path.relative(ctx.synagentDir, real).split(path.sep);
    if (area === 'logs') return { ok: true, path: real, kind: 'scratch-logs', prune: rest.length === 0 };
    return no("Only ~/.synagent/logs is recoverable there; the rest of ~/.synagent is the harness's own state.");
  }
  const parts = real.split(path.sep);
  const at = parts.lastIndexOf('.synagent');
  if (at >= 0) {
    const area = parts[at + 1];
    const prune = parts.length === at + 2;
    if (area === 'scratch' || area === 'logs') return { ok: true, path: real, kind: 'scratch-logs', prune };
    if (area === 'artifacts') return { ok: true, path: real, kind: 'work-artifacts', prune };
    return no(`.synagent/${area ?? ''} holds what agents and the user keep (deliverables, notes, histories, reports); it is not recoverable.`);
  }
  if (isDirectory && BUILD_DIR.test(path.basename(real))) {
    const git = await gitVerdict(real);
    if (!git) return no('A build tree is only recognised inside a git checkout.');
    if (ctx.harnessRoot && (within(git.top, ctx.harnessRoot) || within(ctx.harnessRoot, git.top))) {
      return no("It is in the harness's own checkout, whose build output the running server and its clients load.");
    }
    if (!git.ignored) return no('git does not ignore it, so it may hold source.');
    if (git.tracked) return no('git tracks files in it, so it is not only build output.');
    return { ok: true, path: real, kind: 'build-trees', prune: false };
  }
  return no('It is not a build tree, scratch, a spilled log or an agent artifact in a working directory.');
}

export type ReclaimResult =
  | { ok: true; path: string; kind: ReclaimKind; freedBytes: number; removed: number; kept?: number }
  | { ok: false; path: string; error: string };

/**
 * Remove `target` if it is recoverable and nothing in it is recent. A
 * scratch, logs or artifacts folder itself is pruned: its entries that are old
 * enough go, the rest stay. Every removal is logged with its reason.
 */
export async function reclaimPath(target: string, reason: string, ctx: ReclaimContext): Promise<ReclaimResult> {
  const verdict = await classifyReclaim(target, ctx);
  if (!verdict.ok) return { ok: false, path: target, error: verdict.reason };
  const cutoff = Date.now() - ctx.config.minAgeMinutes * 60_000;
  const recent = (info: TreeInfo) => info.truncated || info.newestMs > cutoff;

  let freedBytes = 0;
  let removed = 0;
  let kept = 0;
  if (verdict.prune) {
    for (const name of await fs.readdir(verdict.path)) {
      const child = path.join(verdict.path, name);
      const info = await inspectTree(child);
      if (recent(info)) {
        kept++;
        continue;
      }
      await fs.rm(child, { recursive: true, force: true });
      freedBytes += info.bytes;
      removed++;
    }
  } else {
    const info = await inspectTree(verdict.path);
    if (info.truncated) {
      return { ok: false, path: verdict.path, error: `It holds more than ${WALK_LIMIT.toLocaleString()} entries, too many to check; name a part of it.` };
    }
    if (info.newestMs > cutoff) {
      const minutes = Math.max(1, Math.round((Date.now() - info.newestMs) / 60_000));
      return {
        ok: false,
        path: verdict.path,
        error: `Something in it was modified ${minutes} min ago, within the last ${ctx.config.minAgeMinutes} min: a session may be using it.`,
      };
    }
    await fs.rm(verdict.path, { recursive: true, force: true });
    freedBytes = info.bytes;
    removed = 1;
  }

  const entry = {
    at: new Date().toISOString(),
    path: verdict.path,
    kind: verdict.kind,
    freedBytes,
    removed,
    reason,
    sessionId: getSessionContext()?.sessionId,
  };
  const log = diskCleanupLogFile();
  await fs.mkdir(path.dirname(log), { recursive: true })
    .then(() => fs.appendFile(log, `${JSON.stringify(entry)}\n`))
    .catch((err) => console.warn('[disk] Could not log a removal:', err));
  return { ok: true, path: verdict.path, kind: verdict.kind, freedBytes, removed, ...(verdict.prune ? { kept } : {}) };
}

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
}

const SKIP_IN_SEARCH = new Set(['.git', 'node_modules', '.synagent']);

/** Folders matching a build-tree name under `root`, at most `depth` levels down, not inside one another. */
async function findBuildDirs(root: string, depth: number): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, level: number): Promise<void> => {
    if (level > depth) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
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

async function children(dir: string): Promise<string[]> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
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
): Promise<ReclaimCandidate[]> {
  const paths = new Set<string>();
  for (const root of ctx.roots) {
    if (root === ctx.synagentDir) {
      for (const child of await children(path.join(root, 'logs'))) paths.add(child);
      continue;
    }
    if (within(ctx.synagentDir, root) || within(ctx.artifactsDir, root)) continue;
    const dot = path.join(root, '.synagent');
    for (const child of await children(path.join(dot, 'scratch'))) paths.add(child);
    if (await fs.stat(path.join(dot, 'logs')).catch(() => null)) paths.add(path.join(dot, 'logs'));
    for (const child of await children(path.join(dot, 'artifacts'))) {
      paths.add(child);
      if ((await fs.stat(child).catch(() => null))?.isDirectory()) for (const grandchild of await children(child)) paths.add(grandchild);
    }
    for (const build of await findBuildDirs(root, 3)) paths.add(build);
  }

  const cutoff = Date.now() - ctx.config.minAgeMinutes * 60_000;
  const candidates: ReclaimCandidate[] = [];
  for (const candidate of paths) {
    const st = await fs.stat(candidate).catch(() => null);
    if (!st || (options.device && String(st.dev) !== options.device)) continue;
    const verdict = await classifyReclaim(candidate, ctx);
    if (!verdict.ok) continue;
    const info = await inspectTree(verdict.path);
    candidates.push({
      path: verdict.path,
      kind: verdict.kind,
      bytes: info.bytes,
      newest: new Date(info.newestMs).toISOString(),
      eligible: verdict.prune || (!info.truncated && info.newestMs <= cutoff),
      ...(verdict.prune ? { prune: true } : {}),
      device: String(st.dev),
    });
  }
  candidates.sort((a, b) => b.bytes - a.bytes);
  return candidates.slice(0, options.limit ?? 80);
}
