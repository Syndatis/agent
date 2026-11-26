/**
 * Consolidation that runs without being asked. Agents file near-duplicates
 * far faster than anyone reviews them, and a consolidator that only runs
 * when someone starts it never runs: the base then reports no conflict
 * while half its new claims have an older neighbour saying nearly the same.
 *
 * Two stages, so a model only ever looks at a short list:
 *
 * 1. **The nightly sweep** (no model). Every live claim written since the
 *    last sweep is probed against its nearest live neighbours; pairs at
 *    relevance ≥ 0.85 that some reader could see together are kept, and
 *    clustered. Pairs persist between sweeps, so each sweep only probes what
 *    changed, and a pair drops out once either side is superseded.
 * 2. **The weekly pass** (a model): the consolidator workflow, on the
 *    clusters nobody has reviewed yet. The server schedules both; this module
 *    is the part that needs no server.
 *
 * The state is a JSON file beside the knowledge database
 * (`~/.synagent/knowledge/consolidation.json`): the clusters describe that
 * base and are meaningless for any other, so the file records which base it
 * was written for and is ignored when the base moves. It can be read by hand
 * and written without the server running.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { writeFileAtomicSync } from '../../lib/atomic-write.js';

import { configString as str, integerIn as int } from './config-values.js';
import { isClaim, scopeLabel, type KnowledgeBase } from './KnowledgeBase.js';
import { processIsAlive, releaseLockFile, takeLockFile } from './lock-file.js';
import type { EntryMetadata, KnowledgeEntry, KnowledgeScope } from './types.js';

/**
 * Two claims at least this close are the same claim, or the same campaign
 * told twice. In `kb_query`'s units (1 − distance / 607, roughly the cosine
 * similarity); kb_add's duplicate probe names neighbours from the same 0.85.
 */
const DEFAULT_DUPLICATE_RELEVANCE = 0.85;
/** Neighbours a probe keeps. */
const NEIGHBOURS_PER_PROBE = 8;
/** Entries one cluster holds at most: what one consolidation decision can weigh. */
const MAX_CLUSTER_SIZE = 12;
/** Probes per sweep. ~2 engine calls each; the rest wait for the next sweep. */
const DEFAULT_MAX_PROBES = 1_000;
const DEFAULT_MAX_CLUSTERS_PER_RUN = 25;
const DEFAULT_HOUR = 3;
const DEFAULT_WEEKDAY = 0;
/**
 * The watermark is set this far before the listing: an entry whose write
 * landed in the store just after the listing began must not be skipped for
 * good. Probing a few entries twice costs nothing.
 */
const WATERMARK_SLACK_MS = 60_000;
/** A lock older than this is a process that died holding it. */
const LOCK_STALE_MS = 6 * 60 * 60_000;
const STATE_VERSION = 1;

// ---- configuration ----------------------------------------------------------------

export interface ConsolidationConfig {
  /** The nightly near-duplicate sweep. */
  nightly: boolean;
  /** The weekly model pass on the clusters the sweeps found. */
  weekly: boolean;
  /** Local hour the nightly sweep runs at, and the weekly pass after it. */
  hour: number;
  /** Day of the weekly pass, 0 = Sunday. */
  weekday: number;
  /** The weekly pass's connection; the default connection when absent. */
  connectionId?: string;
  threshold: number;
  maxProbesPerSweep: number;
  maxClustersPerRun: number;
  stateFile: string;
  /** False when SYNDATIS_KB_CONSOLIDATION_DISABLED=1: nothing runs on a timer (a hand trigger still does). */
  scheduled: boolean;
}

/**
 * Read from the `consolidation` key of `~/.synagent/plugins/knowledge-base.json`:
 * `{ "nightly": true, "weekly": true, "hour": 3, "weekday": 0, "connectionId": "…" }`.
 */
export function resolveConsolidationConfig(
  pluginConfig: Record<string, unknown>,
  env: Readonly<Record<string, string | undefined>>,
  dbPath: string,
): ConsolidationConfig {
  const raw = pluginConfig.consolidation;
  const c = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const threshold = typeof c.threshold === 'number' && c.threshold > 0 && c.threshold < 1 ? c.threshold : DEFAULT_DUPLICATE_RELEVANCE;
  return {
    nightly: c.nightly !== false,
    weekly: c.weekly !== false,
    hour: int(c.hour, 0, 23) ?? DEFAULT_HOUR,
    weekday: int(c.weekday, 0, 6) ?? DEFAULT_WEEKDAY,
    connectionId: str(c.connectionId),
    threshold,
    maxProbesPerSweep: int(c.maxProbesPerSweep, 1, 1_000_000) ?? DEFAULT_MAX_PROBES,
    maxClustersPerRun: int(c.maxClustersPerRun, 1, 1_000) ?? DEFAULT_MAX_CLUSTERS_PER_RUN,
    stateFile: str(env.SYNDATIS_KB_CONSOLIDATION_FILE) ?? str(c.stateFile) ?? path.join(path.dirname(dbPath), 'consolidation.json'),
    scheduled: env.SYNDATIS_KB_CONSOLIDATION_DISABLED !== '1',
  };
}

// ---- state ------------------------------------------------------------------------

export interface PairEnd {
  id: string;
  title: string;
}

/** Two live claims that read alike, found by a sweep. `a.id < b.id`. */
export interface DuplicatePair {
  a: PairEnd;
  b: PairEnd;
  relevance: number;
  foundAt: string;
  /** A consolidation run was given this pair and finished: it is not proposed again. */
  reviewedAt?: string;
}

export interface ClusterMember {
  id: string;
  /** `type/topic` */
  path: string;
  title: string;
  scope: KnowledgeScope;
  scopeId?: string;
  updatedAt: string;
}

/**
 * Claims connected by near-duplicate pairs, all visible to one reader: global
 * entries plus at most one project's, with at most one of that project's
 * tasks. That reader is where a consolidation run must stand to read and
 * merge them.
 */
export interface DuplicateCluster {
  /** Derived from the members, so it changes when they do. */
  id: string;
  /** The narrowest scope among the members (the task, when one is among them), or global. */
  scope: KnowledgeScope;
  scopeId?: string;
  members: ClusterMember[];
  pairs: Array<{ a: string; b: string; relevance: number }>;
  strongest: number;
  foundAt: string;
  /** Every pair in it has been through a consolidation run. */
  reviewed: boolean;
}

export interface SweepRecord {
  startedAt: string;
  finishedAt?: string;
  trigger: string;
  /** Live claims, the population probed against. */
  examined: number;
  probed: number;
  /** Changed entries left for the next sweep by the per-sweep cap. */
  remaining: number;
  newPairs: number;
  clusters: number;
  pending: number;
  error?: string;
  interrupted?: boolean;
}

export interface WeeklyRun {
  sessionId?: string;
  title: string;
  projectId: string;
  taskId: string;
  clusters: number;
  status: string;
  error?: string;
}

export interface WeeklyRecord {
  startedAt: string;
  finishedAt?: string;
  trigger: string;
  connectionId?: string;
  runs: WeeklyRun[];
  /** Why nothing (more) ran. */
  skipped?: string;
  /** Clusters whose project or task no longer exists, so no run can stand there. */
  orphaned?: Array<{ scope: KnowledgeScope; scopeId?: string; clusters: number }>;
}

export interface ConsolidationLock {
  pid: number;
  at: string;
}

export interface ConsolidationState {
  version: number;
  /** The knowledge database the state describes. */
  dbPath?: string;
  /** Live claims updated after this have not been probed yet. */
  watermark?: string;
  lastSweep?: SweepRecord;
  lastWeekly?: WeeklyRecord;
  pairs: DuplicatePair[];
  clusters: DuplicateCluster[];
  /** Held by the process sweeping or running a pass; two servers share one ~/.synagent. */
  locks?: { sweep?: ConsolidationLock; weekly?: ConsolidationLock };
}

export function emptyConsolidationState(dbPath?: string): ConsolidationState {
  return { version: STATE_VERSION, dbPath, pairs: [], clusters: [] };
}

/**
 * The state file. Reads and writes are synchronous, so a read-modify-write
 * (`update`) cannot interleave with another in this process. Across
 * processes, a lock file per kind (`<state>.<kind>.lock`, created
 * exclusively) keeps two sweeps or two weekly passes apart; the state's
 * `locks` record who holds each, for a person reading it.
 */
export class ConsolidationStateStore {
  constructor(
    readonly filePath: string,
    private readonly dbPath?: string,
  ) {}

  load(): ConsolidationState {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return emptyConsolidationState(this.dbPath);
    }
    try {
      const parsed = JSON.parse(raw) as Partial<ConsolidationState>;
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.pairs) || !Array.isArray(parsed.clusters)) {
        throw new Error('not a consolidation state');
      }
      // Pairs name entry ids of one base; against another they are noise.
      if (this.dbPath && parsed.dbPath && path.resolve(parsed.dbPath) !== path.resolve(this.dbPath)) {
        return emptyConsolidationState(this.dbPath);
      }
      return { ...emptyConsolidationState(this.dbPath), ...parsed, version: STATE_VERSION } as ConsolidationState;
    } catch (err) {
      // Derived data: the next sweep rebuilds it, losing only the review marks.
      console.warn(`[knowledge-consolidation] ignoring unreadable ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
      return emptyConsolidationState(this.dbPath);
    }
  }

  save(state: ConsolidationState): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    writeFileAtomicSync(
      this.filePath,
      `${JSON.stringify({ ...state, version: STATE_VERSION, dbPath: this.dbPath ?? state.dbPath }, null, 1)}\n`,
      { mode: 0o600 },
    );
  }

  update<T>(mutate: (state: ConsolidationState) => T): T {
    const state = this.load();
    const out = mutate(state);
    this.save(state);
    return out;
  }

  /**
   * Take `kind`'s lock for this process. False when another live process
   * holds it; a lock left by a dead or long-gone process is taken over.
   */
  tryLock(kind: 'sweep' | 'weekly', now: Date = new Date()): boolean {
    if (!this.takeLockFile(kind, now)) return false;
    const taken = this.update((state) => {
      // A holder recorded only in the state (an older server) still counts.
      const held = state.locks?.[kind];
      if (held && held.pid !== process.pid && lockIsLive(held, now)) return false;
      state.locks = { ...state.locks, [kind]: { pid: process.pid, at: now.toISOString() } };
      return true;
    });
    if (!taken) this.releaseLockFile(kind);
    return taken;
  }

  unlock(kind: 'sweep' | 'weekly'): void {
    this.update((state) => {
      if (state.locks?.[kind]?.pid === process.pid) delete state.locks[kind];
    });
    this.releaseLockFile(kind);
  }

  private lockFile(kind: 'sweep' | 'weekly'): string {
    return `${this.filePath}.${kind}.lock`;
  }

  /** Create the lock file exclusively, taking over one whose holder is gone (ours counts as taken). */
  private takeLockFile(kind: 'sweep' | 'weekly', now: Date): boolean {
    const holder: ConsolidationLock = { pid: process.pid, at: now.toISOString() };
    return takeLockFile(this.lockFile(kind), holder, (held) => !lockIsLive(held, now)).taken;
  }

  private releaseLockFile(kind: 'sweep' | 'weekly'): void {
    releaseLockFile<ConsolidationLock>(this.lockFile(kind), (held) => held.pid === process.pid);
  }
}

function lockIsLive(lock: ConsolidationLock, now: Date): boolean {
  if (!(now.getTime() - Date.parse(lock.at) <= LOCK_STALE_MS)) return false;
  return processIsAlive(lock.pid);
}

// ---- the sweep -----------------------------------------------------------------------

export interface SweepOptions {
  threshold?: number;
  maxProbes?: number;
  trigger?: string;
  now?: () => Date;
  /** Checked between probes; what was probed before it fired is kept. */
  signal?: AbortSignal;
}

export interface SweepResult {
  pairs: DuplicatePair[];
  clusters: DuplicateCluster[];
  watermark?: string;
  record: SweepRecord;
}

/**
 * One sweep: the pairs still standing from `previous`, plus those found by
 * probing every live claim updated after its watermark (oldest first, at most
 * `maxProbes`; the watermark advances to the last one probed, so the rest are
 * next). The base is listed by metadata; only probed entries are read in full.
 */
export async function sweepNearDuplicates(
  kb: KnowledgeBase,
  previous: ConsolidationState,
  options: SweepOptions = {},
): Promise<SweepResult> {
  const now = options.now ?? (() => new Date());
  const threshold = options.threshold ?? DEFAULT_DUPLICATE_RELEVANCE;
  const maxProbes = Math.max(1, options.maxProbes ?? DEFAULT_MAX_PROBES);
  const startedAt = now().toISOString();
  const listedAt = now().getTime();

  const live = (await kb.liveMetadata()).filter(isClaim);
  const byId = new Map(live.map((m) => [m.id, m]));

  const pairs = new Map<string, DuplicatePair>();
  for (const p of previous.pairs) {
    const a = byId.get(p.a.id);
    const b = byId.get(p.b.id);
    if (a && b && seenTogether(a, b)) pairs.set(pairKey(p.a.id, p.b.id), { ...p, a: { ...p.a }, b: { ...p.b } });
  }

  const changed = live
    .filter((m) => !previous.watermark || m.updatedAt > previous.watermark)
    .sort((x, y) => x.updatedAt.localeCompare(y.updatedAt) || x.id.localeCompare(y.id));
  // Entries sharing the cut's timestamp go in with it: the watermark cannot split them.
  let take = Math.min(maxProbes, changed.length);
  while (take < changed.length && changed[take].updatedAt === changed[take - 1].updatedAt) take += 1;

  let watermark = previous.watermark;
  let probed = 0;
  let newPairs = 0;
  let interrupted = false;
  for (let i = 0; i < take; i++) {
    const m = changed[i];
    if (options.signal?.aborted) {
      interrupted = true;
      break;
    }
    const entry = await kb.get(m.id);
    if (entry && entry.status !== 'superseded') {
      const near = await kb.neighbours(`${entry.title}\n${entry.content}`, {
        limit: NEIGHBOURS_PER_PROBE,
        minRelevance: threshold,
        keep: (n) => n.id !== m.id && byId.has(n.id) && seenTogether(m, byId.get(n.id)!),
      });
      for (const n of near) {
        if (n.relevance === undefined || n.relevance < threshold) continue;
        const key = pairKey(m.id, n.id);
        const known = pairs.get(key);
        if (known) {
          known.relevance = Math.max(known.relevance, n.relevance);
          titleOf(known, m.id, entry.title);
          titleOf(known, n.id, n.title);
          continue;
        }
        const [a, b] = [{ id: m.id, title: entry.title }, { id: n.id, title: n.title }].sort((x, y) => x.id.localeCompare(y.id));
        pairs.set(key, { a, b, relevance: n.relevance, foundAt: startedAt });
        newPairs += 1;
      }
    }
    probed += 1;
    // Only past a whole timestamp: a sweep cut short inside a run of equal
    // timestamps must not leave the rest of the run behind the watermark.
    if (i + 1 === take || changed[i + 1].updatedAt !== m.updatedAt) watermark = m.updatedAt;
  }
  if (!interrupted && take === changed.length) {
    const listed = new Date(listedAt - WATERMARK_SLACK_MS).toISOString();
    if (!previous.watermark || listed > previous.watermark) watermark = listed;
  }

  const allPairs = [...pairs.values()];
  const clusters = clusterPairs(allPairs, byId);
  return {
    pairs: allPairs,
    clusters,
    watermark,
    record: {
      startedAt,
      finishedAt: now().toISOString(),
      trigger: options.trigger ?? 'manual',
      examined: live.length,
      probed,
      remaining: changed.length - probed,
      newPairs,
      clusters: clusters.length,
      pending: clusters.filter((c) => !c.reviewed).length,
      ...(interrupted ? { interrupted: true } : {}),
    },
  };
}

/**
 * Fold a sweep into the state as it is NOW: a run that finished while the
 * sweep was probing may have marked pairs reviewed, and those marks win.
 */
export function applySweep(state: ConsolidationState, result: SweepResult): void {
  const reviewed = new Map(state.pairs.filter((p) => p.reviewedAt).map((p) => [pairKey(p.a.id, p.b.id), p.reviewedAt!]));
  state.pairs = result.pairs.map((p) => {
    const at = p.reviewedAt ?? reviewed.get(pairKey(p.a.id, p.b.id));
    return at ? { ...p, reviewedAt: at } : p;
  });
  const marks = new Map(state.pairs.map((p) => [pairKey(p.a.id, p.b.id), p.reviewedAt]));
  state.clusters = result.clusters
    .map((c) => ({ ...c, reviewed: c.pairs.every((p) => !!marks.get(pairKey(p.a, p.b))) }))
    .sort(byPriority);
  state.watermark = result.watermark;
  state.lastSweep = { ...result.record, pending: state.clusters.filter((c) => !c.reviewed).length };
}

/** A consolidation run finished with these clusters: none of their pairs is proposed again. */
export function markClustersReviewed(state: ConsolidationState, clusterIds: string[], at: string): number {
  const wanted = new Set(clusterIds);
  const keys = new Set<string>();
  for (const c of state.clusters) {
    if (!wanted.has(c.id)) continue;
    for (const p of c.pairs) keys.add(pairKey(p.a, p.b));
    c.reviewed = true;
  }
  let marked = 0;
  for (const p of state.pairs) {
    if (!p.reviewedAt && keys.has(pairKey(p.a.id, p.b.id))) {
      p.reviewedAt = at;
      marked += 1;
    }
  }
  if (state.lastSweep) state.lastSweep.pending = state.clusters.filter((c) => !c.reviewed).length;
  return marked;
}

/**
 * Join pairs into clusters, strongest first. A pair that would put two
 * different projects' or tasks' entries into one cluster is left out of it:
 * no reader sees both, so no run could consolidate them. A project's entry
 * and one of its own tasks' can share one: a session in that task sees both.
 */
export function clusterPairs(pairs: DuplicatePair[], meta: Map<string, EntryMetadata>): DuplicateCluster[] {
  const linked = new Set(pairs.map((p) => pairKey(p.a.id, p.b.id)));
  const clusterOf = new Map<string, Set<string>>();
  const clusterFor = (id: string): Set<string> => {
    let c = clusterOf.get(id);
    if (!c) clusterOf.set(id, (c = new Set([id])));
    return c;
  };
  /** The narrowest reader that sees every member; homes join as they are compatible. */
  const homeOfCluster = (c: Set<string>): Home => {
    let home: Home = GLOBAL_HOME;
    for (const id of c) home = joinHomes(home, homeOf(meta.get(id)!)) ?? home;
    return home;
  };

  // Complete linkage: two clusters join only when every member reads alike
  // to every member of the other. Joined through any one pair, a sweep
  // chains hundreds of loosely related entries into one "duplicate".
  const accepted: DuplicatePair[] = [];
  const ordered = pairs
    .filter((p) => meta.has(p.a.id) && meta.has(p.b.id))
    .sort((x, y) => y.relevance - x.relevance || pairKey(x.a.id, x.b.id).localeCompare(pairKey(y.a.id, y.b.id)));
  for (const p of ordered) {
    const a = clusterFor(p.a.id);
    const b = clusterFor(p.b.id);
    if (a !== b) {
      if (a.size + b.size > MAX_CLUSTER_SIZE) continue;
      if (!joinHomes(homeOfCluster(a), homeOfCluster(b))) continue;
      if (![...a].every((x) => [...b].every((y) => linked.has(pairKey(x, y))))) continue;
      for (const id of b) {
        a.add(id);
        clusterOf.set(id, a);
      }
    }
    accepted.push(p);
  }

  const byRoot = new Map<Set<string>, DuplicatePair[]>();
  for (const p of accepted) {
    const root = clusterOf.get(p.a.id)!;
    byRoot.set(root, [...(byRoot.get(root) ?? []), p]);
  }
  const clusters: DuplicateCluster[] = [];
  for (const group of byRoot.values()) {
    const titles = new Map<string, string>();
    for (const p of group) {
      if (p.a.title) titles.set(p.a.id, p.a.title);
      if (p.b.title) titles.set(p.b.id, p.b.title);
    }
    const ids = [...new Set(group.flatMap((p) => [p.a.id, p.b.id]))].sort();
    const members = ids.map((id) => {
      const m = meta.get(id)!;
      return { id, path: `${m.type}/${m.topic}`, title: titles.get(id) ?? '', scope: m.scope, scopeId: m.scopeId, updatedAt: m.updatedAt };
    });
    // Where a run must stand to see them all: a task when one is among them.
    const local = members.find((m) => m.scope === 'task') ?? members.find((m) => m.scope === 'project');
    clusters.push({
      id: `dup-${createHash('sha1').update(ids.join('|')).digest('hex').slice(0, 12)}`,
      scope: local?.scope ?? 'global',
      ...(local?.scopeId ? { scopeId: local.scopeId } : {}),
      members,
      pairs: group.map((p) => ({ a: p.a.id, b: p.b.id, relevance: p.relevance })),
      strongest: Math.max(...group.map((p) => p.relevance)),
      foundAt: group.map((p) => p.foundAt).sort()[0],
      reviewed: group.every((p) => !!p.reviewedAt),
    });
  }
  return clusters.sort(byPriority);
}

/** Unreviewed first, then the closest. */
function byPriority(x: DuplicateCluster, y: DuplicateCluster): number {
  return Number(x.reviewed) - Number(y.reviewed) || y.strongest - x.strongest || x.id.localeCompare(y.id);
}

/**
 * The clusters as the consolidator workflow takes them (its `clusters`
 * input): ids, where each entry is filed and its title. The run reads the
 * entries themselves with `kb_get`.
 */
export function clustersForRun(clusters: DuplicateCluster[]): string {
  return JSON.stringify(clusters.map((c) => ({
    cluster: c.id,
    scope: scopeLabel(c),
    relevance: c.strongest,
    entries: c.members.map((m) => ({
      id: m.id,
      path: m.path,
      title: m.title,
      ...(m.scope !== c.scope ? { scope: m.scope } : {}),
    })),
  })));
}

/**
 * The narrowest reader that sees an entry: anyone for a global entry, a
 * project's sessions (its tasks included) for a project's, one task's for a
 * task's. A task id is `<projectId>:<slug>`, so its project is known.
 */
interface Home {
  project?: string;
  task?: string;
}

const GLOBAL_HOME: Home = {};

function homeOf(m: Pick<EntryMetadata, 'scope' | 'scopeId'>): Home {
  const id = m.scopeId ?? '';
  if (m.scope === 'project') return { project: id };
  if (m.scope === 'task') {
    const cut = id.indexOf(':');
    return cut > 0 ? { project: id.slice(0, cut), task: id } : { task: id };
  }
  return GLOBAL_HOME;
}

/** The home of a reader who sees both, or undefined when no reader does (two projects, two tasks). */
function joinHomes(a: Home, b: Home): Home | undefined {
  if (a.project !== undefined && b.project !== undefined && a.project !== b.project) return undefined;
  if (a.task !== undefined && b.task !== undefined && a.task !== b.task) return undefined;
  // A task with no known project cannot sit with a project's entry.
  if ((a.task !== undefined && a.project === undefined && b.project !== undefined) ||
      (b.task !== undefined && b.project === undefined && a.project !== undefined)) return undefined;
  return { project: a.project ?? b.project, task: a.task ?? b.task };
}

/** Two entries some reader can see together: one of them global, the same scope, or a project and one of its tasks. */
function seenTogether(a: Pick<KnowledgeEntry, 'scope' | 'scopeId'>, b: Pick<KnowledgeEntry, 'scope' | 'scopeId'>): boolean {
  return joinHomes(homeOf(a), homeOf(b)) !== undefined;
}

function pairKey(x: string, y: string): string {
  return x < y ? `${x}|${y}` : `${y}|${x}`;
}

function titleOf(pair: DuplicatePair, id: string, title: string): void {
  if (!title) return;
  if (pair.a.id === id) pair.a.title = title;
  else if (pair.b.id === id) pair.b.title = title;
}
