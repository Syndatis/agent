/**
 * Scheduled jobs: a timer, or a condition checked every few minutes (a hook),
 * that writes to a session or starts a chat when it fires. The scheduler lives
 * on the server (server `services/JobScheduler.ts`); core holds the contract
 * the job tools call. Without a server the tools say jobs are unavailable.
 */

/** When a job acts. */
export type JobTrigger =
  /** Once, at an ISO time. */
  | { kind: 'at'; at: string }
  /** Every so many minutes. */
  | { kind: 'every'; minutes: number }
  /** A 5-field cron expression, in the server's local time. */
  | { kind: 'cron'; schedule: string }
  /** A command run every so many minutes; the job fires on what it answers. */
  | {
    kind: 'hook';
    minutes: number;
    command: string;
    cwd: string;
    /**
     * `success`: it exits 0. `failure`: it exits with anything else.
     * `change`: its output differs from the last check's (the first check only records it).
     */
    when: JobHookCondition;
    timeoutSeconds: number;
  };

export type JobHookCondition = 'success' | 'failure' | 'change';

/** What a job does when it fires. */
export type JobAction =
  /** Write to a session, as a message that waits for its turn to end. */
  | { kind: 'message'; sessionId: string; prompt: string }
  /** Start a new chat. */
  | { kind: 'chat'; prompt: string; connectionId?: string; projectDirectory?: string };

/** `fired`: the action was carried out. `skipped`: it was due but held back. */
export interface JobRun {
  at: string;
  outcome: 'fired' | 'skipped' | 'error';
  /** Why it was skipped or failed. */
  note?: string;
  /** The session it wrote to or started. */
  sessionId?: string;
}

export type JobStatus = 'active' | 'paused' | 'finished';

export interface Job {
  id: string;
  name: string;
  projectId: string;
  taskId: string;
  trigger: JobTrigger;
  action: JobAction;
  /** Fire again after the first time. Always true of `every` and `cron`, unless `maxRuns` ends them. */
  repeat: boolean;
  /** Finish after firing this many times. */
  maxRuns?: number;
  status: JobStatus;
  /** Why it is paused or finished, when the scheduler decided it. */
  statusNote?: string;
  createdAt: string;
  /** The session that created it; absent when the user did. */
  createdBy?: string;
  /** When it is next looked at: a timer's next firing, a hook's next check. */
  nextAt?: string;
  fireCount: number;
  /** A hook's last check. */
  lastCheck?: { at: string; exitCode: number | null; met: boolean; output: string; error?: string };
  /** Newest first, a few of them. */
  runs: JobRun[];
}

export interface JobInput {
  name: string;
  trigger: { kind: string } & Record<string, unknown>;
  action: { kind: string } & Record<string, unknown>;
  repeat?: boolean;
  maxRuns?: number;
  projectId?: string;
  taskId?: string;
}

export interface JobChanges {
  name?: string;
  prompt?: string;
  status?: 'active' | 'paused';
}

/** The job tools' side of the scheduler. The caller is the session in context, never an argument. */
export interface JobsProvider {
  create(input: JobInput): Promise<Job>;
  /** The jobs the calling session may see: its project's, or every one from General. */
  list(): Promise<Job[]>;
  update(id: string, changes: JobChanges): Promise<Job>;
  remove(id: string): Promise<void>;
}

let provider: JobsProvider | undefined;

export function setJobsProvider(next: JobsProvider | undefined): void {
  provider = next;
}

export function getJobsProvider(): JobsProvider | undefined {
  return provider;
}

/** A job's trigger in words, for tool answers and lists. */
export function describeJobTrigger(trigger: JobTrigger): string {
  switch (trigger.kind) {
    case 'at': return `once at ${trigger.at}`;
    case 'every': return `every ${trigger.minutes} min`;
    case 'cron': return `cron ${trigger.schedule}`;
    case 'hook': return `every ${trigger.minutes} min, when \`${trigger.command}\` ${
      trigger.when === 'success' ? 'succeeds' : trigger.when === 'failure' ? 'fails' : 'answers something new'}`;
  }
}
