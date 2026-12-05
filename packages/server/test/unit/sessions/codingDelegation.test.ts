/**
 * A Claude Code or Codex session starts another coding agent (either CLI)
 * through the knowledge bridge: coding_agent_start returns at once, the
 * child is a delegate session under the caller, coding_agent_wait collects
 * its report, and stopping the caller stops it.
 */
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { ASSIGNMENT_CHECKLIST } from '@syndatis-agent/core/agents/delegation-guidelines';
import { runWithSessionContext } from '@syndatis-agent/core/lib/session-context';
import { ConnectionService, setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import { configureKnowledgeBase, resolveKnowledgeConfig, setKnowledgeStoreForTests } from '@syndatis-agent/core/services/knowledge/index';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { DEFAULT_CODING_MODELS } from '../../../src/services/coding/defaults.js';
import { createCodingAgentTools, setCodingDelegator } from '../../../src/services/coding/delegation.js';
import type { CodingRunner } from '../../../src/services/coding/runner.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';
import { codingDelegateLabel, MAX_CODING_DEPTH, MAX_RUNNING_CODING_AGENTS, SessionManager } from '../../../src/sessions/SessionManager.js';

// The catalogue a machine without either CLI reports: model discovery would
// otherwise start `codex app-server` or the Agent SDK's bundled CLI.
vi.mock('../../../src/services/ExecutorModels.js', () => ({
  getExecutorModels: async (executor: 'claude-code' | 'codex' | 'antigravity' | 'mistral-agents') => ({
    models: [],
    efforts: executor === 'claude-code' ? ['low', 'medium', 'high', 'xhigh', 'max'] : [],
    warning: 'Model discovery is unavailable. Use the default or enter a model ID.',
    defaultModel: DEFAULT_CODING_MODELS[executor],
  }),
}));

const root = new URL(`../../../../../.synagent/scratch/coding-delegation/${process.pid}`, import.meta.url).pathname;
let dir: string;
let store: ChatHistoryStore;
let manager: SessionManager;
/** Releases a running fake agent; keyed by its session id. */
let gates: Map<string, () => void>;

function fakeRunner(): CodingRunner {
  return vi.fn<CodingRunner>(async (run, emit, _permission, signal) => {
    emit({ type: 'message_assistant', data: { content: `Working on ${run.provider} task.` } });
    await new Promise<void>((resolve) => {
      gates.set(run.sessionId!, resolve);
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
    if (!signal.aborted) emit({ type: 'message_assistant', data: { content: `REPORT from ${run.provider}` } });
  });
}

async function parent(extra: Record<string, unknown> = {}): Promise<CodingSession> {
  const id = await manager.createCodingSession({ provider: 'claude-code', projectDirectory: dir, access: 'workspace-write', ...extra });
  return manager.getSession(id) as CodingSession;
}

beforeEach(async () => {
  dir = join(root, Math.random().toString(36).slice(2));
  mkdirSync(dir, { recursive: true });
  setWorkspaceRegistry(new WorkspaceRegistry(join(dir, 'workspace.json')));
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
  manager = new SessionManager({} as never, store);
  gates = new Map();
  manager.codingRunner = fakeRunner();
  manager.codingTitler = async () => null;
  setCodingDelegator(manager.codingDelegator);
});

afterEach(async () => {
  for (const release of gates.values()) release();
  await manager.shutdown();
  await store.close();
  setCodingDelegator(undefined);
  setWorkspaceRegistry(null);
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('the session manager', () => {
  test('starts a delegate under the caller, reports it running, then its report; the box is in the caller\'s transcript', async () => {
    const caller = await parent();
    const started = await manager.codingDelegator.start(caller.id, {
      provider: 'codex', instruction: 'Review the parser.', access: 'read-only',
      guidelinesNote: { message: 'Added 1 guideline by keyword matching.', level: 'warning' },
    });
    if (!started.ok) throw new Error(started.error);
    const child = manager.getSession(started.sessionId) as CodingSession;
    expect(child.params).toMatchObject({ provider: 'codex', parentSessionId: caller.id, codingDepth: 1, access: 'read-only', projectDirectory: realpathSync(dir) });
    expect((await store.getHistory(child.id)).agentConfig).toMatchObject({ parentSessionId: caller.id, codingDepth: 1 });

    await vi.waitFor(() => expect(gates.has(child.id)).toBe(true));
    expect(await manager.codingDelegator.wait(caller.id, child.id, 20)).toMatchObject({ state: 'running', provider: 'codex', lastMessage: 'Working on codex task.' });
    gates.get(child.id)!();
    expect(await manager.codingDelegator.wait(caller.id, child.id, 5_000)).toMatchObject({
      state: 'finished', provider: 'codex', access: 'read-only', result: { ok: true, report: 'REPORT from codex', sessionId: child.id },
    });

    const box = caller.sseInstrumentation.exportLog().map((e) => e.event).filter((e) => (e.data as { runId?: string })?.runId === child.id);
    expect(box[0]).toMatchObject({ type: 'subagent_started', data: { personaId: 'codex', instruction: 'Review the parser.' } });
    expect(box.find((e) => e.type === 'subagent_progress')?.data).toMatchObject({
      phase: 'notice', level: 'warning', message: 'Added 1 guideline by keyword matching.',
    });
    expect(box.at(-1)).toMatchObject({ type: 'subagent_finished', data: { ok: true, report: 'REPORT from codex' } });

    // Asked again, the stored session answers; another session is told nothing.
    expect(await manager.codingDelegator.wait(caller.id, child.id, 10)).toMatchObject({ state: 'finished', result: { ok: true, report: 'REPORT from codex' } });
    expect(await manager.codingDelegator.wait('sess_someone_else', child.id, 10)).toEqual({ state: 'unknown' });
  });

  test('delegates to Antigravity as to the other agents, and labels its box', async () => {
    const caller = await parent();
    const started = await manager.codingDelegator.start(caller.id, { provider: 'antigravity', instruction: 'Review the parser.', access: 'read-only' });
    if (!started.ok) throw new Error(started.error);
    const child = manager.getSession(started.sessionId) as CodingSession;
    expect(child.params).toMatchObject({ provider: 'antigravity', parentSessionId: caller.id, codingDepth: 1, access: 'read-only' });
    expect(child.params).not.toHaveProperty('connectionId');
    await vi.waitFor(() => expect(gates.has(child.id)).toBe(true));
    gates.get(child.id)!();
    expect(await manager.codingDelegator.wait(caller.id, child.id, 5_000)).toMatchObject({ state: 'finished', provider: 'antigravity', result: { ok: true, report: 'REPORT from antigravity' } });
    const box = caller.sseInstrumentation.exportLog().map((e) => e.event).filter((e) => (e.data as { runId?: string })?.runId === child.id);
    expect(box[0]).toMatchObject({ type: 'subagent_started', data: { personaId: 'antigravity', personaName: 'Antigravity · read-only' } });
  });

  test('reads a stored child after a restart, whichever agent it is, instead of calling it unknown', async () => {
    const caller = await parent();
    const started = await manager.codingDelegator.start(caller.id, { provider: 'antigravity', instruction: 'Review the parser.', access: 'read-only' });
    if (!started.ok) throw new Error(started.error);
    const child = manager.getSession(started.sessionId) as CodingSession;
    await vi.waitFor(() => expect(gates.has(child.id)).toBe(true));
    gates.get(child.id)!();
    await manager.codingDelegator.wait(caller.id, child.id, 5_000);
    // A new process: the in-memory record is gone and the session is on file.
    const restarted = new SessionManager({} as never, store);
    restarted.codingRunner = fakeRunner();
    try {
      expect(await restarted.codingDelegator.wait(caller.id, child.id, 50))
        .toMatchObject({ state: 'finished', provider: 'antigravity', result: { ok: true, report: 'REPORT from antigravity' } });
    } finally {
      await restarted.shutdown();
    }
  });

  describe('Antigravity takes one assignment at a time', () => {
    const start = (callerId: string, provider: 'antigravity' | 'codex' | 'mistral-agents' = 'antigravity') =>
      manager.codingDelegator.start(callerId, { provider, instruction: 'Review the parser.', access: 'read-only' });

    test('a second delegate is refused while one runs, other agents are not, and finishing frees the slot', async () => {
      vi.stubEnv('MISTRAL_API_KEY', 'sk-env-0004');
      const caller = await parent();
      const first = await start(caller.id);
      if (!first.ok) throw new Error(first.error);
      await vi.waitFor(() => expect(gates.has(first.sessionId)).toBe(true));

      expect(await start(caller.id)).toMatchObject({ ok: false, error: expect.stringMatching(/Another Antigravity session is running.*one at a time/s) });
      // Nothing was started for the refused one, and the other agents carry on in parallel.
      expect([...gates.keys()]).toEqual([first.sessionId]);
      const codex = await start(caller.id, 'codex');
      const mistral = await start(caller.id, 'mistral-agents');
      expect(codex.ok && mistral.ok).toBe(true);

      gates.get(first.sessionId)!();
      expect(await manager.codingDelegator.wait(caller.id, first.sessionId, 5_000)).toMatchObject({ state: 'finished' });
      const next = await start(caller.id);
      expect(next.ok).toBe(true);
      vi.unstubAllEnvs();
    });

    test('starts made at once let one through', async () => {
      const caller = await parent();
      const results = await Promise.all([start(caller.id), start(caller.id), start(caller.id)]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok).map((r) => (r as { error: string }).error)).toEqual(expect.arrayContaining([expect.stringContaining('Another Antigravity session')]));
    });

    test('a start that fails gives the slot back', async () => {
      const caller = await parent();
      vi.spyOn(manager, 'createCodingSession').mockRejectedValueOnce(new Error('agy is not installed'));
      expect(await start(caller.id)).toMatchObject({ ok: false, error: 'agy is not installed' });
      expect((await start(caller.id)).ok).toBe(true);
    });

    test('an Antigravity chat that is running holds the slot too, and a quiet one does not', async () => {
      const caller = await parent();
      const chatId = await manager.createCodingSession({ provider: 'antigravity', projectDirectory: dir, access: 'workspace-write' });
      const chat = manager.getSession(chatId) as CodingSession;
      const send = chat.sendMessage('Look around.');
      await vi.waitFor(() => expect(gates.has(chatId)).toBe(true));
      expect(await start(caller.id)).toMatchObject({ ok: false, error: expect.stringContaining('Another Antigravity session is running') });
      gates.get(chatId)!();
      await send;
      expect((await start(caller.id)).ok).toBe(true);
    });
  });

  test('a coding chat refuses a connection of another agent', async () => {
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue({ id: 'cc', provider: 'claude-code' } as never);
    await expect(manager.createCodingSession({ provider: 'codex', projectDirectory: dir, access: 'read-only', connectionId: 'cc' }))
      .rejects.toThrow(/is a claude-code connection, not a codex one/);
    vi.mocked(ConnectionService.getConnection).mockResolvedValueOnce(null as never);
    await expect(manager.createCodingSession({ provider: 'codex', projectDirectory: dir, access: 'read-only', connectionId: 'gone' }))
      .rejects.toThrow(/No connection 'gone'/);
  });

  test('a Mistral Agents delegate runs on the first connection that holds a key, and refuses to start without any key', async () => {
    vi.stubEnv('MISTRAL_API_KEY', '');
    const connections = [
      { id: 'idle', provider: 'mistral-agents', active: false, apiKey: 'sk-idle-0001' },
      { id: 'text', provider: 'mistral', apiKey: 'sk-text-0002' },
      { id: 'studio', provider: 'mistral-agents', apiKey: 'sk-studio-0003' },
    ];
    const listed = vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue(connections as never);
    // A chat's connection must belong to its agent, so the one the delegate picks is read back by id.
    vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id: string) =>
      (connections.find((connection) => connection.id === id) ?? null) as never);
    const caller = await parent();
    const started = await manager.codingDelegator.start(caller.id, { provider: 'mistral-agents', instruction: 'Summarise the README.', access: 'read-only' });
    if (!started.ok) throw new Error(started.error);
    const child = manager.getSession(started.sessionId) as CodingSession;
    expect(child.params).toMatchObject({ provider: 'mistral-agents', connectionId: 'studio' });
    await vi.waitFor(() => expect(gates.has(child.id)).toBe(true));
    gates.get(child.id)!();
    await manager.codingDelegator.wait(caller.id, child.id, 5_000);

    listed.mockResolvedValue([]);
    expect(await manager.codingDelegator.start(caller.id, { provider: 'mistral-agents', instruction: 'x', access: 'read-only' }))
      .toMatchObject({ ok: false, error: expect.stringContaining('No Mistral API key') });
    // The server's own key serves when no connection has one, and then no connection is named.
    vi.stubEnv('MISTRAL_API_KEY', 'sk-env-0004');
    const withEnv = await manager.codingDelegator.start(caller.id, { provider: 'mistral-agents', instruction: 'x', access: 'read-only' });
    if (!withEnv.ok) throw new Error(withEnv.error);
    expect((manager.getSession(withEnv.sessionId) as CodingSession).params).not.toHaveProperty('connectionId');
    await vi.waitFor(() => expect(gates.has(withEnv.sessionId)).toBe(true));
    gates.get(withEnv.sessionId)!();
    vi.unstubAllEnvs();
  });

  test('names each agent on its box, and says which have no shell when read-only', () => {
    expect(codingDelegateLabel('codex', 'gpt-6.2-sol', 'high', 'read-only')).toBe('Codex · gpt-6.2-sol · high · read-only');
    expect(codingDelegateLabel('claude-code', undefined, undefined, 'read-only')).toBe('Claude Code · read-only, no shell');
    expect(codingDelegateLabel('mistral-agents', 'mistral-large-4', undefined, 'read-only')).toBe('Mistral Agents · mistral-large-4 · read-only, no shell');
    expect(codingDelegateLabel('antigravity', undefined, undefined, 'workspace-write')).toBe('Antigravity');
  });

  test('stopping the caller stops what it started; coding_agent_stop stops one', async () => {
    const caller = await parent();
    const a = await manager.codingDelegator.start(caller.id, { provider: 'claude-code', instruction: 'A', access: 'read-only' });
    const b = await manager.codingDelegator.start(caller.id, { provider: 'codex', instruction: 'B', access: 'read-only' });
    if (!a.ok || !b.ok) throw new Error('not started');
    await vi.waitFor(() => expect(gates.has(a.sessionId) && gates.has(b.sessionId)).toBe(true));

    expect(await manager.codingDelegator.stop('sess_someone_else', a.sessionId)).toMatchObject({ ok: false });
    expect(await manager.codingDelegator.stop(caller.id, a.sessionId)).toEqual({ ok: true, status: 'stopping' });
    expect(await manager.codingDelegator.wait(caller.id, a.sessionId, 5_000)).toMatchObject({ state: 'finished' });

    caller.interrupt();
    const ended = await manager.codingDelegator.wait(caller.id, b.sessionId, 5_000);
    expect(ended.state).toBe('finished');
    expect((manager.getSession(b.sessionId) as CodingSession).status).not.toBe('running');
  });

  test('caps how deep a chain goes and how many run at once', async () => {
    const deep = await parent({ codingDepth: MAX_CODING_DEPTH });
    expect(await manager.codingDelegator.start(deep.id, { provider: 'codex', instruction: 'Go deeper.', access: 'read-only' }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/coding agents down a chain/) });

    const caller = await parent();
    const ids: string[] = [];
    for (let i = 0; i < MAX_RUNNING_CODING_AGENTS; i++) {
      const started = await manager.codingDelegator.start(caller.id, { provider: 'codex', instruction: `Task ${i}`, access: 'read-only' });
      if (!started.ok) throw new Error(started.error);
      ids.push(started.sessionId);
    }
    expect(await manager.codingDelegator.start(caller.id, { provider: 'codex', instruction: 'One more.', access: 'read-only' }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/still running, the most at once/) });
    await vi.waitFor(() => expect(gates.has(ids[0])).toBe(true));
    gates.get(ids[0])!();
    await manager.codingDelegator.wait(caller.id, ids[0], 5_000);
    expect(await manager.codingDelegator.start(caller.id, { provider: 'codex', instruction: 'One more.', access: 'read-only' })).toMatchObject({ ok: true });
  });

  test('the cap counts each provider on its own', async () => {
    const caller = await parent();
    for (let i = 0; i < MAX_RUNNING_CODING_AGENTS; i++) {
      const started = await manager.codingDelegator.start(caller.id, { provider: 'codex', instruction: `Task ${i}`, access: 'read-only' });
      if (!started.ok) throw new Error(started.error);
    }
    expect(await manager.codingDelegator.start(caller.id, { provider: 'codex', instruction: 'One more.', access: 'read-only' }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/codex sessions you started are still running/) });
    // Codex being full leaves Claude Code its own places.
    for (let i = 0; i < MAX_RUNNING_CODING_AGENTS; i++) {
      expect(await manager.codingDelegator.start(caller.id, { provider: 'claude-code', instruction: `Review ${i}`, access: 'read-only' }))
        .toMatchObject({ ok: true });
    }
    expect(await manager.codingDelegator.start(caller.id, { provider: 'claude-code', instruction: 'One more.', access: 'read-only' }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/claude-code sessions you started are still running/) });
  });

  test('starts made at once from one caller cannot all pass the cap', async () => {
    const caller = await parent();
    const results = await Promise.all(Array.from({ length: MAX_RUNNING_CODING_AGENTS + 2 }, (_, i) =>
      manager.codingDelegator.start(caller.id, { provider: 'codex', instruction: `Task ${i}`, access: 'read-only' })));
    expect(results.filter((r) => r.ok)).toHaveLength(MAX_RUNNING_CODING_AGENTS);
    expect(results.filter((r) => !r.ok)).toEqual([
      expect.objectContaining({ error: expect.stringMatching(/still running, the most at once/) }),
      expect.objectContaining({ error: expect.stringMatching(/still running, the most at once/) }),
    ]);
  });

  test('only a coding session may start one', async () => {
    expect(await manager.codingDelegator.start('sess_missing', { provider: 'codex', instruction: 'X', access: 'read-only' }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/starts coding agents from a coding-agent session/) });
  });
});

describe('the bridge tools', () => {
  const tools = (readOnly = false) => Object.fromEntries(createCodingAgentTools({ readOnly }).map((t) => [t.name, t]));
  async function call(name: string, args: Record<string, unknown>, sessionId?: string, readOnly = false) {
    const run = () => tools(readOnly)[name].executor(args) as Promise<string>;
    return JSON.parse(sessionId ? await runWithSessionContext({ sessionId, kind: 'claude-code' }, run) : await run());
  }

  beforeEach(async () => {
    // No guideline picker on the user's connections, and no knowledge engine.
    vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue(undefined);
    const { InMemoryKnowledgeStore } = await import(new URL('../../../../core/test/unit/knowledgeStoreFake.ts', import.meta.url).href);
    configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
    setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
  });
  afterEach(() => setKnowledgeStoreForTests(null));

  test('start says what an assignment must carry, within 600 characters more than before', () => {
    const instruction = tools().coding_agent_start.parameters.find((p) => p.name === 'instruction')!;
    const description = instruction.description!;
    // A literal from the checklist itself: against a core build without it the import is undefined,
    // `toContain` stringifies that, and the bare assertion below would match the word "undefined".
    expect(description).toContain('Write it for a reader who has seen none of your conversation');
    expect(description).toContain(ASSIGNMENT_CHECKLIST);
    // It was "The whole assignment." (21 characters), and the checklist may add at most 600.
    expect(description.length - 21).toBeGreaterThan(200);
    expect(description.length - 21).toBeLessThanOrEqual(600);
  });

  test('start returns at once, wait answers running and then the report', async () => {
    const caller = await parent();
    const started = await call('coding_agent_start', { provider: 'claude-code', instruction: 'Read the README and summarise it.' }, caller.id);
    expect(started).toMatchObject({ ok: true, provider: 'claude-code', access: 'read-only', status: 'running', next: expect.stringContaining('coding_agent_wait') });
    await vi.waitFor(() => expect(gates.has(started.sessionId)).toBe(true));
    expect(await call('coding_agent_wait', { session_id: started.sessionId, seconds: 1 }, caller.id))
      .toMatchObject({ ok: true, status: 'running', lastMessage: 'Working on claude-code task.' });
    gates.get(started.sessionId)!();
    const done = await call('coding_agent_wait', { session_id: started.sessionId }, caller.id);
    // A read-only Claude Code run had no shell, and its report says so.
    expect(done).toMatchObject({ ok: true, status: 'completed', report: 'REPORT from claude-code', accessNote: expect.stringContaining('no shell') });
  });

  test('start offers Antigravity and Mistral Agents, and the report of a read-only run says what it could not do', async () => {
    expect(tools().coding_agent_start.parameters.find((p) => p.name === 'provider')!.enum).toEqual(['codex', 'claude-code', 'antigravity', 'mistral-agents']);
    expect(tools().list_coding_models.parameters.find((p) => p.name === 'provider')!.enum).toEqual(['codex', 'claude-code', 'antigravity', 'mistral-agents']);
    const caller = await parent();
    const started = await call('coding_agent_start', { provider: 'antigravity', instruction: 'Read the README and summarise it.' }, caller.id);
    expect(started).toMatchObject({ ok: true, provider: 'antigravity', access: 'read-only', status: 'running' });
    await vi.waitFor(() => expect(gates.has(started.sessionId)).toBe(true));
    gates.get(started.sessionId)!();
    expect(await call('coding_agent_wait', { session_id: started.sessionId }, caller.id))
      .toMatchObject({ ok: true, status: 'completed', report: 'REPORT from antigravity', accessNote: expect.stringContaining('refused') });
  });

  test('list_coding_models answers for all four agents, or the one asked for', async () => {
    const caller = await parent();
    const all = await call('list_coding_models', {}, caller.id);
    expect(Object.keys(all)).toEqual(expect.arrayContaining(['codex', 'claude-code', 'antigravity', 'mistral-agents']));
    expect(await call('list_coding_models', { provider: 'mistral-agents' }, caller.id)).toMatchObject({ ok: true, 'mistral-agents': { defaultModel: 'mistral-large-4' } });
    expect(await call('list_coding_models', { provider: 'gemini' }, caller.id)).toMatchObject({ ok: false, error: expect.stringContaining('mistral-agents') });
  });

  test('refuses what it cannot do, and says why', async () => {
    const caller = await parent();
    expect(await call('coding_agent_start', { provider: 'codex', instruction: 'Fix it.', access: 'workspace-write' }, caller.id, true))
      .toMatchObject({ ok: false, error: expect.stringMatching(/read-only/) });
    expect(await call('coding_agent_start', { provider: 'gemini', instruction: 'X' }, caller.id)).toMatchObject({ ok: false });
    expect(await call('coding_agent_start', { provider: 'codex', instruction: 'X', directory: 'relative/path' }, caller.id)).toMatchObject({ ok: false, error: expect.stringMatching(/absolute/) });
    expect(await call('coding_agent_wait', { session_id: 'sess_nope' }, caller.id)).toMatchObject({ ok: false, error: 'No coding agent you started has that id.' });
    expect(await call('coding_agent_start', { provider: 'codex', instruction: 'X' })).toMatchObject({ ok: false, error: expect.stringMatching(/not available/) });
    setCodingDelegator(undefined);
    expect(await call('coding_agent_start', { provider: 'codex', instruction: 'X' }, caller.id)).toMatchObject({ ok: false, error: expect.stringMatching(/not available/) });
  });
});
