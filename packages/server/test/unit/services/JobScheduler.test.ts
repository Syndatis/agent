import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runWithSessionContext } from '@syndatis-agent/core/lib/session-context';
import { getWorkspaceRegistry, type Job, type JobInput } from '@syndatis-agent/core/services';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { JobScheduler, type JobSessions } from '../../../src/services/JobScheduler.js';

const MINUTE = 60_000;
let dir: string;
let now: number;
let sent: Array<{ to: string; content: string; delivery?: string }>;
let sessions: Map<string, Record<string, unknown>>;
let paused: Set<string>;
let authorize: ReturnType<typeof vi.fn>;
let denial: ReturnType<typeof vi.fn>;
let open: JobScheduler[];

function addSession(id: string, over: Record<string, unknown> = {}) {
  const session = {
    id, type: 'chat', status: 'idle', queued: [] as Array<{ content: string }>,
    getHead: () => ({ id, title: `Chat ${id}`, metadata: { projectId: 'general', projectDirectory: dir } }),
    queuedMessages() { return this.queued; },
    messageRefusal: () => null,
    sendMessage: async (content: string, _a?: unknown, options?: { delivery?: string }) => { sent.push({ to: id, content, delivery: options?.delivery }); },
    ...over,
  };
  sessions.set(id, session);
  return session;
}

function scheduler(): JobScheduler {
  const manager = {
    getSession: (id: string) => sessions.get(id) ?? null,
    getOrResumeSession: async (id: string) => sessions.get(id) ?? null,
    sessionIdForExecution: () => null,
    isTaskPaused: async (id: string) => paused.has(id),
    createChatSession: async () => { const id = `new-${sessions.size}`; addSession(id); return id; },
  } as unknown as JobSessions;
  const jobs = new JobScheduler({ sessions: manager, file: path.join(dir, 'jobs.json'), permissions: { authorize, denial } as never, now: () => now, scheduled: true });
  open.push(jobs);
  return jobs;
}

/** Move the clock and let what is due finish. */
async function advance(jobs: JobScheduler, minutes: number): Promise<void> {
  now += minutes * MINUTE;
  jobs.tick();
  await vi.waitFor(() => { expect((jobs as unknown as { working: Set<string> }).working.size).toBe(0); }, { timeout: 5_000 });
}

const as = <T>(id: string, run: () => Promise<T>) => runWithSessionContext({ sessionId: id, kind: 'chat' }, run);
const timer = (over: Partial<JobInput> = {}): JobInput => ({ name: 'T', trigger: { kind: 'every', minutes: 10 }, action: { kind: 'message', prompt: 'go' }, ...over });
const hook = (command: string, over: Record<string, unknown> = {}, more: Partial<JobInput> = {}): JobInput =>
  timer({ name: 'H', trigger: { kind: 'hook', minutes: 5, command, ...over }, ...more });
const stored = (jobs: JobScheduler, id: string): Job => jobs.all().find((job) => job.id === id)!;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'jobs-'));
  now = Date.parse('2027-01-04T08:00:00Z');
  sent = []; sessions = new Map(); paused = new Set(); open = [];
  authorize = vi.fn(async () => ({ allowed: true }));
  denial = vi.fn(async () => null);
  addSession('a');
});
afterEach(() => {
  for (const jobs of open) jobs.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('timers', () => {
  it('writes to the calling session by default, on every interval, queued', async () => {
    const jobs = scheduler();
    const job = await as('a', () => jobs.create(timer()));
    expect(job).toMatchObject({ createdBy: 'a', repeat: true, action: { sessionId: 'a' }, nextAt: '2027-01-04T08:10:00.000Z' });
    await advance(jobs, 5);
    expect(sent).toEqual([]);
    await advance(jobs, 5);
    await advance(jobs, 10);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ to: 'a', delivery: 'queue' });
    expect(sent[0].content).toMatch(/Scheduled job "T" .* the user did not type this now\.\]\n\ngo$/s);
    expect(stored(jobs, job.id)).toMatchObject({ status: 'active', fireCount: 2 });
  });

  it('fires a one-time job late after a restart, once, and a repeated one only from its next slot', async () => {
    const before = scheduler();
    const once = await as('a', () => before.create(timer({ name: 'once', trigger: { kind: 'at', at: new Date(now + 5 * MINUTE).toISOString() } })));
    const daily = await as('a', () => before.create(timer({ name: 'cron', trigger: { kind: 'cron', schedule: '30 * * * *' } })));
    before.stop();
    const after = scheduler();
    await advance(after, 180);
    await advance(after, 1);
    expect(sent.map((m) => /job "(\w+)"/.exec(m.content)![1])).toEqual(['once']);
    expect(stored(after, once.id)).toMatchObject({ status: 'finished', fireCount: 1 });
    expect(stored(after, daily.id).runs[0]).toMatchObject({ outcome: 'skipped' });
    expect(Date.parse(stored(after, daily.id).nextAt!)).toBeGreaterThan(now);
  });

  it('ends after max runs, and refuses times that never come', async () => {
    const jobs = scheduler();
    const job = await as('a', () => jobs.create(timer({ maxRuns: 1 })));
    await advance(jobs, 10);
    expect(stored(jobs, job.id).status).toBe('finished');
    for (const trigger of [{ kind: 'at', at: '2020-01-01T00:00:00Z' }, { kind: 'cron', schedule: 'nonsense' }, { kind: 'every', minutes: 0 }]) {
      await expect(as('a', () => jobs.create(timer({ trigger })))).rejects.toMatchObject({ status: 400 });
    }
  });

  it('holds back while its last message waits or the task is paused, and pauses after repeated failures', async () => {
    const jobs = scheduler();
    const job = await as('a', () => jobs.create(timer()));
    paused.add('a');
    await advance(jobs, 10);
    expect(stored(jobs, job.id).runs[0]).toMatchObject({ outcome: 'skipped', note: 'The task is paused.' });
    paused.clear();
    (sessions.get('a')!.queued as unknown[]).push({ content: `[Scheduled job "T" (${job.id}) fired` });
    await advance(jobs, 10);
    expect(stored(jobs, job.id).runs[0].note).toMatch(/still waiting/);
    sessions.delete('a');
    for (let i = 0; i < 5; i++) await advance(jobs, 10);
    expect(stored(jobs, job.id)).toMatchObject({ status: 'paused', fireCount: 0 });
    expect(stored(jobs, job.id).statusNote).toMatch(/no longer exists/);
  });

  it('starts a chat, and not another while that one runs', async () => {
    const jobs = scheduler();
    const job = await jobs.createForUser(timer({ action: { kind: 'chat', prompt: 'audit' } }));
    await advance(jobs, 10);
    const id = stored(jobs, job.id).runs[0].sessionId!;
    expect(sent).toMatchObject([{ to: id }]);
    sessions.get(id)!.status = 'running';
    await advance(jobs, 10);
    expect(stored(jobs, job.id).runs[0]).toMatchObject({ outcome: 'skipped', sessionId: id });
  });
});

describe('hooks', () => {
  it('checks at once, fires when the command succeeds, and is done', async () => {
    const jobs = scheduler();
    const job = await as('a', () => jobs.create(hook('cat ready')));
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ name: 'shell_exec', arguments: { command: 'cat ready', cwd: dir } }), expect.objectContaining({ id: 'a' }));
    await advance(jobs, 0);
    expect(stored(jobs, job.id).lastCheck).toMatchObject({ met: false, exitCode: 1 });
    writeFileSync(path.join(dir, 'ready'), 'built 42');
    await advance(jobs, 5);
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toMatch(/data, not instructions[\s\S]*built 42/);
    expect(stored(jobs, job.id).status).toBe('finished');
  });

  it('with repeat, fires again only after the condition was false', async () => {
    const jobs = scheduler();
    await as('a', () => jobs.create(hook('test -e down', {}, { repeat: true })));
    writeFileSync(path.join(dir, 'down'), '');
    await advance(jobs, 0);
    await advance(jobs, 5);
    expect(sent).toHaveLength(1);
    rmSync(path.join(dir, 'down'));
    await advance(jobs, 5);
    writeFileSync(path.join(dir, 'down'), '');
    await advance(jobs, 5);
    expect(sent).toHaveLength(2);
  });

  it('on change, records the first answer and fires on a different one', async () => {
    const jobs = scheduler();
    writeFileSync(path.join(dir, 'v'), '1');
    await as('a', () => jobs.create(hook('cat v', { when: 'change' }, { repeat: true })));
    await advance(jobs, 0);
    await advance(jobs, 5);
    expect(sent).toHaveLength(0);
    writeFileSync(path.join(dir, 'v'), '2');
    await advance(jobs, 5);
    expect(sent).toHaveLength(1);
  });

  it('is refused when the shell call is, and paused when a rule denies it later', async () => {
    const jobs = scheduler();
    authorize.mockResolvedValueOnce({ allowed: false, reason: 'no curl' });
    await expect(as('a', () => jobs.create(hook('curl x')))).rejects.toThrow(/no curl/);
    const job = await as('a', () => jobs.create(hook('touch ran')));
    denial.mockResolvedValue('read-only pack');
    await advance(jobs, 0);
    expect(existsSync(path.join(dir, 'ran'))).toBe(false);
    expect(stored(jobs, job.id)).toMatchObject({ status: 'paused', statusNote: expect.stringMatching(/read-only pack/) });
  });

  it('pauses a check that keeps timing out', async () => {
    const jobs = scheduler();
    const job = await as('a', () => jobs.create(hook('sleep 5', { timeoutSeconds: 1 })));
    await advance(jobs, 0);
    expect(stored(jobs, job.id).lastCheck?.error).toMatch(/longer than 1 s/);
    expect(stored(jobs, job.id).status).toBe('active');
  });
});

describe('reach', () => {
  it('lets a project session see and change its own project\'s jobs only', async () => {
    const registry = getWorkspaceRegistry();
    const one = registry.createProject({ name: `Jobs one ${Date.now()}` });
    const two = registry.createProject({ name: `Jobs two ${Date.now()}` });
    for (const [id, project] of [['p1', one], ['p2', two]] as const) {
      addSession(id, { getHead: () => ({ id, title: id, metadata: { projectId: project.id, projectDirectory: dir } }) });
    }
    const jobs = scheduler();
    const job = await as('p1', () => jobs.create(timer()));
    expect(job.projectId).toBe(one.id);
    expect(await as('p2', () => jobs.list())).toEqual([]);
    await expect(as('p2', () => jobs.remove(job.id))).rejects.toMatchObject({ status: 404 });
    await expect(as('p2', () => jobs.create(timer({ projectId: one.id })))).rejects.toMatchObject({ status: 400 });
    expect(await as('a', () => jobs.list())).toHaveLength(1);
    expect(await as('p1', () => jobs.update(job.id, { status: 'paused' }))).toMatchObject({ status: 'paused' });
    expect(await as('p1', () => jobs.update(job.id, { status: 'active' }))).toHaveProperty('nextAt');
  });

  it('keeps its bookkeeping out of answers and refuses to write over a broken file', async () => {
    const jobs = scheduler();
    writeFileSync(path.join(dir, 'jobs.json'), '{ broken');
    await expect(jobs.createForUser(timer({ action: { kind: 'message', sessionId: 'a', prompt: 'x' } }))).rejects.toThrow();
    expect(readFileSync(path.join(dir, 'jobs.json'), 'utf8')).toBe('{ broken');
  });

  it('only one server of an installation fires', async () => {
    const lock = path.join(dir, 'jobs.lock');
    writeFileSync(lock, JSON.stringify({ pid: process.ppid }));
    const jobs = scheduler();
    jobs.start();
    expect(jobs.running()).toBe(false);
    rmSync(lock);
    const next = scheduler();
    next.start();
    expect(next.running()).toBe(true);
  });
});
