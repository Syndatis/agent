/**
 * Followup chats: read-only previous session tools (without nudging/wait),
 * previous connection info in the system prompt, native and coding-agent
 * followup creation & resume, optional handoff note from the previous model,
 * KnowledgeMcpBridge exposure, and REST routes.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConnectionService, FileService, setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import express from 'express';
import request from 'supertest';

import type { BufferedEvent } from '../../../src/instrumentation/event-log.js';
import { createSessionsRouter } from '../../../src/routes/sessionsRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { createCodingRunner } from '../../../src/services/coding/runner.js';
import { getExecutorModels } from '../../../src/services/ExecutorModels.js';
import {
  createFollowupTools,
  describePreviousConnection,
  followupPrompt,
  HANDOFF_NOTE_PROMPT,
  setFollowupHost,
  type FollowupTarget,
} from '../../../src/services/followup.js';
import { KnowledgeMcpBridge } from '../../../src/services/KnowledgeMcpBridge.js';
import type { ReflectionHost } from '../../../src/services/reflection.js';
import { ChatSession } from '../../../src/sessions/ChatSession.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';
import type { Session } from '../../../src/sessions/Session.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';

vi.mock('../../../src/services/ExecutorModels.js', () => ({ getExecutorModels: vi.fn() }));

const sampleLog: BufferedEvent[] = [
  { seq: 1, event: { type: 'message_user', data: { content: 'Refactor the parser' } } as never },
  { seq: 2, event: { type: 'token', data: { delta: 'noise' } } as never },
  { seq: 3, event: { type: 'tool_call', data: { name: 'fs_read', arguments: { path: 'parser.ts' } } } as never },
  { seq: 4, event: { type: 'tool_result', data: { name: 'fs_read', result: 'export function parse() {}' } } as never },
  { seq: 5, event: { type: 'message_assistant', data: { content: 'Read parser.ts and mapped the AST.' } } as never },
];

function fakeHost(session: Partial<Session>): ReflectionHost {
  return {
    getOrResumeSession: async () => session as Session,
    listSessions: () => [{ id: 'child', type: 'chat', status: 'completed', title: 'Subtask', createdAt: '', updatedAt: '', metadata: { parentSessionId: 'prev-1' } } as never],
    readStoredEvents: async (_id, { afterSeq = 0, beforeSeq = Infinity, limit = 2000 }) => sampleLog.filter((e) => e.seq > afterSeq && e.seq < beforeSeq).slice(0, limit),
    readStoredTail: async (_id, limit) => sampleLog.slice(-limit).reverse(),
    readStoredEvent: async (_id, seq) => sampleLog.find((e) => e.seq === seq) ?? null,
  };
}

const fakeTargetSession = () => ({
  id: 'prev-1',
  type: 'chat',
  status: 'idle',
  getHead: () => ({
    id: 'prev-1', type: 'chat', status: 'idle', title: 'Parser refactor', createdAt: 'c', updatedAt: 'u',
    metadata: { connectionId: 'openai-main', model: 'gpt-5', projectDirectory: '/work/repo' },
  }),
  queuedMessages: () => [],
  lastAssistantText: () => 'Read parser.ts and mapped the AST.',
  recentMessages: () => [{ role: 'user', content: 'Refactor the parser', timestamp: 't1' }, { role: 'assistant', content: 'Read parser.ts and mapped the AST.', timestamp: 't2' }],
}) as unknown as Session;

describe('followup prompt and read-only tools', () => {
  it('describes the previous connection and omits nudging tools from prompt and toolset', async () => {
    const target: FollowupTarget = {
      id: 'prev-1', title: 'Parser refactor',
      connectionId: 'conn-1', connectionName: 'OpenAI GPT-5', provider: 'openai', model: 'gpt-5', effort: 'high',
    };
    expect(describePreviousConnection(target)).toBe('OpenAI GPT-5 (id conn-1), provider openai, model gpt-5, effort high');
    const prompt = followupPrompt(target);
    expect(prompt).toContain('"Parser refactor" (id prev-1)');
    expect(prompt).toContain('Previous session connection: OpenAI GPT-5 (id conn-1), provider openai, model gpt-5, effort high.');
    expect(prompt).toContain('followup_status');
    expect(prompt).toContain('followup_history');
    expect(prompt).not.toContain('reflect_nudge');
    expect(prompt).not.toContain('reflect_wait');
    expect(prompt).not.toContain('Handoff note from the previous model');

    const withNote = followupPrompt({ ...target, handoffNote: 'Completed lexer rewrite; tests pending.' });
    expect(withNote).toContain('## Handoff note from the previous model');
    expect(withNote).toContain('Completed lexer rewrite; tests pending.');

    const tools = createFollowupTools(fakeHost(fakeTargetSession()), 'prev-1');
    expect(tools.map((t) => t.name)).toEqual(['followup_status', 'followup_history']);
    expect(tools.every((t) => t.readOnly === true)).toBe(true);

    const status = JSON.parse(String(await tools[0].executor({})));
    expect(status).toMatchObject({ id: 'prev-1', title: 'Parser refactor', directory: '/work/repo', latestAssistantText: 'Read parser.ts and mapped the AST.' });

    const history = JSON.parse(String(await tools[1].executor({ limit: 10 })));
    expect(history.lastSeq).toBe(5);
    expect(history.events.join('\n')).not.toContain('noise');
    expect(history.events).toContain('#3 tool_call: fs_read {"path":"parser.ts"}');

    const single = JSON.parse(String(await tools[1].executor({ seq: 4 })));
    expect(single).toMatchObject({ seq: 4, event: { type: 'tool_result' } });
  });

  it('exposes followup tools over KnowledgeMcpBridge and injects followupPrompt into coding runner instructions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'followup-bridge-'));
    const registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
    registry.ensureDefaults();
    setWorkspaceRegistry(registry);
    setFollowupHost(fakeHost(fakeTargetSession()));
    try {
      const target: FollowupTarget = {
        id: 'prev-1', title: 'Parser refactor', connectionName: 'Claude Code', provider: 'claude-code', model: 'claude-opus-4-6',
        handoffNote: 'Step 1 finished cleanly.',
      };
      // Coding runner puts followupPrompt into lease.instructions.
      let receivedInstructions = '';
      const runner = createCodingRunner({
        codex: async (_run, _emit, _perm, _sig, lease) => { receivedInstructions = lease.instructions; },
      });
      await runner(
        { provider: 'codex', projectDirectory: dir, access: 'workspace-write', prompt: 'Continue', followupOf: target },
        () => {}, async () => true, new AbortController().signal,
      );
      expect(receivedInstructions).toContain('Previous session connection: Claude Code, provider Claude Code (claude-code), model claude-opus-4-6.');
      expect(receivedInstructions).toContain('Step 1 finished cleanly.');

      // KnowledgeMcpBridge registers followup_status and followup_history as read-only & alwaysLoad.
      const bridge = new KnowledgeMcpBridge(() => 'http://127.0.0.1:4040/api/mcp/knowledge');
      const lease = bridge.issue({
        sessionId: 'f1', provider: 'codex', projectDirectory: dir, projectId: 'general', taskId: 'general:default', followupOf: target,
      });
      const app = express();
      app.use('/api/mcp/knowledge', bridge.router());
      const headers = { Host: '127.0.0.1:4040', Authorization: `Bearer ${lease.token}`, Accept: 'application/json, text/event-stream' };
      const list = await request(app).post('/api/mcp/knowledge').set(headers).send({
        jsonrpc: '2.0', id: 2, method: 'tools/list', params: {},
      }).expect(200);
      const bodyText = list.text;
      const toolsJson = JSON.parse(bodyText.startsWith('event:') ? bodyText.split('\n').find((l) => l.startsWith('data:'))!.slice(5) : bodyText);
      const followupTools = (toolsJson.result.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean }; _meta?: Record<string, unknown> }>)
        .filter((t) => t.name.startsWith('followup_'));
      expect(followupTools.map((t) => t.name)).toEqual(['followup_status', 'followup_history']);
      expect(followupTools.every((t) => t.annotations?.readOnlyHint === true && t._meta?.['anthropic/alwaysLoad'] === true)).toBe(true);
      await lease.close();
    } finally {
      setFollowupHost(undefined);
      setWorkspaceRegistry(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function fakeExecutor(reply = 'Done.') {
  let systemPrompt = '';
  const tools = new Map<string, { name: string }>();
  const messages: unknown[] = [];
  return {
    execute: vi.fn().mockResolvedValue({ content: reply }),
    executeStreaming: vi.fn().mockImplementation(async () => ({ content: reply })),
    setSystemPrompt: vi.fn((p: string) => { systemPrompt = p; }),
    getSystemPrompt: vi.fn(() => systemPrompt),
    setModel: vi.fn(),
    setParams: vi.fn(),
    getMessages: vi.fn(() => messages),
    interrupt: vi.fn(),
    setInstrumentation: vi.fn(),
    addTool: vi.fn((t: { name: string }) => { tools.set(t.name, t); }),
    getTool: vi.fn((name: string) => tools.get(name)),
    removeTool: vi.fn((name: string) => { tools.delete(name); }),
    listTools: vi.fn(() => [...tools.values()]),
    setAutoPerformTool: vi.fn(),
    clearTools: vi.fn(() => tools.clear()),
  } as any;
}

describe('SessionManager followup creation, handoff notes, resume, and routes', () => {
  let dir: string;
  let store: ChatHistoryStore;
  let manager: SessionManager;
  let connections: Record<string, ConnectionConfig>;
  let executors: Map<string, ReturnType<typeof fakeExecutor>>;
  const workflowManager = { getExecution: async () => undefined, hydrateExecutionFromRow: async () => undefined } as never;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'followup-session-'));
    vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(dir);
    const registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
    registry.ensureDefaults();
    setWorkspaceRegistry(registry);
    store = new ChatHistoryStore(join(dir, 'chats.db'));
    await store.initialize();
    manager = new SessionManager(workflowManager, store);
    connections = {
      connA: { id: 'connA', name: 'Primary OpenAI', provider: 'openai', apiKey: 'k', model: 'gpt-5' },
      connB: { id: 'connB', name: 'Backup Anthropic', provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-4-6' },
      codexConn: { id: 'codexConn', name: 'Codex CLI', provider: 'codex', model: 'o3', reasoningEffort: 'high', metadata: { directory: dir } },
      inactiveConn: { id: 'inactiveConn', name: 'Deactivated', provider: 'openai', apiKey: 'k', model: 'm', active: false },
    };
    executors = new Map();
    vi.spyOn(ConnectionService, 'getDefaultConnectionId').mockReturnValue('connA');
    vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue('connA');
    vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id) => connections[id] ?? null);
    vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async (conn) => {
      const ex = fakeExecutor(conn.id === 'connA' ? 'Handoff summary: lexer done, parser next.' : 'Continuing work.');
      executors.set(conn.id, ex);
      return ex;
    });
    vi.mocked(getExecutorModels).mockResolvedValue({
      models: [{ id: 'o3', name: 'o3', efforts: ['low', 'high'] }],
      efforts: ['low', 'high'],
    });
  });

  afterEach(async () => {
    await manager.shutdown();
    await store.close();
    setWorkspaceRegistry(null);
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates a native followup chat with previous connection info, read-only history tools, and resumes cleanly', async () => {
    const sourceId = await manager.createChatSession({ connectionId: 'connA', title: 'Build parser', projectDirectory: dir });
    const source = manager.getSession(sourceId) as ChatSession;
    await source.sendMessage('Start building the parser');

    const followupId = await manager.createChatSession({ followupOf: sourceId, connectionId: 'connB' });
    const followup = manager.getSession(followupId) as ChatSession;
    expect(followup).toBeInstanceOf(ChatSession);

    const snap = followup.getSnapshot();
    expect(snap.title).toBe('Followup: Build parser');
    expect(snap.metadata).toMatchObject({
      connectionId: 'connB',
      projectDirectory: dir,
      followupOf: { id: sourceId, title: 'Build parser', connectionId: 'connA', connectionName: 'Primary OpenAI', provider: 'openai', model: 'gpt-5' },
    });

    const exB = executors.get('connB')!;
    expect(exB.getSystemPrompt()).toContain('Previous session connection: Primary OpenAI (id connA), provider openai, model gpt-5.');
    expect(exB.getTool('followup_status')).toBeTruthy();
    expect(exB.getTool('followup_history')).toBeTruthy();
    expect(exB.getTool('reflect_nudge')).toBeUndefined();
    expect(exB.getTool('reflect_wait')).toBeUndefined();

    // Persists and restores followup tools + prompt across restart.
    await followup.flush();
    await manager.shutdown();
    executors.clear();
    manager = new SessionManager(workflowManager, store);
    const resumed = await manager.getOrResumeSession(followupId);
    expect(resumed).toBeInstanceOf(ChatSession);
    expect(resumed!.getSnapshot().metadata?.followupOf).toMatchObject({ id: sourceId, connectionName: 'Primary OpenAI' });
    const resumedEx = executors.get('connB')!;
    expect(resumedEx.getTool('followup_status')).toBeTruthy();
    expect(resumedEx.getTool('followup_history')).toBeTruthy();
    expect(resumedEx.getTool('reflect_nudge')).toBeUndefined();
    expect(resumedEx.getSystemPrompt()).toContain('Primary OpenAI (id connA)');
  });

  it('asks the previous model for a handoff note when handoffNote is true and includes it in prompt and notice', async () => {
    const sourceId = await manager.createChatSession({ connectionId: 'connA', title: 'Parser work', projectDirectory: dir });
    const source = manager.getSession(sourceId) as ChatSession;
    await source.sendMessage('Do step 1');
    const exA = executors.get('connA')!;
    exA.executeStreaming.mockResolvedValueOnce({ content: 'Handoff: Step 1 complete in parser.ts; Step 2 remaining.' });

    const followupId = await manager.createChatSession({ followupOf: sourceId, connectionId: 'connB', handoffNote: true });
    expect(exA.executeStreaming).toHaveBeenLastCalledWith(expect.stringContaining(HANDOFF_NOTE_PROMPT), expect.any(Function), undefined);

    const followup = manager.getSession(followupId) as ChatSession;
    expect(followup.getSnapshot().metadata?.followupOf).toMatchObject({
      id: sourceId,
      handoffNote: 'Handoff: Step 1 complete in parser.ts; Step 2 remaining.',
    });
    expect(executors.get('connB')!.getSystemPrompt()).toContain('Handoff: Step 1 complete in parser.ts; Step 2 remaining.');
    const notices = followup.sseInstrumentation.exportLog().filter((e) => e.event.type === 'notice');
    const note = notices.find((n) => String((n.event.data as { message?: string }).message).includes('Handoff: Step 1 complete in parser.ts'));
    expect(note?.event.data).toMatchObject({ level: 'info', markdown: true });
  });

  it('creates a coding-agent followup chat (e.g. Codex) with followupOf persisted and restored', async () => {
    const sourceId = await manager.createChatSession({ connectionId: 'connA', title: 'Parser work', projectDirectory: dir });
    const source = manager.getSession(sourceId) as ChatSession;
    await source.sendMessage('Investigate bug');
    executors.get('connA')!.executeStreaming.mockResolvedValueOnce({ content: 'Found root cause in lexer.ts.' });

    const followupId = await manager.createChatSession({ followupOf: sourceId, connectionId: 'codexConn', handoffNote: true });
    const coding = manager.getSession(followupId);
    expect(coding).toBeInstanceOf(CodingSession);
    expect(coding!.getSnapshot().metadata).toMatchObject({
      connectionId: 'codexConn',
      externalProvider: 'codex',
      followupOf: { id: sourceId, connectionName: 'Primary OpenAI', handoffNote: 'Found root cause in lexer.ts.' },
    });

    await manager.shutdown();
    manager = new SessionManager(workflowManager, store);
    const resumed = await manager.getOrResumeSession(followupId);
    expect(resumed).toBeInstanceOf(CodingSession);
    expect(resumed!.getSnapshot().metadata?.followupOf).toMatchObject({ id: sourceId, handoffNote: 'Found root cause in lexer.ts.' });
  });

  it('fails cleanly without creating a followup session when the handoff note fails or target connection is inactive', async () => {
    const sourceId = await manager.createChatSession({ connectionId: 'connA', title: 'Quota test', projectDirectory: dir });
    const source = manager.getSession(sourceId) as ChatSession;
    await source.sendMessage('Hello');

    // Inactive target fails before asking the previous model.
    const callsBefore = executors.get('connA')!.executeStreaming.mock.calls.length;
    await expect(manager.createChatSession({ followupOf: sourceId, connectionId: 'inactiveConn', handoffNote: true }))
      .rejects.toThrow(/deactivated/i);
    expect(executors.get('connA')!.executeStreaming.mock.calls.length).toBe(callsBefore);

    // Failed previous model returns 502 with expose:true and creates no followup.
    executors.get('connA')!.executeStreaming.mockRejectedValueOnce(new Error('quota exceeded'));
    await expect(manager.createChatSession({ followupOf: sourceId, connectionId: 'connB', handoffNote: true }))
      .rejects.toMatchObject({ status: 502, expose: true });
    expect(await manager.listFollowups(sourceId)).toEqual([]);
  });

  it('routes POST /:id/followup and GET /:id/followups work end to end', async () => {
    const sourceId = await manager.createChatSession({ connectionId: 'connA', title: 'Route test', projectDirectory: dir });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, { session: { apiKey: 'test' } }); next(); });
    app.use('/api/agent-sessions', createSessionsRouter(manager));
    app.use(errorHandler);

    await request(app).post('/api/agent-sessions/no-such-id/followup').send({ connectionId: 'connB' }).expect(404);
    await request(app).post(`/api/agent-sessions/${sourceId}/followup`).send({ handoffNote: 'yes' }).expect(400);

    const created = await request(app)
      .post(`/api/agent-sessions/${sourceId}/followup`)
      .send({ connectionId: 'connB', handoffNote: false })
      .expect(201);
    const followupId = created.body.sessionId as string;
    expect(followupId).toBeTruthy();

    const listed = await request(app).get(`/api/agent-sessions/${sourceId}/followups`).expect(200);
    expect(listed.body.followups).toEqual([
      expect.objectContaining({ id: followupId, title: 'Followup: Route test' }),
    ]);
  });
});
