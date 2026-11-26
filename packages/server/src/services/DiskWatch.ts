/**
 * Watches the disks the harness stores data on (`~/.synagent`, the paths in
 * `~/.synagent/disk.json`, the directories sessions work in) and, when one has
 * less than `thresholdPercent` free (5 by default), raises the alert
 * (`GET /api/disk`, shown in the sidebar) and starts the `disk-cleanup`
 * maintenance workflow for it. Its agent removes only through the guarded
 * `disk_reclaim` (core `services/disk-space.ts`).
 *
 * - The settings are read again on every check, so a change applies without a
 *   restart. `SYNDATIS_DISK_WATCH_DISABLED=1` turns the schedule off.
 * - One cleanup at a time; a disk's next automatic one waits
 *   `cooldownMinutes` after its last, so a disk the cleanup cannot fix is not
 *   cleaned over and over. The runs are kept in `~/.synagent/disk-watch.json`.
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomic } from '@syndatis-agent/core/lib/atomic-write';
import {
  FileService,
  GENERAL_PROJECT_ID,
  defaultTaskId,
  loadDiskConfig,
  measureDisks,
  storageRoots,
  type DiskConfig,
  type DiskUsage,
} from '@syndatis-agent/core/services';

import { conflict, notFound } from '../server/http-error.js';

import { maintenanceRunStatus, resolveMaintenanceConnection, type MaintenanceSessions } from './maintenance-runs.js';

export const DISK_CLEANUP_WORKFLOW_ID = 'disk-cleanup';

/** The first check waits this long after startup, out of the way of resuming sessions. */
const STARTUP_DELAY_MS = 60_000;
/** Cleanups kept in the state file. */
const KEEP_RUNS = 20;

export interface DiskCleanupRun {
  device: string;
  mount: string;
  trigger: 'auto' | 'manual';
  startedAt: string;
  sessionId?: string;
  /** Why it could not start. */
  error?: string;
}

export interface DiskReading extends DiskUsage {
  low: boolean;
}

export interface DiskStatus {
  enabled: boolean;
  checkedAt?: string;
  config: DiskConfig;
  disks: DiskReading[];
  /** Newest first, each with its session's status ('gone' once the server no longer has it loaded). */
  cleanups: Array<DiskCleanupRun & { status: string }>;
  error?: string;
}

export interface DiskCleanupRuns {
  start(run: { title: string; connectionId: string; disk: Record<string, unknown> }): Promise<string>;
  status(sessionId: string): string;
  resolveConnection(configured?: string): Promise<{ id: string } | { error: string }>;
}

export interface DiskWatchOptions {
  runs: DiskCleanupRuns;
  stateFile?: string;
  loadConfig?: () => Promise<DiskConfig>;
  roots?: (config: DiskConfig) => Promise<string[]>;
  measure?: (paths: string[]) => Promise<DiskUsage[]>;
  now?: () => number;
  scheduled?: boolean;
}

/** The disks as last measured. */
interface DiskMeasurement {
  checkedAt: string;
  config: DiskConfig;
  disks: DiskReading[];
  error?: string;
}

const round = (value: number) => Math.round(value * 10) / 10;
const gigabytes = (bytes: number) => round(bytes / 1e9);

export class DiskWatch {
  private readonly runs: DiskCleanupRuns;
  private readonly stateFile: string;
  private readonly loadConfig: () => Promise<DiskConfig>;
  private readonly roots: (config: DiskConfig) => Promise<string[]>;
  private readonly measure: (paths: string[]) => Promise<DiskUsage[]>;
  private readonly now: () => number;
  private readonly scheduled: boolean;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private checking?: Promise<DiskStatus>;
  private reading?: DiskMeasurement;
  private history?: DiskCleanupRun[];
  private starting: Promise<unknown> = Promise.resolve();

  constructor(options: DiskWatchOptions) {
    this.runs = options.runs;
    this.stateFile = options.stateFile ?? path.join(FileService.getSynagentDir(), 'disk-watch.json');
    this.loadConfig = options.loadConfig ?? (() => loadDiskConfig());
    this.roots = options.roots ?? storageRoots;
    this.measure = options.measure ?? measureDisks;
    this.now = options.now ?? Date.now;
    this.scheduled = options.scheduled ?? process.env.SYNDATIS_DISK_WATCH_DISABLED !== '1';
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
      void this.check()
        .catch((err) => console.warn('[disk] check failed:', err))
        .finally(() => this.schedule((this.reading?.config.checkMinutes ?? 5) * 60_000));
    }, delay);
    this.timer.unref?.();
  }

  /** Measure now and start a cleanup for a low disk when one is due. */
  check(): Promise<DiskStatus> {
    this.checking ??= this.measureAndAct().finally(() => { this.checking = undefined; });
    return this.checking;
  }

  /** Measure the disks and keep the reading; starts nothing. */
  private async read(): Promise<DiskMeasurement> {
    const config = await this.loadConfig();
    let disks: DiskReading[] = [];
    let error: string | undefined;
    try {
      disks = (await this.measure(await this.roots(config)))
        .map((disk) => ({ ...disk, low: config.enabled && disk.freePercent < config.thresholdPercent }));
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    this.reading = { checkedAt: new Date(this.now()).toISOString(), config, disks, ...(error ? { error } : {}) };
    return this.reading;
  }

  private async measureAndAct(): Promise<DiskStatus> {
    const { config, disks } = await this.read();
    const low = disks.filter((disk) => disk.low).sort((a, b) => a.freePercent - b.freePercent);
    for (const disk of low) {
      console.warn(`[disk] ${disk.mount} is low: ${gigabytes(disk.freeBytes)} GB free (${round(disk.freePercent)}%, threshold ${config.thresholdPercent}%).`);
    }
    if (low.length > 0) {
      await this.exclusive(async () => {
        if (await this.cleanupInFlight()) return;
        const due = await this.dueFor(low, config);
        if (due) await this.startCleanup(due, config, 'auto');
      });
    }
    return this.status();
  }

  /**
   * Start a cleanup now: of `device`, else of the disk with the least free
   * space. It does not wait for the disk to be low, nor for the cooldown.
   */
  cleanupNow(device?: string): Promise<DiskCleanupRun> {
    return this.exclusive(async () => {
      if (await this.cleanupInFlight()) throw conflict('A disk cleanup is already running.');
      const { config, disks } = await this.read();
      const disk = device ? disks.find((d) => d.device === device) : [...disks].sort((a, b) => a.freePercent - b.freePercent)[0];
      if (!disk) throw notFound(device ? `No watched disk '${device}'.` : 'No watched disk.');
      return this.startCleanup(disk, config, 'manual');
    });
  }

  /**
   * Runs `task` after every start decision before it: deciding whether a
   * cleanup is running and starting one happen together, so a check and a
   * "Clean up now" (or two of either) never both start one.
   */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.starting.then(task, task);
    this.starting = run.catch(() => undefined);
    return run;
  }

  async status(): Promise<DiskStatus> {
    const config = this.reading?.config ?? await this.loadConfig();
    const cleanups = (await this.loadHistory()).map((run) => ({
      ...run,
      status: run.sessionId ? this.runs.status(run.sessionId) : 'not started',
    }));
    return {
      enabled: config.enabled,
      ...(this.reading ? { checkedAt: this.reading.checkedAt } : {}),
      config,
      disks: this.reading?.disks ?? [],
      cleanups,
      ...(this.reading?.error ? { error: this.reading.error } : {}),
    };
  }

  private async cleanupInFlight(): Promise<boolean> {
    return (await this.loadHistory()).some((run) => {
      if (!run.sessionId) return false;
      const status = this.runs.status(run.sessionId);
      return status === 'running' || status === 'waiting-input';
    });
  }

  /** The lowest disk whose last cleanup is older than the cooldown. */
  private async dueFor(low: DiskReading[], config: DiskConfig): Promise<DiskReading | undefined> {
    const history = await this.loadHistory();
    return low.find((disk) => {
      const last = history.find((run) => run.device === disk.device);
      return !last || this.now() - Date.parse(last.startedAt) >= config.cooldownMinutes * 60_000;
    });
  }

  private async startCleanup(disk: DiskReading, config: DiskConfig, trigger: DiskCleanupRun['trigger']): Promise<DiskCleanupRun> {
    const run: DiskCleanupRun = { device: disk.device, mount: disk.mount, trigger, startedAt: new Date(this.now()).toISOString() };
    const connection = await this.runs.resolveConnection(config.connectionId);
    if ('error' in connection) {
      run.error = connection.error;
    } else {
      const target = Math.min(50, Math.max(config.thresholdPercent * 2, trigger === 'manual' ? disk.freePercent + 5 : 0));
      try {
        run.sessionId = await this.runs.start({
          title: `Disk cleanup · ${disk.mount} (${round(disk.freePercent)}% free)`,
          connectionId: connection.id,
          disk: {
            device: disk.device,
            mount: disk.mount,
            paths: disk.paths,
            freeGB: gigabytes(disk.freeBytes),
            totalGB: gigabytes(disk.totalBytes),
            freePercent: round(disk.freePercent),
            thresholdPercent: config.thresholdPercent,
            targetFreePercent: round(target),
          },
        });
      } catch (err) {
        run.error = err instanceof Error ? err.message : String(err);
      }
    }
    if (run.error) console.warn(`[disk] Could not start a cleanup of ${disk.mount}: ${run.error}`);
    else console.warn(`[disk] Started a cleanup of ${disk.mount}: ${run.sessionId}`);
    await this.record(run);
    return run;
  }

  private async loadHistory(): Promise<DiskCleanupRun[]> {
    if (this.history) return this.history;
    try {
      const parsed = JSON.parse(await fs.readFile(this.stateFile, 'utf8')) as { cleanups?: unknown };
      this.history = Array.isArray(parsed.cleanups) ? (parsed.cleanups as DiskCleanupRun[]) : [];
    } catch {
      this.history = [];
    }
    return this.history;
  }

  private async record(run: DiskCleanupRun): Promise<void> {
    const history = [run, ...(await this.loadHistory())].slice(0, KEEP_RUNS);
    this.history = history;
    try {
      await fs.mkdir(path.dirname(this.stateFile), { recursive: true });
      await writeFileAtomic(this.stateFile, `${JSON.stringify({ cleanups: history }, null, 2)}\n`);
    } catch (err) {
      // A full disk is exactly when this can fail; the run still goes on.
      console.warn('[disk] Could not save the cleanup record:', err);
    }
  }
}

/** Cleanups as maintenance workflow sessions of this server, filed under General. */
export function sessionManagerDiskRuns(manager: MaintenanceSessions): DiskCleanupRuns {
  return {
    start: (run) => manager.createWorkflowSession({
      workflowId: DISK_CLEANUP_WORKFLOW_ID,
      projectId: GENERAL_PROJECT_ID,
      taskId: defaultTaskId(GENERAL_PROJECT_ID),
      title: run.title,
      connectionId: run.connectionId,
      params: { disk: JSON.stringify(run.disk), mainConnection: run.connectionId },
    }),
    status: (id) => maintenanceRunStatus(manager, id),
    resolveConnection: (configured) => resolveMaintenanceConnection(configured, {
      setting: 'connectionId in ~/.synagent/disk.json',
      workflow: 'the cleanup workflow',
    }),
  };
}
