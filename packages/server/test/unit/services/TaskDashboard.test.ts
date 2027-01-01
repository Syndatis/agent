/**
 * The dashboard: a task is a top-level session with everything it spawned.
 * Running and paused tasks, pause / resume with the record of where each
 * delegate stood, a server restart recorded the same way, a status report
 * from the default connection, the activity timeline with the git pushes
 * made from the checkouts a task worked in, and the dashboard's own chat.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConnectionService, FileService, getWorkspaceRegistry, setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import type { TaskPauseRecord } from '@syndatis-agent/session-view';

import type { SessionWireEvent } from '../../../src/instrumentation/event-log.js';
import { ACTIVITY_BUCKET_MS, ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { gitCommonDir, parsePushReflog, resetGitPushCache } from '../../../src/services/git-pushes.js';
import { resumeAfterRestart } from '../../../src/services/restart-resume.js';
import { bucketSpans, resumeMessage, TaskDashboard } from '../../../src/services/TaskDashboard.js';

let dir: string;
let store: ChatHistoryStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'task-dashboard-'));
  setWorkspaceRegistry(new WorkspaceRegistry(join(dir, 'workspace.json')));
  getWorkspaceRegistry().ensureDefaults();
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
  resetGitPushCache();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await store.close();
  setWorkspaceRegistry(null);
  rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse('2026-10-19T12:00:00.000Z');
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();

interface Fake {
  id: string;
  type?: string;
  status: string;
  title?: string;
  parent?: string;
  reflectionOf?: { id: string; title: string };
  coordinator?: boolean;
  provider?: string;
  directory?: string;
  updatedAt?: string;
  events?: SessionWireEvent[];
  messages?: Array<{ role: string; content: string; timestamp: string }>;
  /** A workflow session's run, when its id differs from the session's. */
  executionId?: string;
  iterative?: boolean;
  /** Stop takes effect later: the session still reads busy right after interrupt(). */
  slowStop?: boolean;
  /** What messageRefusal('queue') answers. */
  refusal?: string;
}

/** A stand-in session manager over fake live sessions. */
function manager(fakes: Fake[]) {
  const order: string[] = [];
  const sessions = new Map(fakes.map((fake) => {
    const session = {
      id: fake.id,
      get status() { return fake.status; },
      interrupt: vi.fn(() => { order.push(fake.id); if (!fake.slowStop) fake.status = 'interrupted'; }),
      messageRefusal: vi.fn((_delivery?: string) => fake.refusal ?? null),
      sendMessage: vi.fn(async (_content: string) => {}),
      getHead() { return this.getSnapshot(); },
      getSnapshot: () => ({
        id: fake.id,
        type: fake.type ?? 'chat',
        status: fake.status,
        title: fake.title ?? fake.id,
        createdAt: at(120),
        updatedAt: fake.updatedAt ?? at(5),
        metadata: {
          ...(fake.parent ? { parentSessionId: fake.parent } : {}),
          ...(fake.reflectionOf ? { reflectionOf: fake.reflectionOf } : {}),
          ...(fake.coordinator ? { coordinator: true } : {}),
          ...(fake.provider ? { externalProvider: fake.provider } : {}),
          ...(fake.directory ? { projectDirectory: fake.directory } : {}),
          ...(fake.type === 'workflow'
            ? { iterative: fake.iterative === true, ...(fake.executionId ? { executionId: fake.executionId } : {}) }
            : { messageCount: fake.messages?.length ?? 0 }),
        },
      }),
      lastAssistantText: () => (fake.messages ?? []).findLast((m) => m.role === 'assistant' && m.content)?.content,
      sseInstrumentation: { getRecentEvents: (n: number) => (fake.events ?? []).slice(-n) },
    };
    return [fake.id, session] as const;
  }));
  return {
    order,
    sessions,
    listSessions: () => [...sessions.values()].map((s) => s.getSnapshot()),
    getSession: (id: string) => sessions.get(id) ?? null,
    getOrResumeSession: async (id: string) => sessions.get(id) ?? null,
    resumeWorkflow: vi.fn(async () => true),
    createChatSession: vi.fn(async () => 'sess_dashboard'),
  };
}

describe('tasks', () => {
  it('are top-level sessions with what they spawned; a coordinator launches tasks of its own', async () => {
    const m = manager([
      { id: 'root', status: 'running', title: 'Optimize the kernel', updatedAt: at(9) },
      { id: 'delegate', status: 'running', parent: 'root', provider: 'codex', title: 'Run the benchmark', updatedAt: at(2) },
      { id: 'coord', status: 'idle', coordinator: true, title: 'Dashboard' },
      { id: 'launched', status: 'waiting-input', parent: 'coord', title: 'Review the PR', updatedAt: at(1) },
      { id: 'idle', status: 'completed', title: 'Done already' },
    ]);
    const data = await new TaskDashboard(m as never, store).get(24, NOW);
    expect(data.running.map((t) => t.id)).toEqual(['launched', 'root']);
    expect(data.running[0].state).toBe('needs-input');
    expect(data.running[1]).toMatchObject({ state: 'running', active: [{ id: 'delegate', kind: 'codex', title: 'Run the benchmark' }] });
    expect(data.paused).toEqual([]);
  });

  it("a task's summary keeps its line breaks, so a client can read a table as text", async () => {
    const reply = 'Restored and verified.\n\n| | |\n|---|---|\n|  path |  `/models/x.gguf` |';
    const m = manager([{ id: 'root', status: 'running', messages: [{ role: 'assistant', content: reply, timestamp: at(1) }] }]);
    const data = await new TaskDashboard(m as never, store).get(24, NOW);
    expect(data.running[0].summary).toBe('Restored and verified.\n| | |\n|---|---|\n| path | `/models/x.gguf` |');
  });

  it('a delegate running under a task that has left memory shows that task', async () => {
    await store.write({ sessionId: 'stored', agentConfig: {}, title: 'Long campaign', messages: [] });
    const m = manager([{ id: 'worker', status: 'running', parent: 'stored', title: 'Worker' }]);
    const data = await new TaskDashboard(m as never, store).get(24, NOW);
    expect(data.running).toHaveLength(1);
    expect(data.running[0]).toMatchObject({ id: 'stored', title: 'Long campaign', active: [{ id: 'worker' }] });
  });
});

describe('pause and resume', () => {
  const working = (): Fake[] => [
    { id: 'root', status: 'running', title: 'GLM profiling', messages: [{ role: 'assistant', content: 'Delegated the wide-MTP run.', timestamp: at(20) }] },
    {
      id: 'child', status: 'running', parent: 'root', provider: 'codex', title: 'Measure wide MTP',
      events: [
        { type: 'subagent_message', data: { content: 'The reference arm is on the deep prompt.' } },
        { type: 'tool_call', data: { name: 'shell_exec', arguments: { wfDescription: 'Run the Q4_1 checks', command: 'x' } } },
      ],
    },
  ];

  it('pausing stops the task first, then what runs under it, and records where each stood', async () => {
    const m = manager(working());
    const dashboard = new TaskDashboard(m as never, store);
    const record = await dashboard.pause('root', NOW);
    expect(m.order).toEqual(['root', 'child']);
    expect(record).toMatchObject({ sessionId: 'root', reason: 'user', stopped: [{ id: 'child', title: 'Measure wide MTP' }] });
    expect(record.stopped[0].lastReported).toBe('last said "The reference arm is on the deep prompt."; last step shell_exec: Run the Q4_1 checks');
    expect(record.summary).toBe('Delegated the wide-MTP run.');
    const data = await dashboard.get(24, NOW);
    expect(data.running).toEqual([]);
    expect(data.paused).toMatchObject([{ id: 'root', state: 'paused', pause: { reason: 'user' } }]);
  });

  it('resuming sends the task that record, then forgets it', async () => {
    const m = manager(working());
    const dashboard = new TaskDashboard(m as never, store);
    await dashboard.pause('root', NOW);
    const { message } = await dashboard.resume('root', 'Keep -lzm on.');
    const sent = (m.sessions.get('root')!.sendMessage.mock.calls as unknown as string[][])[0][0];
    expect(sent).toBe(message);
    expect(sent).toMatch(/^The user paused this task at 2026-10-19 12:00 UTC and has now resumed it\./);
    expect(sent).toContain('- "Measure wide MTP" (child, Codex): last said "The reference arm is on the deep prompt."');
    expect(sent).toMatch(/The user adds: Keep -lzm on\.$/);
    expect((await dashboard.get(24, NOW)).paused).toEqual([]);
    await expect(dashboard.resume('root')).rejects.toMatchObject({ status: 404 });
  });

  /** A resumed turn that fails, having added the resume message and, if it got going, a partial reply. */
  function failingTurn(fake: Fake, worked: boolean) {
    return async (content: string) => {
      fake.messages = [
        ...(fake.messages ?? []),
        { role: 'user', content, timestamp: at(0) },
        ...(worked ? [{ role: 'assistant', content: 'Started the run.', timestamp: at(0) }] : []),
      ];
      fake.status = 'error';
      throw new Error('429 Upstream request failed: the server is overloaded');
    };
  }

  it('a resume whose turn fails before doing anything leaves the task paused with its record', async () => {
    const fakes = working();
    const m = manager(fakes);
    const dashboard = new TaskDashboard(m as never, store);
    const record = await dashboard.pause('root', NOW);
    m.sessions.get('root')!.sendMessage.mockImplementationOnce(failingTurn(fakes[0], false));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await dashboard.resume('root');
    await vi.waitFor(async () => expect(await dashboard.isPaused('root')).toBe(true));
    expect((await dashboard.get(24, NOW)).paused).toMatchObject([{ id: 'root', pause: { pausedAt: record.pausedAt, reason: 'user' } }]);
  });

  it('a resume whose turn fails after doing work is not paused again', async () => {
    const fakes = working();
    const m = manager(fakes);
    const dashboard = new TaskDashboard(m as never, store);
    await dashboard.pause('root', NOW);
    const turn = failingTurn(fakes[0], true);
    let failed!: Promise<void>;
    m.sessions.get('root')!.sendMessage.mockImplementationOnce((content: string) => (failed = turn(content)));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await dashboard.resume('root');
    await failed.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await dashboard.isPaused('root')).toBe(false);
  });

  it('a busy task stays paused until something restarts it and clears the pause; one still running cannot be resumed', async () => {
    const fakes = working();
    const m = manager(fakes);
    const dashboard = new TaskDashboard(m as never, store);
    await dashboard.pause('root', NOW);
    fakes[0].status = 'running';
    await expect(dashboard.resume('root')).rejects.toMatchObject({ status: 409 });
    // Busy is not enough: only a path that restarts it (a message, a nudge, a CLI goal) clears the pause.
    const later = await dashboard.get(24, NOW + 10 * 60_000);
    expect(later.paused.map((t) => t.id)).toEqual(['root']);
    expect(later.running).toEqual([]);
    await dashboard.clearPause('root');
    expect((await dashboard.get(24, NOW + 10 * 60_000)).running.map((t) => t.id)).toEqual(['root']);
    expect(await store.listPauses()).toEqual([]);
  });

  it('a task still winding down from the pause keeps its record', async () => {
    const m = manager([{ id: 'root', status: 'running', provider: 'codex', slowStop: true, title: 'Codex task' }]);
    const dashboard = new TaskDashboard(m as never, store);
    await dashboard.pause('root', NOW);
    for (const at of [NOW + 2_000, NOW + 5 * 60_000]) {
      const data = await dashboard.get(24, at);
      expect(data.paused.map((t) => t.id)).toEqual(['root']);
      expect(data.running).toEqual([]);
    }
    expect(await store.listPauses()).toHaveLength(1);
  });

  it('only a top-level session can be paused', async () => {
    const dashboard = new TaskDashboard(manager(working()) as never, store);
    await expect(dashboard.pause('child')).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/part of another task/) });
  });

  it('a workflow run resumes as a run', async () => {
    const m = manager([{ id: 'exec_1', type: 'workflow', status: 'running', title: 'Nightly review' }]);
    const dashboard = new TaskDashboard(m as never, store);
    await dashboard.pause('exec_1', NOW);
    expect(await dashboard.resume('exec_1')).toEqual({ accepted: true });
    expect(m.resumeWorkflow).toHaveBeenCalledWith('exec_1');
  });

  it('a workflow run started this boot is resumed by its execution id, not its session id', async () => {
    const m = manager([{ id: 'sess_wf', type: 'workflow', executionId: 'exec_2', status: 'running', title: 'Review run' }]);
    const dashboard = new TaskDashboard(m as never, store);
    await dashboard.pause('sess_wf', NOW);
    expect(await dashboard.resume('sess_wf')).toEqual({ accepted: true });
    expect(m.resumeWorkflow).toHaveBeenCalledWith('exec_2');
    expect(await store.listPauses()).toEqual([]);
  });

  it('an iterative workflow is resumed as a run first, and keeps its pause when it can take nothing', async () => {
    const fakes: Fake[] = [{ id: 'sess_it', type: 'workflow', iterative: true, executionId: 'exec_3', status: 'running', title: 'Coding council' }];
    const m = manager(fakes);
    const dashboard = new TaskDashboard(m as never, store);
    await dashboard.pause('sess_it', NOW);
    expect(await dashboard.resume('sess_it')).toEqual({ accepted: true });
    expect(m.resumeWorkflow).toHaveBeenCalledWith('exec_3');
    expect(m.sessions.get('sess_it')!.sendMessage).not.toHaveBeenCalled();

    // Not resumable as a run, and not waiting for a message: refused, still paused.
    m.resumeWorkflow.mockResolvedValueOnce(false);
    fakes[0].status = 'interrupted';
    fakes[0].refusal = 'The workflow is not waiting for a message right now.';
    await dashboard.pause('sess_it', NOW);
    await expect(dashboard.resume('sess_it')).rejects.toMatchObject({ status: 409, message: 'The workflow is not waiting for a message right now.' });
    expect(await dashboard.isPaused('sess_it')).toBe(true);

    // Waiting for its next message: the resume note is that message.
    m.resumeWorkflow.mockResolvedValueOnce(false);
    fakes[0].refusal = undefined;
    const { message } = await dashboard.resume('sess_it');
    expect(m.sessions.get('sess_it')!.sendMessage).toHaveBeenCalledWith(message);
    expect(await dashboard.isPaused('sess_it')).toBe(false);
  });

  it('an iterative workflow that refuses the resume message is paused again', async () => {
    const fakes: Fake[] = [{ id: 'sess_it', type: 'workflow', iterative: true, executionId: 'exec_4', status: 'interrupted', title: 'Coding council' }];
    const m = manager(fakes);
    m.resumeWorkflow.mockResolvedValue(false);
    const dashboard = new TaskDashboard(m as never, store);
    await store.savePause('sess_it', at(1), { sessionId: 'sess_it', title: 'Coding council', reason: 'user', stopped: [], pausedAt: at(1) });
    m.sessions.get('sess_it')!.sendMessage.mockRejectedValueOnce(new Error('Iterative workflow is not awaiting input right now'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await dashboard.resume('sess_it');
    await vi.waitFor(async () => expect(await dashboard.isPaused('sess_it')).toBe(true));
  });

  it('a stopping server records what was running, and keeps what the user paused', async () => {
    const m = manager([...working(), { id: 'other', status: 'running', title: 'Paused earlier' }, { id: 'quiet', status: 'idle' }]);
    const dashboard = new TaskDashboard(m as never, store);
    await store.savePause('other', at(30), { sessionId: 'other', reason: 'user' });
    expect(await dashboard.recordRestart(NOW)).toEqual(['root']);
    const pauses = await store.listPauses<TaskPauseRecord>();
    expect(pauses.find((p) => p.sessionId === 'root')?.record).toMatchObject({ reason: 'restart', stopped: [{ id: 'child' }] });
    expect(pauses.find((p) => p.sessionId === 'other')?.record.reason).toBe('user');
  });

  it('resumes Codex even when its process exits during the first shutdown write', async () => {
    const codex = { id: 'coding', provider: 'codex', status: 'running' };
    const m = manager([codex, { id: 'failed', provider: 'codex', status: 'error' }]);
    const dashboard = new TaskDashboard(m as never, store);
    const write = store.setState.bind(store);
    vi.spyOn(store, 'setState').mockImplementationOnce(async (key, value) => {
      codex.status = 'error';
      await write(key, value);
    });
    expect(await dashboard.recordRestart()).toEqual(['coding']);
    await resumeAfterRestart(store, (id) => dashboard.resume(id), new AbortController().signal, {});
    expect(m.sessions.get('coding')!.sendMessage).toHaveBeenCalledOnce();
    expect(m.sessions.get('failed')!.sendMessage).not.toHaveBeenCalled();
  });

  it('records a workflow once under the ID the next server can restore', async () => {
    const workflow = { type: 'workflow', executionId: 'exec_run', status: 'waiting-input' };
    const m = manager([{ ...workflow, id: 'sess_run' }, { ...workflow, id: 'exec_run' },
      { id: 'child', parent: 'sess_run', status: 'running' }]);
    expect(await new TaskDashboard(m as never, store).recordRestart()).toEqual(['exec_run']);
    expect(await store.listPauses()).toMatchObject([{ sessionId: 'exec_run',
      record: { sessionId: 'exec_run', stopped: [{ id: 'child' }] } }]);
    const next = manager([{ ...workflow, id: 'exec_run', status: 'interrupted' }]);
    const dashboard = new TaskDashboard(next as never, store);
    await resumeAfterRestart(store, (id) => dashboard.resume(id), new AbortController().signal, {});
    expect(next.resumeWorkflow).toHaveBeenCalledExactlyOnceWith('exec_run');
  });

  it('keeps the last report of a workflow delegate under its execution ID', async () => {
    const m = manager([{ id: 'parent', status: 'idle' }, {
      id: 'sess_child', parent: 'parent', type: 'workflow', executionId: 'exec_child', status: 'running',
      events: [{ type: 'message_assistant', data: { content: 'Working' }, timestamp: at(1) }],
    }]);
    expect(await new TaskDashboard(m as never, store).recordRestart()).toEqual(['parent']);
    expect(await store.listPauses()).toMatchObject([{ record: {
      stopped: [{ id: 'exec_child', lastReported: 'last said "Working"' }],
    } }]);
  });

  it('respects a user pause under either name of a workflow', async () => {
    const m = manager(['sess_run', 'exec_run'].map((id) => ({
      id, type: 'workflow', executionId: 'exec_run', status: 'running',
    })));
    const dashboard = new TaskDashboard(m as never, store);
    for (const id of ['sess_run', 'exec_run']) {
      await store.savePause(id, at(1), { sessionId: id, reason: 'user' });
      expect(await dashboard.recordRestart()).toEqual([]);
      expect(await store.listPauses()).toMatchObject([{ sessionId: id, record: { reason: 'user' } }]);
      await store.deletePause(id);
    }
  });

  it('pauses a run asked for by its execution ID while it is listed under its session', async () => {
    const m = manager([{ id: 'sess_run', type: 'workflow', executionId: 'exec_run', status: 'running' }]);
    await new TaskDashboard(m as never, store).pause('exec_run');
    expect(m.sessions.get('sess_run')!.interrupt).toHaveBeenCalled();
  });

  it('says which kind of stop it was', () => {
    const record: TaskPauseRecord = {
      sessionId: 's', title: 't', kind: 'chat', projectId: 'general', taskId: 'general:default',
      pausedAt: '2026-10-19T08:05:00.000Z', reason: 'restart', stopped: [],
    };
    expect(resumeMessage(record)).toBe(
      'The server restarted at 2026-10-19 08:05 UTC while this task was running, and the user has now resumed it.\n\nNothing else was running under it. Carry on from where you stopped.',
    );
  });
});

describe('timeline', () => {
  it('shows live reflections separately, linking their exact target, while pause still covers the whole task', async () => {
    const reflectionOf = { id: 'delegate', title: 'Review the parser' };
    const m = manager([
      { id: 'task', status: 'idle' },
      { id: 'delegate', parent: 'task', status: 'idle' },
      { id: 'reflection', reflectionOf, status: 'running', title: 'Discuss the review' },
      { id: 'reflection-child', parent: 'reflection', status: 'waiting-input' },
    ]);
    const event = (minutesAgo: number) => ({ type: 'message_user', data: {}, timestamp: at(minutesAgo) });
    await store.appendEvents('task', [{ seq: 1, event: event(120) }]);
    await store.appendEvents('reflection', [{ seq: 1, event: event(30) }]);
    await store.appendEvents('reflection-child', [{ seq: 1, event: event(2) }]);
    const dashboard = new TaskDashboard(m as never, store);
    const data = await dashboard.get(24, NOW);
    const rows = data.timeline.lanes.flatMap((l) => l.rows);
    expect(rows.map((r) => r.id)).toEqual(['reflection', 'task']);
    expect(rows[0]).toMatchObject({ title: 'Discuss the review', reflectionOf, state: 'needs-input' });
    expect(rows[0].spans).toEqual([[NOW - 30 * 60_000, NOW - 25 * 60_000], [NOW - 5 * 60_000, NOW]]);
    expect(rows[1]).toMatchObject({ state: 'idle', spans: [[NOW - 120 * 60_000, NOW - 115 * 60_000]] });
    expect(rows[1]).not.toHaveProperty('reflectionOf');
    expect(data.running.map((t) => t.id)).toEqual(['task']);
    await dashboard.pause('task', NOW);
    expect(m.order).toEqual(['reflection', 'reflection-child']);
    expect((await dashboard.get(24, NOW)).paused.map((t) => t.id)).toEqual(['task']);
  });

  it.each([true, false])('shows stored reflections when the source exists: %s, even without source activity', async (sourceExists) => {
    const reflectionOf = { id: 'stored-source', title: 'Original conversation' };
    if (sourceExists) await store.write({ sessionId: reflectionOf.id, agentConfig: {}, messages: [] });
    await store.write({ sessionId: 'stored-reflection', title: 'Follow-up thoughts', agentConfig: { reflectionOf }, messages: [] });
    await store.appendEvents('stored-reflection', [{ seq: 1, event: { type: 'message_user', data: {}, timestamp: at(30) } }]);
    const { timeline } = await new TaskDashboard(manager([]) as never, store).get(24, NOW);
    expect(timeline.lanes.flatMap((l) => l.rows)).toEqual([
      expect.objectContaining({ id: 'stored-reflection', title: 'Follow-up thoughts', reflectionOf, spans: [[NOW - 30 * 60_000, NOW - 25 * 60_000]] }),
    ]);
  });

  it('merges nearby buckets into spans', () => {
    expect(bucketSpans([10, 11, 13, 20, 13], 1)).toEqual([[10, 14], [20, 21]]);
    expect(bucketSpans([])).toEqual([]);
  });

  it('shows when each task was active, by project, with the pushes made from where it worked', async () => {
    const registry = getWorkspaceRegistry();
    const project = registry.createProject({ name: 'Llama' });
    const repo = join(dir, 'llama');
    const worktree = join(dir, 'llama-wt');
    mkdirSync(join(repo, '.git', 'logs', 'refs', 'remotes', 'origin', 'feature'), { recursive: true });
    mkdirSync(join(repo, '.git', 'worktrees', 'wt'), { recursive: true });
    writeFileSync(join(repo, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt')}\n`);
    const pushedAt = Math.floor((NOW - 40 * 60_000) / 1000);
    writeFileSync(join(repo, '.git', 'logs', 'refs', 'remotes', 'origin', 'feature', 'mmq'),
      `${'a'.repeat(40)} ${'b'.repeat(40)} Someone <s@example.com> ${pushedAt} +0200\tupdate by push\n` +
      `${'b'.repeat(40)} ${'c'.repeat(40)} Someone <s@example.com> ${pushedAt + 60} +0200\tfetch: fast-forward\n`);
    expect(await gitCommonDir(worktree)).toBe(join(repo, '.git'));

    await store.write({ sessionId: 'task', agentConfig: { projectDirectory: worktree }, projectId: project.id, title: 'MMQ tuning', messages: [] });
    await store.write({ sessionId: 'sub', agentConfig: { parentSessionId: 'task', projectDirectory: worktree }, projectId: project.id, title: 'Bench', messages: [] });
    await store.write({ sessionId: 'reflection', agentConfig: { reflectionOf: { id: 'sub', title: 'Bench' }, projectDirectory: worktree }, projectId: project.id, title: 'Discuss Bench', messages: [] });
    const event = (minutesAgo: number) => ({ type: 'tool_call', data: {}, timestamp: at(minutesAgo) });
    await store.appendEvents('task', [{ seq: 1, event: event(60) }, { seq: 2, event: event(52) }]);
    await store.appendEvents('sub', [{ seq: 1, event: event(45) }, { seq: 2, event: event(180) }]);
    await store.appendEvents('reflection', [{ seq: 1, event: event(40) }]);

    const { timeline } = await new TaskDashboard(manager([]) as never, store).get(24, NOW);
    expect(timeline).toMatchObject({ from: NOW - 24 * 3_600_000, to: NOW, bucketMs: ACTIVITY_BUCKET_MS });
    expect(timeline.lanes).toHaveLength(1);
    const lane = timeline.lanes[0];
    expect(lane).toMatchObject({ projectId: project.id, name: 'Llama' });
    expect(lane.rows.map((r) => r.id)).toEqual(['reflection', 'task']);
    const bucket = (minutesAgo: number) => Math.floor((NOW - minutesAgo * 60_000) / ACTIVITY_BUCKET_MS) * ACTIVITY_BUCKET_MS;
    expect(lane.rows[1].spans).toEqual([[bucket(180), bucket(180) + ACTIVITY_BUCKET_MS], [bucket(60), bucket(45) + ACTIVITY_BUCKET_MS]]);
    expect(lane.pushes).toEqual([expect.objectContaining({
      at: pushedAt * 1000, repo: 'llama', remote: 'origin', branch: 'feature/mmq', sha: 'b'.repeat(40), deleted: false, taskId: 'task', taskTitle: 'MMQ tuning',
    })]);
  });

  it('a workflow run stored as running but not loaded ends at its last update', async () => {
    const run = (id: string, startedMinutesAgo: number, updatedMinutesAgo: number) => ({
      executionId: id, workflowPath: 'w.json', title: id, status: 'running' as const,
      startTime: at(startedMinutesAgo), updatedAt: at(updatedMinutesAgo),
    });
    const workflows = { listRecentWorkflows: async () => [run('exec_july', 140 * 24 * 60, 140 * 24 * 60 - 30), run('exec_cut', 120, 60)] };
    const { timeline, running } = await new TaskDashboard(manager([]) as never, store, workflows as never).get(24, NOW);
    expect(running).toEqual([]);
    const rows = timeline.lanes.flatMap((l) => l.rows);
    expect(rows.map((r) => r.id)).toEqual(['exec_cut']);
    expect(rows[0]).toMatchObject({ state: 'interrupted' });
    const [[, end]] = rows[0].spans;
    expect(end).toBeLessThanOrEqual(NOW - 55 * 60_000);
  });

  it('a workflow run started this boot is one row: its live session, with its stored scope and title', async () => {
    const project = getWorkspaceRegistry().createProject({ name: 'Review' });
    const m = manager([{ id: 'sess_wf', type: 'workflow', executionId: 'exec_live', status: 'running' }]);
    const workflows = { listRecentWorkflows: async () => [{
      executionId: 'exec_live', workflowPath: 'adversarial-review', title: 'Review the parser', status: 'running' as const,
      startTime: at(60), updatedAt: at(1), projectId: project.id, taskId: `${project.id}:default`,
    }] };
    const data = await new TaskDashboard(m as never, store, workflows as never).get(24, NOW);
    const rows = data.timeline.lanes.flatMap((l) => l.rows);
    expect(rows.map((r) => `${r.id}:${r.state}`)).toEqual(['sess_wf:running']);
    expect(rows[0]).toMatchObject({ title: 'Review the parser', projectId: project.id });
    expect(data.running.map((t) => t.id)).toEqual(['sess_wf']);
  });

  it('marks a knowledge consolidation run as maintenance, for the timeline to leave out', async () => {
    const run = (id: string, workflowPath: string) => ({
      executionId: id, workflowPath, title: id, status: 'completed' as const, startTime: at(120), updatedAt: at(90),
    });
    const workflows = { listRecentWorkflows: async () => [run('exec_consolidation', 'knowledge-consolidator'), run('exec_review', 'adversarial-review')] };
    const { timeline } = await new TaskDashboard(manager([]) as never, store, workflows as never).get(24, NOW);
    const rows = timeline.lanes.flatMap((l) => l.rows);
    expect(rows.find((r) => r.id === 'exec_consolidation')).toMatchObject({ maintenance: true });
    expect(rows.find((r) => r.id === 'exec_review')).not.toHaveProperty('maintenance');
  });

  it('reads only pushes from a reflog, and marks a deleted branch', () => {
    const text = `${'a'.repeat(40)} ${'0'.repeat(40)} A <a@b> 2000 +0000\tupdate by push\n${'a'.repeat(40)} ${'b'.repeat(40)} A <a@b> 1000 +0000\tupdate by push\n`;
    expect(parsePushReflog(text, '/r/.git', 'origin/x', 1_500_000)).toEqual([
      { repo: '/r/.git', at: 2_000_000, remote: 'origin', branch: 'x', sha: '', deleted: true },
    ]);
  });
});

describe('status report', () => {
  it('asks the default connection about the task and what runs under it, once at a time', async () => {
    const m = manager([
      { id: 'root', status: 'running', title: 'PR172', events: [
        { type: 'message_user', data: { content: 'Verify the rebase.' }, timestamp: at(30) },
        { type: 'tool_call', data: { name: 'run_coding_agent', arguments: { wfDescription: 'Collect results' } }, timestamp: at(29) },
        { type: 'progress', data: { message: 'LLM call started' } },
      ] },
      { id: 'child', status: 'running', parent: 'root', title: 'Collect PR172 results', events: [
        { type: 'subagent_message', data: { content: 'Both runs still in progress.' }, timestamp: at(3) },
      ] },
    ]);
    vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue('default');
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue({ id: 'default', name: 'DS Flash', model: 'deepseek' } as never);
    let release!: () => void;
    const requestOneShot = vi.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return '<think>hm</think>- Waiting on CI.';
    });
    vi.spyOn(ConnectionService, 'createExecutor').mockResolvedValue({ requestOneShot } as never);

    const dashboard = new TaskDashboard(m as never, store);
    const first = dashboard.statusReport('root');
    const second = dashboard.statusReport('root');
    await vi.waitFor(() => expect(requestOneShot).toHaveBeenCalledTimes(1));
    release();
    const report = await first;
    expect(await second).toBe(report);
    expect(report).toMatchObject({ text: '- Waiting on CI.', connection: 'DS Flash', model: 'deepseek' });
    const [, digest] = requestOneShot.mock.calls[0] as unknown as [string, string];
    expect(digest).toContain('Task: "PR172", a chat session (root)');
    expect(digest).toContain('user: Verify the rebase.');
    expect(digest).toContain('→ run_coding_agent: Collect results');
    expect(digest).not.toContain('LLM call started');
    expect(digest).toMatch(/## Running under it: "Collect PR172 results"[\s\S]*says: Both runs still in progress\./);
    expect((await dashboard.get(24, NOW)).running[0].report).toEqual(report);
  });

  it("reads a workflow task's own steps: states, tool calls, what its agents said", async () => {
    const m = manager([{ id: 'wf', type: 'workflow', status: 'running', title: 'Nightly review', events: [
      { type: 'agent_start', emitter: 'review', data: { initialState: 'plan' }, timestamp: at(30) },
      { type: 'tool_call_requested', emitter: 'review', data: { id: 't1', name: 'fs_read', arguments: { wfDescription: 'Read the parser' } }, timestamp: at(29) },
      { type: 'tool_call_finished', emitter: 'review', data: { toolCall: { id: 't1' }, result: 'export function parse() {}' }, timestamp: at(29) },
      { type: 'agent_progress', emitter: 'review', data: { fromState: 'plan', toState: 'review', transition: 'planned' }, timestamp: at(20) },
      { type: 'agent_message', emitter: 'review__foreach_review#0', data: { content: 'Angle 0 found a bug.' }, timestamp: at(10) },
    ] }]);
    const digest = await new TaskDashboard(m as never, store).digest('wf', NOW);
    expect(digest).toContain('→ fs_read: Read the parser → ok: export function parse() {}');
    expect(digest).toContain('step: plan → review (planned)');
    expect(digest).toContain('(review__foreach_review#0) says: Angle 0 found a bug.');
  });

  it('a report that takes too long stops its request', async () => {
    vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue('default');
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue({ id: 'default', name: 'Slow', model: 'm' } as never);
    let signal: AbortSignal | undefined;
    const requestOneShot = vi.fn((_s: string, _u: string, _n: number, given?: AbortSignal) => {
      signal = given;
      return new Promise<string>(() => {});
    });
    const interrupt = vi.fn();
    vi.spyOn(ConnectionService, 'createExecutor').mockResolvedValue({ requestOneShot, interrupt } as never);
    const dashboard = new TaskDashboard(manager([{ id: 'root', status: 'running' }]) as never, store, undefined, 20);
    await expect(dashboard.statusReport('root')).rejects.toMatchObject({ status: 504 });
    expect(signal?.aborted).toBe(true);
    expect(interrupt).toHaveBeenCalled();
  });

  it('says so when no default connection is set', async () => {
    vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue(undefined);
    const dashboard = new TaskDashboard(manager([{ id: 'root', status: 'running' }]) as never, store);
    await expect(dashboard.statusReport('root')).rejects.toMatchObject({ status: 409 });
  });
});

describe('the dashboard chat', () => {
  it('is a coordinator in a directory of its own, kept while it can be resumed', async () => {
    vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(dir);
    const m = manager([]);
    m.createChatSession.mockImplementation(async () => {
      await store.write({ sessionId: 'sess_dashboard', agentConfig: { coordinator: true }, messages: [] });
      return 'sess_dashboard';
    });
    const dashboard = new TaskDashboard(m as never, store);
    const [a, b] = await Promise.all([dashboard.chat(), dashboard.chat()]);
    expect(a).toBe('sess_dashboard');
    expect(b).toBe(a);
    expect(m.createChatSession).toHaveBeenCalledTimes(1);
    expect(m.createChatSession).toHaveBeenCalledWith({
      coordinator: true, title: 'Dashboard', projectId: 'general', taskId: 'general:default', projectDirectory: join(dir, 'dashboard'),
    });
    // A saved session that cannot be restored can be replaced.
    await dashboard.chat();
    expect(m.createChatSession).toHaveBeenCalledTimes(2);
    m.sessions.set('sess_dashboard', m.sessions.get('x') ?? ({} as never));
    await dashboard.chat();
    expect(m.createChatSession).toHaveBeenCalledTimes(2);
  });
});

describe('the store', () => {
  it('keeps activity per bucket as events arrive, and fills in what came before', async () => {
    const t = (minutesAgo: number) => ({ type: 'x', data: {}, timestamp: at(minutesAgo) });
    await store.appendEvents('s', [{ seq: 1, event: t(10) }, { seq: 2, event: t(9) }, { seq: 3, event: { type: 'x', data: {} } }]);
    await store.write({ sessionId: 'legacy', agentConfig: {}, messages: [], eventLog: JSON.stringify([{ seq: 1, event: t(400) }]) });
    const since = Math.floor((NOW - 24 * 3_600_000) / ACTIVITY_BUCKET_MS);
    expect((await store.readActivity(since)).map((a) => a.sessionId)).toEqual(['s']);
    expect(await store.backfillActivity(NOW - 86_400_000)).toBeGreaterThan(0);
    expect(await store.backfillActivity()).toBe(0);
    const rows = await store.readActivity(since);
    expect(rows.find((a) => a.sessionId === 'legacy')?.bucket).toBe(Math.floor((NOW - 400 * 60_000) / ACTIVITY_BUCKET_MS));
    expect(rows.filter((a) => a.sessionId === 's')).toHaveLength(new Set([10, 9].map((m) => Math.floor((NOW - m * 60_000) / ACTIVITY_BUCKET_MS))).size);
  });

  it('reads session heads, and deleting a chat removes its pause and activity', async () => {
    await store.write({ sessionId: 'a', agentConfig: { externalProvider: 'codex', parentSessionId: 'p', projectDirectory: '/x' }, title: 'A', messages: [] });
    expect(await store.listSessionHeads(['a', 'missing'])).toEqual([expect.objectContaining({
      id: 'a', kind: 'codex', title: 'A', projectId: 'general', taskId: 'general:default', parentSessionId: 'p', projectDirectory: '/x',
    })]);
    await store.savePause('a', at(1), { sessionId: 'a' });
    await store.appendEvents('a', [{ seq: 1, event: { type: 'x', data: {}, timestamp: at(1) } }]);
    await store.deleteChat('a');
    expect(await store.listPauses()).toEqual([]);
    expect(await store.readActivity(0)).toEqual([]);
  });
});
