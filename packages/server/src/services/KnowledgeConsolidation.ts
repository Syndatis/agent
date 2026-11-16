/**
 * Knowledge-base consolidation on a schedule: the nightly near-duplicate
 * sweep (no model) and the weekly model pass on what the sweeps found. The
 * sweep itself, the clustering and the state file are core's
 * (`services/knowledge/consolidation`); this owns the timers, the runs and
 * their bookkeeping.
 *
 * - The sweep runs at `hour` (03:00 by default). A server that was down then
 *   runs it a few minutes after it starts, once there has been a sweep before;
 *   the first one ever waits for the hour, or for a hand trigger.
 * - The weekly pass follows the night's sweep on `weekday`, or the next night
 *   when that one was missed. It starts the `knowledge-consolidator` workflow
 *   once per reader the clusters need, one run after another: a run sees global
 *   knowledge plus its own project's and task's, so a project's clusters are
 *   consolidated by a run filed under that project, and global ones by a run
 *   under General. Each is a task on the dashboard, titled as such, and
 *   stopping one stops the pass.
 * - Two sweeps never overlap, here or in another server sharing ~/.synagent.
 */
import { loadPluginConfig } from '@syndatis-agent/core/plugins';
import {
  ConnectionService,
  GENERAL_PROJECT_ID,
  WorkflowService,
  defaultTaskId,
  getKnowledgeConfig,
  getWorkspaceRegistry,
  openKnowledgeBase,
  type KnowledgeAccess,
  type KnowledgeScope,
} from '@syndatis-agent/core/services';
import {
  ConsolidationStateStore,
  applySweep,
  clustersForRun,
  markClustersReviewed,
  resolveConsolidationConfig,
  sweepNearDuplicates,
  type ConsolidationConfig,
  type ConsolidationState,
  type DuplicateCluster,
  type SweepRecord,
  type WeeklyRecord,
  type WeeklyRun,
} from '@syndatis-agent/core/services/knowledge/consolidation';

export const CONSOLIDATION_WORKFLOW_ID = 'knowledge-consolidator';

const TICK_MS = 10 * 60_000;
const STARTUP_DELAY_MS = 5 * 60_000;
/** A sweep that could not reach the base is tried again after this long, not every tick. */
const RETRY_AFTER_FAILURE_MS = 60 * 60_000;
/** The weekly pass starts within this long of the nightly hour, or waits for the next night. */
const NIGHT_WINDOW_MS = 6 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** A missed weekly pass is caught up once this long has gone by since the last. */
const WEEKLY_OVERDUE_MS = 8 * DAY_MS;
const POLL_MS = 30_000;
/** A pass outlasts the age at which a lock counts as abandoned, so it renews its own. */
const LOCK_RENEW_MS = 10 * 60_000;

export interface ConsolidationRunRequest {
  title: string;
  projectId: string;
  taskId: string;
  connectionId: string;
  /** The workflow's `clusters` input. */
  clusters: string;
  projectDirectory?: string;
}

/** How the pass starts and follows workflow runs; the server's is {@link sessionManagerRuns}. */
export interface ConsolidationRuns {
  start(run: ConsolidationRunRequest): Promise<string>;
  /** A session's status, or 'gone' when the server no longer has it. */
  status(sessionId: string): string;
  /** An installed copy from before the cluster input would survey the whole base instead. */
  workflowTakesClusters(): Promise<boolean>;
  resolveConnection(configured?: string): Promise<{ id: string; error?: undefined } | { id?: undefined; error: string }>;
}

export type SweepOutcome =
  | { status: 'done'; record: SweepRecord }
  | { status: 'busy'; elsewhere?: boolean }
  | { status: 'disabled' | 'unavailable' | 'failed'; error: string };

export type WeeklyOutcome = { status: 'done'; record: WeeklyRecord } | { status: 'busy'; elsewhere?: boolean } | { status: 'disabled'; error: string };

export interface KnowledgeConsolidationOptions {
  config: ConsolidationConfig;
  store: ConsolidationStateStore;
  runs: ConsolidationRuns;
  openKnowledgeBase?: () => Promise<KnowledgeAccess>;
  knowledgeEnabled?: () => boolean;
  now?: () => Date;
  startupDelayMs?: number;
  tickMs?: number;
  pollMs?: number;
}

/** The most recent nightly slot at or before `now`: `hour`:00 local time today, or yesterday. */
export function lastSlot(now: Date, hour: number): Date {
  const slot = new Date(now);
  slot.setHours(hour, 0, 0, 0);
  if (slot.getTime() > now.getTime()) slot.setDate(slot.getDate() - 1);
  return slot;
}

export class KnowledgeConsolidation {
  readonly config: ConsolidationConfig;
  readonly store: ConsolidationStateStore;
  private readonly runs: ConsolidationRuns;
  private readonly openKb: () => Promise<KnowledgeAccess>;
  private readonly knowledgeEnabled: () => boolean;
  private readonly now: () => Date;
  private readonly startupDelayMs: number;
  private readonly tickMs: number;
  private readonly pollMs: number;

  private timer?: NodeJS.Timeout;
  private stopped = false;
  private startedAt?: Date;
  private firstTick = true;
  private sweeping: Promise<SweepOutcome> | null = null;
  private weekly: Promise<WeeklyOutcome> | null = null;
  private sweepAbort?: AbortController;
  private weeklyAbort?: AbortController;
  private lastFailure?: { at: string; error: string };

  constructor(options: KnowledgeConsolidationOptions) {
    this.config = options.config;
    this.store = options.store;
    this.runs = options.runs;
    this.openKb = options.openKnowledgeBase ?? openKnowledgeBase;
    this.knowledgeEnabled = options.knowledgeEnabled ?? (() => getKnowledgeConfig().enabled);
    this.now = options.now ?? (() => new Date());
    this.startupDelayMs = options.startupDelayMs ?? STARTUP_DELAY_MS;
    this.tickMs = options.tickMs ?? TICK_MS;
    this.pollMs = options.pollMs ?? POLL_MS;
  }

  /** Start the timers. False (and nothing scheduled) when the configuration or the environment says no. */
  start(): boolean {
    if (this.timer || this.stopped) return !!this.timer;
    const why = !this.config.scheduled
      ? 'SYNDATIS_KB_CONSOLIDATION_DISABLED=1'
      : !this.knowledgeEnabled()
        ? 'the knowledge base is disabled'
        : !this.config.nightly && !this.config.weekly
          ? 'consolidation.nightly and consolidation.weekly are both off'
          : undefined;
    if (why) {
      console.log(`[knowledge-consolidation] not scheduled: ${why}.`);
      return false;
    }
    this.startedAt = this.now();
    this.schedule(this.startupDelayMs);
    return true;
  }

  /** Stop the timers, cut a sweep short (what it probed is kept), stop following runs. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.sweepAbort?.abort();
    this.weeklyAbort?.abort();
    await Promise.allSettled([this.sweeping, this.weekly].filter((p): p is Promise<never> => !!p));
  }

  get busy(): { sweeping: boolean; weekly: boolean } {
    return { sweeping: !!this.sweeping, weekly: !!this.weekly };
  }

  status(): Record<string, unknown> {
    const state = this.store.load();
    return {
      scheduled: !!this.startedAt && !this.stopped,
      nightly: this.config.nightly,
      weekly: this.config.weekly,
      hour: this.config.hour,
      weekday: this.config.weekday,
      threshold: this.config.threshold,
      sweeping: !!this.sweeping,
      weeklyRunning: !!this.weekly,
      watermark: state.watermark,
      lastSweep: state.lastSweep,
      lastWeekly: state.lastWeekly,
      ...(this.lastFailure ? { lastFailure: this.lastFailure } : {}),
    };
  }

  /** Run a sweep now, unless one is running. */
  sweep(trigger = 'manual'): Promise<SweepOutcome> {
    if (this.sweeping) return Promise.resolve({ status: 'busy' });
    const run = this.runSweep(trigger).finally(() => {
      this.sweeping = null;
    });
    this.sweeping = run;
    return run;
  }

  /** Start the weekly pass now, unless one is running. Resolves when its last run ends. */
  runWeekly(trigger = 'manual'): Promise<WeeklyOutcome> {
    if (this.weekly) return Promise.resolve({ status: 'busy' });
    const run = this.runPass(trigger).finally(() => {
      this.weekly = null;
    });
    this.weekly = run;
    return run;
  }

  nightlyDue(state: ConsolidationState, now: Date): boolean {
    if (!this.config.nightly || this.sweeping) return false;
    if (this.lastFailure && now.getTime() - Date.parse(this.lastFailure.at) < RETRY_AFTER_FAILURE_MS) return false;
    const slot = lastSlot(now, this.config.hour).getTime();
    const last = state.lastSweep;
    // Never swept: the first sweep waits for the hour rather than starting with the server.
    if (!last) return !!this.startedAt && this.startedAt.getTime() < slot;
    return Date.parse(last.startedAt) < slot || last.interrupted === true;
  }

  weeklyDue(state: ConsolidationState, now: Date): boolean {
    if (!this.config.weekly || this.weekly) return false;
    const slot = lastSlot(now, this.config.hour);
    if (now.getTime() - slot.getTime() >= NIGHT_WINDOW_MS) return false;
    // After the night's sweep, so the pass sees what it found; with the
    // nightly sweep off, on whatever the last hand-triggered sweep left.
    const swept = state.lastSweep;
    if (this.config.nightly && (!swept?.finishedAt || swept.interrupted || Date.parse(swept.finishedAt) < slot.getTime())) return false;
    const last = state.lastWeekly ? Date.parse(state.lastWeekly.startedAt) : undefined;
    if (last === undefined) return slot.getDay() === this.config.weekday;
    const since = now.getTime() - last;
    return since >= WEEKLY_OVERDUE_MS || (slot.getDay() === this.config.weekday && since >= DAY_MS);
  }

  // ---- internals --------------------------------------------------------------------

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), delay);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    this.timer = undefined;
    const trigger = this.firstTick ? 'startup' : 'nightly';
    this.firstTick = false;
    try {
      if (this.nightlyDue(this.store.load(), this.now())) await this.sweep(trigger);
      if (!this.stopped && this.weeklyDue(this.store.load(), this.now())) {
        void this.runWeekly('weekly').catch((err) => console.warn('[knowledge-consolidation] weekly pass failed:', err));
      }
    } catch (err) {
      console.warn('[knowledge-consolidation] scheduled run failed:', err);
    } finally {
      this.schedule(this.tickMs);
    }
  }

  private async runSweep(trigger: string): Promise<SweepOutcome> {
    if (!this.knowledgeEnabled()) return { status: 'disabled', error: 'The knowledge base is disabled.' };
    const { kb, error } = await this.openKb();
    if (!kb) {
      this.lastFailure = { at: this.now().toISOString(), error: error ?? 'The knowledge base is unavailable.' };
      console.warn(`[knowledge-consolidation] sweep skipped: ${this.lastFailure.error}`);
      return { status: 'unavailable', error: this.lastFailure.error };
    }
    if (!this.store.tryLock('sweep', this.now())) return { status: 'busy', elsewhere: true };
    const abort = new AbortController();
    this.sweepAbort = abort;
    try {
      const result = await sweepNearDuplicates(kb, this.store.load(), {
        threshold: this.config.threshold,
        maxProbes: this.config.maxProbesPerSweep,
        trigger,
        now: this.now,
        signal: abort.signal,
      });
      this.store.update((state) => applySweep(state, result));
      this.lastFailure = undefined;
      const r = result.record;
      console.log(
        `[knowledge-consolidation] ${trigger} sweep: probed ${r.probed} of ${r.examined} claims` +
        `${r.remaining ? ` (${r.remaining} left for the next)` : ''}, ${r.newPairs} new pair(s), ` +
        `${r.clusters} cluster(s), ${r.pending} awaiting review${r.interrupted ? '; cut short' : ''}.`,
      );
      return { status: 'done', record: r };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastFailure = { at: this.now().toISOString(), error: message };
      console.warn(`[knowledge-consolidation] sweep failed: ${message}`);
      return { status: 'failed', error: message };
    } finally {
      this.sweepAbort = undefined;
      this.store.unlock('sweep');
    }
  }

  private async runPass(trigger: string): Promise<WeeklyOutcome> {
    if (!this.knowledgeEnabled()) return { status: 'disabled', error: 'The knowledge base is disabled.' };
    if (!this.store.tryLock('weekly', this.now())) return { status: 'busy', elsewhere: true };
    const abort = new AbortController();
    this.weeklyAbort = abort;
    const record: WeeklyRecord = { startedAt: this.now().toISOString(), trigger, runs: [] };
    const save = () => this.store.update((state) => {
      state.lastWeekly = structuredClone(record);
    });
    try {
      save();
      const pending = this.store.load().clusters.filter((c) => !c.reviewed);
      if (pending.length === 0) {
        record.skipped = 'No cluster is awaiting review.';
        return { status: 'done', record };
      }
      const connection = await this.runs.resolveConnection(this.config.connectionId);
      if (!connection.id) {
        record.skipped = connection.error;
        return { status: 'done', record };
      }
      if (!(await this.runs.workflowTakesClusters())) {
        record.skipped =
          `The installed ${CONSOLIDATION_WORKFLOW_ID} workflow predates its cluster input and would survey the whole base; ` +
          `copy packages/core/workflows/${CONSOLIDATION_WORKFLOW_ID}.json over ~/.synagent/workflows/${CONSOLIDATION_WORKFLOW_ID}.json.`;
        return { status: 'done', record };
      }
      record.connectionId = connection.id;
      const { readers, orphaned } = readersFor(pending, this.config.maxClustersPerRun);
      if (orphaned.length > 0) record.orphaned = orphaned;
      save();
      for (const reader of readers) {
        if (abort.signal.aborted) {
          record.skipped = 'The server stopped before every run was started.';
          break;
        }
        const run: WeeklyRun = { title: reader.title, projectId: reader.projectId, taskId: reader.taskId, clusters: reader.clusters.length, status: 'starting' };
        record.runs.push(run);
        try {
          run.sessionId = await this.runs.start({
            title: reader.title,
            projectId: reader.projectId,
            taskId: reader.taskId,
            connectionId: connection.id,
            clusters: clustersForRun(reader.clusters),
            projectDirectory: reader.projectDirectory,
          });
          run.status = 'running';
          save();
          run.status = await this.waitFor(run.sessionId, abort.signal);
        } catch (err) {
          run.status = 'error';
          run.error = err instanceof Error ? err.message : String(err);
        }
        if (run.status === 'completed') {
          const at = this.now().toISOString();
          this.store.update((state) => markClustersReviewed(state, reader.clusters.map((c) => c.id), at));
        }
        save();
        // Stopped from the dashboard: the user does not want the rest either.
        if (run.status === 'interrupted') {
          record.skipped = `"${run.title}" was stopped, so the runs after it were not started.`;
          break;
        }
        // Two failures in a row is the connection, not the clusters: the first
        // weekly pass (2026-10-25) started all 25 of its runs against a gateway
        // that answered every one "429 usage limit exceeded".
        const [previous] = record.runs.slice(-2, -1);
        if (run.status === 'error' && previous?.status === 'error' && record.runs.length < readers.length) {
          record.skipped =
            `Two runs in a row failed${run.error ? ` (${run.error})` : ''}, so the other ${readers.length - record.runs.length} were not ` +
            'started; their clusters wait for the next pass.';
          break;
        }
      }
      return { status: 'done', record };
    } finally {
      record.finishedAt = this.now().toISOString();
      save();
      this.weeklyAbort = undefined;
      this.store.unlock('weekly');
      console.log(
        `[knowledge-consolidation] weekly pass: ${record.runs.map((r) => `${r.title} → ${r.status}`).join('; ') || 'no runs'}` +
        `${record.skipped ? ` (${record.skipped})` : ''}`,
      );
    }
  }

  /** Follow a run until it ends; on shutdown, leave it to the session manager. */
  private async waitFor(sessionId: string, signal: AbortSignal): Promise<string> {
    let renewed = this.now().getTime();
    for (;;) {
      const status = this.runs.status(sessionId);
      if (status !== 'running' && status !== 'waiting-input') return status;
      if (signal.aborted) return status;
      await sleep(this.pollMs, signal);
      if (this.now().getTime() - renewed >= LOCK_RENEW_MS) {
        this.store.tryLock('weekly', this.now());
        renewed = this.now().getTime();
      }
    }
  }
}

interface Reader {
  scope: KnowledgeScope;
  scopeId?: string;
  projectId: string;
  taskId: string;
  title: string;
  projectDirectory?: string;
  clusters: DuplicateCluster[];
}

/**
 * One run per reader the clusters need: global clusters under General, a
 * project's under that project, a task's under its task. Global first, then
 * the largest; each capped at `cap` clusters, the closest first.
 */
export function readersFor(
  clusters: DuplicateCluster[],
  cap: number,
): { readers: Reader[]; orphaned: Array<{ scope: KnowledgeScope; scopeId?: string; clusters: number }> } {
  const registry = getWorkspaceRegistry();
  const byScope = new Map<string, DuplicateCluster[]>();
  for (const c of clusters) {
    const key = c.scope === 'global' ? 'global' : `${c.scope}:${c.scopeId ?? ''}`;
    byScope.set(key, [...(byScope.get(key) ?? []), c]);
  }
  const readers: Reader[] = [];
  const orphaned: Array<{ scope: KnowledgeScope; scopeId?: string; clusters: number }> = [];
  for (const group of byScope.values()) {
    const { scope, scopeId } = group[0];
    let where: Omit<Reader, 'scope' | 'scopeId' | 'title' | 'clusters'> & { name: string } | undefined;
    if (scope === 'global') {
      where = { projectId: GENERAL_PROJECT_ID, taskId: defaultTaskId(GENERAL_PROJECT_ID), name: 'global knowledge' };
    } else if (scope === 'project') {
      const project = registry.getProject(scopeId ?? '');
      if (project) where = { projectId: project.id, taskId: defaultTaskId(project.id), name: project.name, projectDirectory: project.defaultDirectory };
    } else {
      const task = registry.getTask(scopeId ?? '');
      const project = task ? registry.getProject(task.projectId) : undefined;
      if (task) where = { projectId: task.projectId, taskId: task.id, name: `${project?.name ?? task.projectId} / ${task.name}`, projectDirectory: project?.defaultDirectory };
    }
    if (!where) {
      orphaned.push({ scope, scopeId, clusters: group.length });
      continue;
    }
    const chosen = [...group].sort((a, b) => b.strongest - a.strongest).slice(0, cap);
    const { name, ...place } = where;
    readers.push({
      scope,
      scopeId,
      ...place,
      title: `Knowledge consolidation: ${name} (${chosen.length} cluster${chosen.length === 1 ? '' : 's'})`,
      clusters: chosen,
    });
  }
  readers.sort((a, b) => Number(b.scope === 'global') - Number(a.scope === 'global') || b.clusters.length - a.clusters.length);
  return { readers, orphaned };
}

/**
 * The server's consolidation, configured from the `consolidation` key of
 * `~/.synagent/plugins/knowledge-base.json`, its state beside the knowledge
 * database. Call after the plugins are loaded: they install the base's own
 * configuration, whose database path this follows.
 */
export async function createKnowledgeConsolidation(manager: Parameters<typeof sessionManagerRuns>[0]): Promise<KnowledgeConsolidation> {
  const dbPath = getKnowledgeConfig().dbPath;
  const config = resolveConsolidationConfig(await loadPluginConfig('knowledge-base'), process.env, dbPath);
  return new KnowledgeConsolidation({
    config,
    store: new ConsolidationStateStore(config.stateFile, dbPath),
    runs: sessionManagerRuns(manager),
  });
}

/** The pass's runs as workflow sessions of this server. */
export function sessionManagerRuns(manager: {
  createWorkflowSession(params: {
    workflowId: string;
    projectId: string;
    taskId: string;
    title: string;
    connectionId: string;
    params: Record<string, unknown>;
  }): Promise<string>;
  getSession(id: string): { getSnapshot(): { status: string } } | null;
}): ConsolidationRuns {
  return {
    start: (run) => manager.createWorkflowSession({
      workflowId: CONSOLIDATION_WORKFLOW_ID,
      projectId: run.projectId,
      taskId: run.taskId,
      title: run.title,
      connectionId: run.connectionId,
      params: {
        clusters: run.clusters,
        mainConnection: run.connectionId,
        ...(run.projectDirectory ? { projectFolder: run.projectDirectory } : {}),
      },
    }),
    status: (id) => manager.getSession(id)?.getSnapshot().status ?? 'gone',
    workflowTakesClusters: async () => {
      const workflow = await WorkflowService.getWorkflow(CONSOLIDATION_WORKFLOW_ID);
      return !!workflow?.inputParameters?.some((p) => p.name === 'clusters');
    },
    resolveConnection: async (configured) => {
      const id = configured ?? (await ConnectionService.getDefaultExecutorConnectionId());
      if (!id) {
        return { error: 'No connection to run it on: set consolidation.connectionId in ~/.synagent/plugins/knowledge-base.json, or star a default connection.' };
      }
      const connection = await ConnectionService.getConnection(id);
      if (!connection) return { error: `The connection '${id}' does not exist.` };
      // Skipped rather than started 25 runs that would each fail on it.
      if (connection.active === false) return { error: `The connection '${connection.name || id}' is deactivated.` };
      return { id };
    },
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}
