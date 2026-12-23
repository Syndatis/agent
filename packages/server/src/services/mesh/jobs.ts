/**
 * Commands other instances run here. Each waits for the user's leave when the
 * settings ask for it, then for every hardware queue it named, then runs in a
 * folder of its own under `~/.synagent/mesh/jobs/`.
 */
import { randomUUID } from 'node:crypto';
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';

import { runCommand } from '@syndatis-agent/core/lib/run-command';
import {
  FileService, type HardwareQueueProvider, MESH_JOB_FINAL, type MeshExecutionMode, type MeshJob, type MeshJobRequest, type MeshJobView,
  readJsonFile, writeJsonFile,
} from '@syndatis-agent/core/services';

import type { NativePermissions } from '../NativePermissions.js';

import { type MeshCaller, MeshRequestError } from './router.js';

const MAX_COMMAND_CHARS = 32_000;
const MAX_FILES_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Output one answer carries. */
const READ_BYTES = 24_000;
const MAX_UNFINISHED_PER_NODE = 16;
const MAX_RUNNING = 8;
const KEEP_JOBS = 100;
/** A job that has waited this long for approval and hardware is given up. */
const MAX_WAIT_MS = 24 * 60 * 60_000;
/** One request's longest wait; the asking side repeats it. */
const MAX_JOB_WAIT_MS = 45_000;

/**
 * What a job inherits from the server's environment. The rest stays out: the
 * server's holds its session secret, launch token and provider keys.
 */
const PASSED_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_\w+|TZ|XDG_RUNTIME_DIR|LD_LIBRARY_PATH|DYLD_LIBRARY_PATH|CUDA_HOME|CUDA_PATH|ROCM_\w+|HIP_PATH|HSA_\w+|VK_\w+|HF_HOME|HF_HUB_CACHE|SystemRoot|SYSTEMROOT|ComSpec|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|ProgramFiles|ProgramData|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/;

/** Hides the accelerators from a job that did not queue for them. */
const NO_GPU = { CUDA_VISIBLE_DEVICES: '', HIP_VISIBLE_DEVICES: '-1', ROCR_VISIBLE_DEVICES: '-1', GGML_VK_VISIBLE_DEVICES: '' };

export function jobEnvironment(env: NodeJS.ProcessEnv, folder: string, job: Pick<MeshJob, 'id' | 'resources'>): NodeJS.ProcessEnv {
  const passed = Object.fromEntries(Object.entries(env).filter(([name]) => PASSED_ENV.test(name)));
  const gpu = job.resources.some((r) => r.resource === 'gpu');
  return { ...passed, TMPDIR: folder, TMP: folder, TEMP: folder, SYNDATIS_MESH_JOB: job.id, ...(gpu ? {} : NO_GPU) };
}

interface LiveJob {
  job: MeshJob;
  timeoutMs: number;
  stop: AbortController;
  /** Set when a caller cancelled it, so the end is told apart from a shutdown. */
  cancelled?: boolean;
  watchers: Set<() => void>;
  log?: WriteStream;
}

export interface MeshJobsOptions {
  root?: string;
  queue: () => HardwareQueueProvider | undefined;
  permissions: Pick<NativePermissions, 'authorize'>;
  policy: (nodeId: string) => { mode: MeshExecutionMode; resources: string[] };
  onChange?: () => void;
}

export class MeshJobs {
  private readonly root: string;
  private readonly jobs = new Map<string, LiveJob>();
  private running = 0;
  private readonly slots: Array<() => void> = [];
  private stopping = false;

  constructor(private readonly options: MeshJobsOptions) {
    this.root = options.root ?? join(FileService.getSynagentDir(), 'mesh', 'jobs');
  }

  /** Read the jobs on file. One a previous server run left unfinished ended with it. */
  async load(): Promise<void> {
    const names = await readdir(this.root).catch(() => [] as string[]);
    for (const name of names) {
      const read = await readJsonFile(join(this.root, name, 'job.json'));
      const job = read.state === 'ok' ? read.value as MeshJob : undefined;
      if (!job || job.id !== name || this.jobs.has(name)) continue;
      if (!MESH_JOB_FINAL.has(job.status)) {
        Object.assign(job, { status: 'interrupted', note: 'The instance restarted before it finished.', finishedAt: new Date().toISOString() });
        await this.save(job);
      }
      this.jobs.set(name, { job, timeoutMs: 0, stop: new AbortController(), watchers: new Set() });
    }
    await this.prune();
  }

  list(): MeshJob[] {
    return [...this.jobs.values()].map(({ job }) => structuredClone(job)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async start(from: MeshCaller, input: unknown): Promise<MeshJob> {
    if (this.stopping) throw new MeshRequestError('That instance is shutting down.');
    const policy = this.options.policy(from.id);
    if (policy.mode === 'off') throw new MeshRequestError('That instance does not run commands for others. Its user can allow it under Mesh.');
    const request = parseRequest(input);
    const refused = request.resources.find((r) => !policy.resources.includes(r.resource));
    if (refused) throw new MeshRequestError(`That instance does not offer '${refused.resource}'. It offers: ${policy.resources.join(', ') || 'no hardware queue'}.`);
    const queue = this.options.queue();
    for (const { resource, slots } of request.resources) {
      if (!queue) throw new MeshRequestError('That instance has no hardware queue.');
      if (slots > queue.capacityOf(resource)) throw new MeshRequestError(`'${resource}' has ${queue.capacityOf(resource)} slot(s) there; ${slots} were asked for.`);
    }
    const unfinished = [...this.jobs.values()].filter(({ job }) => job.from.id === from.id && !MESH_JOB_FINAL.has(job.status));
    if (unfinished.length >= MAX_UNFINISHED_PER_NODE) throw new MeshRequestError(`${unfinished.length} commands from this instance are still unfinished there. Wait for one or cancel it.`);

    const job: MeshJob = {
      id: `mj_${randomUUID()}`, from: { ...from }, command: request.command, ...(request.label ? { label: request.label } : {}),
      resources: request.resources, status: policy.mode === 'ask' ? 'awaiting-approval' : 'queued', createdAt: new Date().toISOString(), outputBytes: 0,
    };
    const live: LiveJob = { job, timeoutMs: request.timeoutSeconds * 1_000, stop: new AbortController(), watchers: new Set() };
    this.jobs.set(job.id, live);
    try {
      const work = this.workFolder(job.id);
      await mkdir(work, { recursive: true, mode: 0o700 });
      for (const [name, text] of Object.entries(request.files)) {
        const file = join(work, name);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text);
      }
      await writeFile(this.logFile(job.id), '');
      await this.save(job);
    } catch (error) {
      this.jobs.delete(job.id);
      await rm(join(this.root, job.id), { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    void this.run(live, policy.mode, Object.keys(request.files));
    return structuredClone(job);
  }

  /** `node` limits it to that node's own jobs; the owner of this instance sees all. */
  async view(id: string, options: { node?: string; waitMs?: number; offset?: number } = {}): Promise<Omit<MeshJobView, 'instance'>> {
    const live = this.find(id, options.node);
    const waitMs = Math.min(Math.max(0, options.waitMs ?? 0), MAX_JOB_WAIT_MS);
    if (waitMs > 0 && !MESH_JOB_FINAL.has(live.job.status)) {
      await new Promise<void>((resolve) => {
        const done = () => {
          if (!MESH_JOB_FINAL.has(live.job.status) && Date.now() < until) return;
          clearTimeout(timer);
          live.watchers.delete(done);
          resolve();
        };
        const until = Date.now() + waitMs;
        const timer = setTimeout(() => { live.watchers.delete(done); resolve(); }, waitMs);
        live.watchers.add(done);
      });
    }
    return { job: structuredClone(live.job), ...(await this.readOutput(id, options.offset)) };
  }

  cancel(id: string, node?: string): MeshJob {
    const live = this.find(id, node);
    if (!MESH_JOB_FINAL.has(live.job.status)) {
      live.cancelled = true;
      live.stop.abort(new Error('cancelled'));
    }
    return structuredClone(live.job);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const open = [...this.jobs.values()].filter(({ job }) => !MESH_JOB_FINAL.has(job.status));
    const ended = open.map((live) => new Promise<void>((resolve) => {
      const check = () => { if (MESH_JOB_FINAL.has(live.job.status)) resolve(); };
      live.watchers.add(check);
      setTimeout(resolve, 5_000).unref();
    }));
    for (const live of open) live.stop.abort(new Error('shutdown'));
    await Promise.all(ended);
  }

  // ---- one job ----

  private async run(live: LiveJob, mode: MeshExecutionMode, files: string[]): Promise<void> {
    const { job } = live;
    const signal = live.stop.signal;
    const queue = this.options.queue();
    const grants: string[] = [];
    let slot = false;
    const giveUp = setTimeout(() => live.stop.abort(new Error('waited too long')), MAX_WAIT_MS);
    giveUp.unref();
    try {
      const verdict = await this.options.permissions.authorize({
        // As the native call it amounts to, so the user's shell rules and the decision review hold for it.
        name: 'shell_exec',
        // An instance picks its own name; the id is the part it cannot choose.
        description: `${job.from.name} (${job.from.id.slice(0, 8)}) asks over the mesh to run this command here${job.label ? `: ${job.label}` : '.'}`,
        arguments: {
          command: job.command, cwd: this.workFolder(job.id),
          ...(job.resources.length ? { hardware: job.resources.map((r) => `${r.resource}${r.slots > 1 ? ` x${r.slots}` : ''}`).join(', ') } : {}),
          ...(files.length ? { files } : {}),
        },
      }, {
        id: `mesh:${job.from.id}`, title: `Mesh: ${job.from.name}`, userMessages: () => [],
        waiting: (waiting) => { if (waiting) this.update(live, { status: 'awaiting-approval' }); },
        ...(mode === 'ask' ? { ask: 'A command from another instance runs here only when you allow it.' } : {}),
      }, signal);
      signal.throwIfAborted();
      if (!verdict.allowed) {
        this.finish(live, { status: 'denied', note: verdict.reason ?? 'The user of that instance refused it.' });
        return;
      }
      // Always in the same order, so two jobs that need the same two queues cannot each hold one.
      for (const { resource, slots } of [...job.resources].sort((a, b) => a.resource.localeCompare(b.resource))) {
        this.update(live, { status: 'queued', note: `Waiting for '${resource}'.` });
        const grant = await queue!.acquire(`mesh:${job.from.id}`, resource, {
          // `giveUp` ends the wait through the signal, before the queue would.
          slots, signal, timeoutMs: 2 * MAX_WAIT_MS, label: `mesh: ${job.from.name}${job.label ? `, ${job.label}` : ''}`,
        });
        grants.push(grant.id);
      }
      this.update(live, { status: 'queued', note: undefined });
      await this.takeSlot(signal);
      slot = true;
      clearTimeout(giveUp);
      this.update(live, { status: 'running', startedAt: new Date().toISOString(), note: undefined });
      const folder = this.workFolder(job.id);
      live.log = createWriteStream(this.logFile(job.id), { flags: 'a' });
      live.log.on('error', (error) => console.warn(`[mesh] could not write the output of ${job.id}:`, error.message));
      const result = await runCommand({
        command: job.command, shell: true, limitMemory: true, cwd: folder, env: jobEnvironment(process.env, folder, job),
        timeoutMs: live.timeoutMs, signal, maxOutputChars: 2, onOutput: (text) => this.record(live, text),
      });
      await new Promise<void>((resolve) => { live.log!.end(resolve); live.log!.once('error', () => resolve()); });
      if (result.stoppedBy === 'interrupt') signal.throwIfAborted();
      this.finish(live, {
        status: result.exitCode === 0 && !result.stoppedBy ? 'done' : 'failed',
        exitCode: result.exitCode, ...(result.signal ? { signal: result.signal } : {}),
        note: result.spawnError ?? (result.stoppedBy === 'timeout' ? `Stopped after ${live.timeoutMs / 1_000} seconds.` : undefined),
      });
    } catch (error) {
      if (live.cancelled) this.finish(live, { status: 'cancelled', note: 'Cancelled.' });
      else if (this.stopping) this.finish(live, { status: 'interrupted', note: 'The instance shut down before it finished.' });
      else if (signal.aborted) this.finish(live, { status: 'failed', note: 'It waited a day for approval or hardware and was given up.' });
      else this.finish(live, { status: 'failed', note: error instanceof Error ? error.message : String(error) });
    } finally {
      clearTimeout(giveUp);
      for (const id of grants) queue?.release(id);
      if (slot) this.freeSlot();
      void this.prune();
    }
  }

  private record(live: LiveJob, text: string): void {
    const bytes = Buffer.byteLength(text);
    const { job } = live;
    if (job.outputBytes >= MAX_OUTPUT_BYTES) return;
    if (job.outputBytes + bytes > MAX_OUTPUT_BYTES) {
      const mark = '\n[output beyond 64 MB was not kept]\n';
      live.log?.write(mark);
      job.outputBytes = MAX_OUTPUT_BYTES;
      return;
    }
    live.log?.write(text);
    job.outputBytes += bytes;
  }

  private async takeSlot(signal: AbortSignal): Promise<void> {
    if (this.running < MAX_RUNNING) {
      this.running += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const take = () => {
        signal.removeEventListener('abort', leave);
        this.running += 1;
        resolve();
      };
      const leave = () => {
        this.slots.splice(this.slots.indexOf(take), 1);
        reject(signal.reason instanceof Error ? signal.reason : new Error('interrupted'));
      };
      this.slots.push(take);
      signal.addEventListener('abort', leave, { once: true });
    });
  }

  private freeSlot(): void {
    this.running -= 1;
    this.slots.shift()?.();
  }

  private finish(live: LiveJob, changes: Partial<MeshJob>): void {
    this.update(live, { ...changes, finishedAt: new Date().toISOString() });
  }

  private update(live: LiveJob, changes: Partial<MeshJob>): void {
    Object.assign(live.job, changes);
    if (live.job.note === undefined) delete live.job.note;
    void this.save(live.job).catch((error) => console.warn(`[mesh] could not record ${live.job.id}:`, error instanceof Error ? error.message : error));
    for (const watcher of [...live.watchers]) watcher();
    this.options.onChange?.();
  }

  private find(id: string, node?: string): LiveJob {
    const live = this.jobs.get(id);
    if (!live || (node !== undefined && live.job.from.id !== node)) throw new MeshRequestError(`No job '${id}' there.`, 404);
    return live;
  }

  private async readOutput(id: string, offset?: number): Promise<{ output: string; offset: number; nextOffset: number }> {
    const file = this.logFile(id);
    const size = (await stat(file).catch(() => undefined))?.size ?? 0;
    const from = Math.min(offset ?? Math.max(0, size - READ_BYTES), size);
    const length = Math.min(READ_BYTES, size - from);
    if (length <= 0) return { output: '', offset: from, nextOffset: from };
    const handle = await open(file, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, from);
      return { output: buffer.toString('utf8', 0, bytesRead), offset: from, nextOffset: from + bytesRead };
    } finally {
      await handle.close();
    }
  }

  private workFolder(id: string): string { return join(this.root, id, 'work'); }
  private logFile(id: string): string { return join(this.root, id, 'output.log'); }
  private save(job: MeshJob): Promise<void> { return writeJsonFile(join(this.root, job.id, 'job.json'), job); }

  /** Forget the oldest finished jobs and delete their folders. */
  private async prune(): Promise<void> {
    const finished = [...this.jobs.values()].filter(({ job }) => MESH_JOB_FINAL.has(job.status))
      .sort((a, b) => b.job.createdAt.localeCompare(a.job.createdAt));
    for (const { job } of finished.slice(KEEP_JOBS)) {
      this.jobs.delete(job.id);
      await rm(join(this.root, job.id), { recursive: true, force: true }).catch(() => {});
    }
  }
}

function parseRequest(input: unknown): Required<Pick<MeshJobRequest, 'command' | 'files' | 'timeoutSeconds'>> & { label?: string; resources: MeshJob['resources'] } {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const refuse = (message: string): never => { throw new MeshRequestError(message, 400); };
  const command = typeof raw.command === 'string' ? raw.command : '';
  if (!command.trim() || command.length > MAX_COMMAND_CHARS || command.includes('\0')) refuse(`The command must be text of at most ${MAX_COMMAND_CHARS} characters.`);
  const resources = new Map<string, number>();
  for (const item of Array.isArray(raw.resources) ? raw.resources as Array<Record<string, unknown>> : []) {
    const slots = item?.slots === undefined ? 1 : Number(item.slots);
    if (typeof item?.resource !== 'string' || !/^[\w.-]{1,40}$/.test(item.resource) || !Number.isInteger(slots) || slots < 1) refuse('Each resource needs a name and a number of slots.');
    resources.set(item.resource as string, Math.max(resources.get(item.resource as string) ?? 0, slots));
  }
  const files: Record<string, string> = {};
  let bytes = 0;
  for (const [name, text] of Object.entries((raw.files ?? {}) as Record<string, unknown>)) {
    const path = normalize(name);
    if (typeof text !== 'string' || !name || name.includes('\0') || isAbsolute(path) || /^[A-Za-z]:/.test(path) || path === '.' || path.split(sep).includes('..')) refuse(`'${name}' is not a file inside the job's folder.`);
    bytes += Buffer.byteLength(text as string);
    files[path] = text as string;
  }
  if (bytes > MAX_FILES_BYTES) refuse('The files are over 4 MB together.');
  const timeout = Number(raw.timeoutSeconds ?? 3_600);
  return {
    command, files, resources: [...resources].map(([resource, slots]) => ({ resource, slots })),
    timeoutSeconds: Number.isFinite(timeout) && timeout >= 1 ? Math.min(Math.floor(timeout), 86_400) : 3_600,
    ...(typeof raw.label === 'string' && raw.label.trim() ? { label: raw.label.trim().slice(0, 120) } : {}),
  };
}
