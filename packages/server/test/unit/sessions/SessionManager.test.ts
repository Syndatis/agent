import { ConnectionService } from '@syndatis-agent/core/services';
import { RoundRobinHardwareQueue, setHardwareQueueProvider } from '@syndatis-agent/core/services/hardware-queue';
import { type MeshProvider, setMeshProvider } from '@syndatis-agent/core/services/mesh';

import { COORDINATOR_PROMPT } from '../../../src/services/coordinator-tools.js';
import { MAIN_CHAT_PROMPT } from '../../../src/services/main-chat.js';
import { ChatSession } from '../../../src/sessions/ChatSession.js';
import { SelfImprovementSession } from '../../../src/sessions/SelfImprovementSession.js';
import { endedMidTurn, SessionManager } from '../../../src/sessions/SessionManager.js';
import { WorkflowSession } from '../../../src/sessions/WorkflowSession.js';

vi.mock('@syndatis-agent/core/services', () => ({
  ConnectionService: {
    getConnection: vi.fn(),
    canRun: async (connection: { active?: boolean } | null) => !!connection && connection.active !== false,
    createExecutor: vi.fn(),
    getDefaultConnectionId: vi.fn(),
  },
  ConnectionInactiveError: class extends Error {
    constructor(c: { id: string; name?: string }) {
      super(`The connection '${c.name || c.id}' is deactivated.`);
    }
  },
  inactiveConnectionError: async () => undefined,
  McpService: { readServers: () => [] },
  // A resumed or created chat resolves its project/task through the registry;
  // the tests care about the history, not the grouping, so it answers with the
  // defaults the real one would hand out for an unfiled session.
  getWorkspaceRegistry: () => ({
    resolveScope: (scope?: { projectId?: string; taskId?: string }) => ({
      projectId: scope?.projectId ?? 'general',
      taskId: scope?.taskId ?? 'general:default',
    }),
    getProject: (id: string) => ({ id, name: id }),
    getTask: (id: string) => ({ id, name: id }),
  }),
}));

const MockedConn = ConnectionService as unknown as Record<string, ReturnType<typeof vi.fn>>;

/** The event methods a stand-in store needs: events are stored one by one (session_events). */
function eventStore(log: Array<{ seq: number; event: { type: string; data?: unknown } }> = []) {
  return {
    appendEvents: vi.fn().mockResolvedValue(undefined),
    readEvents: vi.fn().mockResolvedValue(log),
    readEventTail: vi.fn().mockResolvedValue(log),
    readEventsOfTypes: vi.fn(async (_id: string, types: string[]) => log.filter((b) => types.includes(b.event.type))),
  };
}

function fakeExecutor() {
  return {
    execute: vi.fn().mockResolvedValue({ content: '' }),
    executeStreaming: vi.fn().mockResolvedValue({ content: '' }),
    setSystemPrompt: vi.fn(),
    setModel: vi.fn(),
    setParams: vi.fn(),
    getMessages: vi.fn(() => []),
    interrupt: vi.fn(),
    setInstrumentation: vi.fn(),
    addTool: vi.fn(),
    // attachToolSources probes for the ad-hoc workflow tool before adding it.
    getTool: vi.fn(() => undefined),
    setAutoPerformTool: vi.fn(),
  } as any;
}

function fakeWorkflowManager(overrides: Partial<{
  startWorkflow: (path: string, params: any) => Promise<string>;
  getExecutionStatus: (id: string) => any;
}> = {}) {
  return {
    hydrateExecutionFromRow: vi.fn().mockResolvedValue(null),
    startWorkflow: overrides.startWorkflow ?? vi.fn().mockResolvedValue('exec-1'),
    getExecutionStatus:
      overrides.getExecutionStatus ??
      vi.fn(() => ({ status: 'running', sseInstrumentation: { emitToClient: vi.fn() } })),
    provideHumanInput: vi.fn(() => true),
    cancelWorkflow: vi.fn(() => true),
    isAwaitingInput: vi.fn(() => false),
  } as any;
}

describe('SessionManager', () => {
  beforeEach(() => vi.clearAllMocks());

  describe('createChatSession', () => {
    test('applies and saves per-session model and effort without changing the connection', async () => {
      const connection = { id: 'c', provider: 'openai', model: 'original' };
      MockedConn.getConnection.mockResolvedValue(connection);
      const executor = fakeExecutor();
      MockedConn.createExecutor.mockResolvedValue(executor);
      const store = { ...eventStore(), write: vi.fn().mockResolvedValue(undefined) } as any;
      const manager = new SessionManager(fakeWorkflowManager(), store);
      const id = await manager.createChatSession({ connectionId: 'c', model: 'chosen', effort: 'high' });
      expect(executor.setModel).toHaveBeenCalledWith('chosen');
      expect(executor.setParams).toHaveBeenCalledWith(expect.objectContaining({ reasoning_effort: 'high' }));
      expect(manager.getSession(id)?.getSnapshot().metadata).toMatchObject({ model: 'chosen', effort: 'high' });
      expect(connection.model).toBe('original');
      await (manager.getSession(id) as any).persist();
      expect(store.write).toHaveBeenCalledWith(expect.objectContaining({ agentConfig: expect.objectContaining({ model: 'chosen', effort: 'high' }) }));
      store.getHistory = vi.fn().mockResolvedValue({ ...store.write.mock.calls[0][0], messages: [] });
      const workflowManager = fakeWorkflowManager();
      workflowManager.hydrateExecutionFromRow = vi.fn().mockResolvedValue(null);
      const resumed = await new SessionManager(workflowManager, store).getOrResumeSession(id);
      expect(resumed?.getSnapshot().metadata).toMatchObject({ model: 'chosen', effort: 'high' });
      // Reopened whether its connection is active or not: a deactivated one's turns refuse instead.
      expect(MockedConn.createExecutor).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'chosen', reasoningEffort: 'high' }), { allowInactive: true });
    });

    test("every chat can list and set the user's rules, with no plugin asked for", async () => {
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai', model: 'm' });
      const executor = fakeExecutor();
      MockedConn.createExecutor.mockResolvedValue(executor);
      await new SessionManager(fakeWorkflowManager(), { write: vi.fn() } as any).createChatSession({ connectionId: 'c' });
      const added = executor.addTool.mock.calls.map(([tool]: [{ name: string }]) => tool.name);
      expect(added).toEqual(expect.arrayContaining(['global_rule_set', 'global_rules_list', 'project_rule_set', 'project_rules_list', 'hardware_queue', 'mcp_servers', 'mcp_attach']));
    });

    test.each([true, false])('a chat has the mesh tools only while an instance is connected (%s)', async (active) => {
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai', model: 'm' });
      const executor = fakeExecutor();
      MockedConn.createExecutor.mockResolvedValue(executor);
      setMeshProvider({ active: () => active } as MeshProvider);
      try {
        await new SessionManager(fakeWorkflowManager(), { write: vi.fn() } as any).createChatSession({ connectionId: 'c' });
      } finally {
        setMeshProvider(undefined);
      }
      const added = executor.addTool.mock.calls.map(([tool]: [{ name: string }]) => tool.name).filter((name: string) => name.startsWith('mesh_'));
      expect(added.sort()).toEqual(active ? ['mesh_job', 'mesh_knowledge_fetch', 'mesh_knowledge_query', 'mesh_run', 'mesh_status'] : []);
    });

    test('switchChatConnection moves an idle chat and unloads it so its next use rebuilds it', async () => {
      MockedConn.getConnection.mockImplementation(async (id: string) =>
        id === 'ds4flash' ? { id, provider: 'openai-compatible', model: 'deepseek-flash', baseUrl: 'https://gw/v1' } : { id: 'c', provider: 'openai', model: 'm' });
      MockedConn.createExecutor.mockResolvedValue(fakeExecutor());
      const store = { ...eventStore(), write: vi.fn().mockResolvedValue(undefined), setConnection: vi.fn().mockResolvedValue(1) } as any;
      const manager = new SessionManager(fakeWorkflowManager(), store);
      const id = await manager.createChatSession({ connectionId: 'c' });

      expect(await manager.switchChatConnection(id, 'ds4flash', 'deepseek-v4.1-flash')).toEqual({ ok: true, connectionId: 'ds4flash', model: 'deepseek-v4.1-flash', continued: false });
      expect(store.setConnection).toHaveBeenCalledWith(id, {
        connectionId: 'ds4flash', provider: 'openai-compatible', model: 'deepseek-v4.1-flash', modelName: 'deepseek-v4.1-flash', endpoint: 'https://gw/v1',
      });
      expect(manager.getSession(id)).toBeNull();
    });

    test('switchChatConnection moves a chat opened but not yet written, saving it first', async () => {
      MockedConn.getConnection.mockImplementation(async (id: string) => ({ id, provider: id === 'mistral' ? 'mistral' : 'openai', model: 'm' }));
      MockedConn.createExecutor.mockResolvedValue(fakeExecutor());
      // As the real store: a chat has a row to change only once it is written.
      const rows = new Set<string>();
      const store = {
        ...eventStore(),
        write: vi.fn(async (row: { sessionId: string }) => { rows.add(row.sessionId); }),
        setConnection: vi.fn(async (id: string) => (rows.has(id) ? 1 : 0)),
      } as any;
      const manager = new SessionManager(fakeWorkflowManager(), store);
      const id = await manager.createChatSession({ connectionId: 'c' });
      expect(rows.has(id)).toBe(false);

      expect(await manager.switchChatConnection(id, 'mistral')).toEqual({ ok: true, connectionId: 'mistral', continued: false });
      expect(store.write).toHaveBeenCalledWith(expect.objectContaining({ sessionId: id, messages: [] }));
      expect(store.setConnection).toHaveBeenLastCalledWith(id, expect.objectContaining({ connectionId: 'mistral', provider: 'mistral' }));
      expect(manager.getSession(id)).toBeNull();
    });

    test('switchChatConnection refuses an unknown connection, a deactivated one, and a saved chat that is not there', async () => {
      MockedConn.getConnection.mockImplementation(async (id: string) =>
        (id === 'missing' ? null : { id, provider: 'openai', model: 'm', ...(id === 'off' ? { name: 'Out of credit', active: false } : {}) }));
      MockedConn.createExecutor.mockResolvedValue(fakeExecutor());
      const store = { ...eventStore(), getHistory: vi.fn().mockResolvedValue({ agentConfig: null, messages: [] }), write: vi.fn().mockResolvedValue(undefined), setConnection: vi.fn().mockResolvedValue(0) } as any;
      const manager = new SessionManager(fakeWorkflowManager(), store);
      const id = await manager.createChatSession({ connectionId: 'c' });
      expect(await manager.switchChatConnection(id, 'missing')).toMatchObject({ ok: false, status: 404 });
      expect(await manager.switchChatConnection(id, 'off')).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("'Out of credit' is deactivated") });
      expect(await manager.switchChatConnection('sess_gone', 'other')).toMatchObject({ ok: false, status: 404, error: "No saved chat 'sess_gone'." });
      expect(manager.getSession(id)).not.toBeNull();
    });

    // A chat whose model stops answering mid-turn (out of credit) has to get off
    // it then, not after the turn it can no longer finish.
    test('switchChatConnection stops a running chat, moves it, and has it carry on, passing the note', async () => {
      MockedConn.getConnection.mockImplementation(async (id: string) =>
        ({ id, name: id === 'free' ? 'Free tier' : 'Go plan', provider: 'openai', model: id === 'free' ? 'big-free' : 'm' }));
      MockedConn.createExecutor.mockResolvedValue(fakeExecutor());
      const store = { ...eventStore(), write: vi.fn().mockResolvedValue(undefined), setConnection: vi.fn().mockResolvedValue(1) } as any;
      const manager = new SessionManager(fakeWorkflowManager(), store);
      const id = await manager.createChatSession({ connectionId: 'go' });
      const live = manager.getSession(id) as any;
      const snapshot = live.getSnapshot.bind(live);
      live.getSnapshot = () => ({ ...snapshot(), status: 'running' });
      live.interrupt = vi.fn();
      live.settled = vi.fn().mockResolvedValue(true);
      const resumed = Object.assign(Object.create(ChatSession.prototype), { sendMessage: vi.fn().mockResolvedValue(undefined) });
      vi.spyOn(manager, 'getOrResumeSession').mockResolvedValue(resumed);

      expect(await manager.switchChatConnection(id, 'free', undefined, 'Go ran out of credit.')).toEqual({ ok: true, connectionId: 'free', continued: true });
      expect(live.interrupt).toHaveBeenCalled();
      expect(live.settled).toHaveBeenCalled();
      const [message] = resumed.sendMessage.mock.calls[0];
      expect(message).toContain('it now runs on Free tier (big-free), no longer on Go plan (m)');
      expect(message).toContain("The user's note: Go ran out of credit.");
    });

    test('a finished self-improvement run continues as a chat on its connection, under its id', async () => {
      MockedConn.getConnection.mockResolvedValue({ id: 'mistral', provider: 'mistral', model: 'mistral-large-4' });
      const store = { ...eventStore(), write: vi.fn().mockResolvedValue(undefined), convertToChat: vi.fn().mockResolvedValue(1) } as any;
      const manager = new SessionManager(fakeWorkflowManager(), store);
      const request = { mode: 'general' as const, connectionId: 'mistral', projectId: 'p', taskId: 'p:default' };
      const reports = ['plan', 'implement', 'report'].map((stage) => ({ stage, sessionId: `s-${stage}`, report: `${stage} done` }));
      const run = new SelfImprovementSession('sess_run', request, '/repo', manager, store, {
        progress: { next: 3, reports }, messages: [], status: 'completed', events: [],
      });
      (manager as any).sessions.set('sess_run', run);
      const chat = Object.assign(Object.create(ChatSession.prototype), { sendMessage: vi.fn().mockResolvedValue(undefined) });
      vi.spyOn(manager, 'getOrResumeSession').mockResolvedValue(chat);

      await run.sendMessage('What changed?');

      const [id, saved] = store.convertToChat.mock.calls[0];
      expect(id).toBe('sess_run');
      expect(saved.agentConfig).toMatchObject({ connectionId: 'mistral', provider: 'mistral', projectDirectory: '/repo', selfImprovementRun: request });
      expect(saved.agentConfig).not.toHaveProperty('selfImprovement');
      expect(saved.executorMessages[1].content).toContain('implement done');
      expect(saved).toMatchObject({ modelName: 'mistral-large-4' });
      expect(manager.getSession('sess_run')).toBeNull();
      expect(chat.sendMessage).toHaveBeenCalledWith('What changed?', undefined);
    });

    test('a finished run whose connection is gone stays a run and says why', async () => {
      MockedConn.getConnection.mockResolvedValue(null);
      const store = { ...eventStore(), write: vi.fn().mockResolvedValue(undefined), convertToChat: vi.fn() } as any;
      const manager = new SessionManager(fakeWorkflowManager(), store);
      const request = { mode: 'general' as const, connectionId: 'gone', projectId: 'p', taskId: 'p:default' };
      const run = new SelfImprovementSession('sess_run', request, '/repo', manager, store, {
        progress: { next: 3, reports: [] }, messages: [], status: 'completed', events: [],
      });
      await expect(run.sendMessage('Hello?')).rejects.toThrow("connection 'gone' no longer exists");
      expect(store.convertToChat).not.toHaveBeenCalled();
    });

    test('switchChatConnection leaves a chat where it is when its turn does not stop', async () => {
      MockedConn.getConnection.mockImplementation(async (id: string) => ({ id, provider: 'openai', model: 'm' }));
      MockedConn.createExecutor.mockResolvedValue(fakeExecutor());
      const store = { ...eventStore(), write: vi.fn().mockResolvedValue(undefined), setConnection: vi.fn().mockResolvedValue(1) } as any;
      const manager = new SessionManager(fakeWorkflowManager(), store);
      const id = await manager.createChatSession({ connectionId: 'c' });
      const live = manager.getSession(id) as any;
      const snapshot = live.getSnapshot.bind(live);
      live.getSnapshot = () => ({ ...snapshot(), status: 'running' });
      live.interrupt = vi.fn();
      live.settled = vi.fn().mockResolvedValue(false);
      expect(await manager.switchChatConnection(id, 'other')).toMatchObject({ ok: false, status: 409 });
      expect(store.setConnection).not.toHaveBeenCalled();
      expect(manager.getSession(id)).toBe(live);
    });

    test('throws when connection missing', async () => {
      MockedConn.getConnection.mockResolvedValue(null);
      const sm = new SessionManager(fakeWorkflowManager());
      await expect(sm.createChatSession({ connectionId: 'missing' })).rejects.toThrow(/not found/);
    });

    test('falls back to the starred default when no connection is named', async () => {
      MockedConn.getDefaultConnectionId.mockReturnValue('starred');
      MockedConn.getConnection.mockResolvedValue({ id: 'starred', provider: 'openai' });
      MockedConn.createExecutor.mockResolvedValue(fakeExecutor());
      const sm = new SessionManager(fakeWorkflowManager());

      const id = await sm.createChatSession({});
      expect(id).toMatch(/^sess_/);
      expect(MockedConn.getConnection).toHaveBeenCalledWith('starred');
    });

    test('treats an empty connectionId as absent, not as a lookup for \'\'', async () => {
      // The checked-in persona definitions in packages/core/personas use
      // `connectionId: ""` to mean "unset"; `??` alone would sail past the
      // fallback and then fail looking up the empty string.
      MockedConn.getDefaultConnectionId.mockReturnValue('starred');
      MockedConn.getConnection.mockResolvedValue({ id: 'starred', provider: 'openai' });
      MockedConn.createExecutor.mockResolvedValue(fakeExecutor());
      const sm = new SessionManager(fakeWorkflowManager());

      await sm.createChatSession({ connectionId: '   ' });
      expect(MockedConn.getConnection).toHaveBeenCalledWith('starred');
    });

    test('explains itself when there is no connection and no default', async () => {
      MockedConn.getDefaultConnectionId.mockReturnValue(undefined);
      const sm = new SessionManager(fakeWorkflowManager());
      await expect(sm.createChatSession({})).rejects.toThrow(/no default connection is configured/);
    });

    test('returns an id and stores the session', async () => {
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai' });
      MockedConn.createExecutor.mockResolvedValue(fakeExecutor());
      const sm = new SessionManager(fakeWorkflowManager());
      const id = await sm.createChatSession({ connectionId: 'c', title: 'T' });
      expect(id).toMatch(/^sess_/);
      const session = sm.getSession(id);
      expect(session).not.toBeNull();
      expect(session?.type).toBe('chat');
    });
  });

  describe('createWorkflowSession', () => {
    test('calls startWorkflow and stores session', async () => {
      const manager = fakeWorkflowManager();
      const sm = new SessionManager(manager);
      const id = await sm.createWorkflowSession({ workflowPath: 'wf.json' });
      // Third arg is an options bag (connectionOverride, descriptiveMode); empty when
      // neither is supplied by the caller.
      expect(manager.startWorkflow).toHaveBeenCalledWith('wf.json', {}, expect.objectContaining({}));
      const session = sm.getSession(id);
      expect(session?.type).toBe('workflow');
    });

    test('throws if manager loses the execution immediately', async () => {
      const manager = fakeWorkflowManager({
        startWorkflow: vi.fn().mockResolvedValue('exec-x'),
        getExecutionStatus: vi.fn(() => null),
      });
      const sm = new SessionManager(manager);
      await expect(sm.createWorkflowSession({ workflowPath: 'wf.json' })).rejects.toThrow(/could not be located/);
    });
  });

  describe('background workflows', () => {
    test('a main chat can start one, another chat cannot', async () => {
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai' });
      const sm = new SessionManager(fakeWorkflowManager());
      const toolsOf = async (params: Record<string, unknown>) => {
        const executor = fakeExecutor();
        MockedConn.createExecutor.mockResolvedValue(executor);
        await sm.createChatSession({ connectionId: 'c', ...params });
        return executor.addTool.mock.calls.map(([tool]: [{ name: string }]) => tool.name);
      };
      expect(await toolsOf({ allowAllSubagents: true })).toContain('run_workflow');
      expect(await toolsOf({ coordinator: true })).toContain('run_workflow');
      expect(await toolsOf({})).not.toContain('run_workflow');
    });

    test('a finished run wakes the idle chat that started it', async () => {
      const executor = fakeExecutor();
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai' });
      MockedConn.createExecutor.mockResolvedValue(executor);
      let finished: (run: unknown) => void = () => {};
      const sm = new SessionManager({ ...fakeWorkflowManager(), onRunFinished: (listener: typeof finished) => { finished = listener; } } as any);
      const chat = await sm.createChatSession({ connectionId: 'c' });
      finished({ executionId: 'exec-1', parentSessionId: chat, outcome: 'completed', workflow: 'audit', startTime: new Date(), result: { report: 'clean' } });
      await vi.waitFor(() => expect(sm.getSession(chat)?.recentMessages(5)[0]).toMatchObject({ role: 'user', content: expect.stringContaining('clean') }));
    });

    test('a chat resumes only the runs it started', async () => {
      const workflows = { ...fakeWorkflowManager(), getPersistedExecution: vi.fn(async () => ({ parentSessionId: 'sess_a' })), resumeWorkflow: vi.fn(async () => true) };
      const sm = new SessionManager(workflows as any);
      await expect(sm.resumeStartedWorkflow('sess_b', 'exec-1')).rejects.toThrow(/No workflow run/);
      expect(workflows.resumeWorkflow).not.toHaveBeenCalled();
      expect(await sm.resumeStartedWorkflow('sess_a', 'exec-1')).toEqual({ sessionId: 'exec-1', executionId: 'exec-1' });
    });
  });

  describe('listSessions / deleteSession', () => {
    test('lists all active sessions', async () => {
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai' });
      MockedConn.createExecutor.mockResolvedValue(fakeExecutor());
      const sm = new SessionManager(fakeWorkflowManager());
      await sm.createChatSession({ connectionId: 'c' });
      await sm.createChatSession({ connectionId: 'c' });
      expect(sm.listSessions()).toHaveLength(2);
    });

    test('deleteSession removes the entry and returns true', async () => {
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai' });
      MockedConn.createExecutor.mockResolvedValue(fakeExecutor());
      const sm = new SessionManager(fakeWorkflowManager());
      const id = await sm.createChatSession({ connectionId: 'c' });
      expect(await sm.deleteSession(id)).toBe(true);
      expect(sm.getSession(id)).toBeNull();
    });

    test('deleteSession returns false for unknown id', async () => {
      const sm = new SessionManager(fakeWorkflowManager());
      expect(await sm.deleteSession('nope')).toBe(false);
    });

    test('deleting a session retains protected hardware until its workload stops', async () => {
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai' });
      MockedConn.createExecutor.mockResolvedValue(fakeExecutor());
      const sm = new SessionManager(fakeWorkflowManager());
      const id = await sm.createChatSession({ connectionId: 'c' });
      const queue = new RoundRobinHardwareQueue();
      let stopped = false;
      const stop = vi.fn();
      setHardwareQueueProvider(queue);
      try {
        const held = await queue.acquire(id, 'gpu', { releaseGuard: { identity: 'scope', create: () => ({ identity: 'scope', canRelease: () => stopped, requestStop: stop, dispose() {} }) } });
        const waiting = queue.acquire('competitor', 'gpu');
        expect(await sm.deleteSession(id)).toBe(true);
        expect(sm.getSession(id)).toBeNull();
        expect(queue.getGrant(held.id)?.releasePending).toBe(true);
        expect(queue.status('gpu')[0].waiters[0].sessionId).toBe('competitor');
        expect(stop).toHaveBeenCalledTimes(1);
        stopped = true;
        expect((await waiting).sessionId).toBe('competitor');
      } finally {
        stopped = true;
        queue.drain();
        setHardwareQueueProvider(undefined);
      }
    });

    test('deleteSession of an id no store has reports false, though the workflow DELETE ran', async () => {
      const wm = fakeWorkflowManager();
      wm.deleteExecution = vi.fn(async (id: string) => id === 'exec_known');
      const store = { deleteChat: vi.fn().mockResolvedValue(0) } as any;
      const sm = new SessionManager(wm, store);
      expect(await sm.deleteSession('exec_unknown')).toBe(false);
      expect(await sm.deleteSession('exec_known')).toBe(true);
      expect(wm.deleteExecution).toHaveBeenCalledTimes(2);
    });
  });

  describe('resumeWorkflowSession', () => {
    test("a revived run keeps its stored title and the chat that launched it", async () => {
      const wm = fakeWorkflowManager();
      wm.hydrateExecutionFromRow = vi.fn().mockResolvedValue({ executionId: 'exec_1', workflowPath: 'wf.json', status: 'completed', sseInstrumentation: {}, workflowConfig: {} });
      const sessionStore = { getWorkflow: vi.fn().mockResolvedValue({ executionId: 'exec_1', title: 'Review the parser', parentSessionId: 'sess_parent' }) } as any;
      const sm = new SessionManager(wm, undefined, sessionStore);
      const session = await sm.getOrResumeSession('exec_1');
      expect(session).toBeInstanceOf(WorkflowSession);
      const snapshot = session!.getSnapshot();
      expect(snapshot.title).toBe('Review the parser');
      expect(snapshot.metadata).toMatchObject({ parentSessionId: 'sess_parent' });
    });

    test('a run opens under the session id it was started with after a restart', async () => {
      const wm = fakeWorkflowManager();
      wm.hydrateExecutionFromRow = vi.fn(async (id: string) => id === 'exec_1' ? { executionId: 'exec_1', workflowPath: 'wf.json', status: 'completed', sseInstrumentation: {}, workflowConfig: {} } : null);
      const sessionStore = { getWorkflow: vi.fn().mockResolvedValue(null), executionOfSession: vi.fn(async (id: string) => id === 'sess_run' ? 'exec_1' : null) } as any;
      const sm = new SessionManager(wm, undefined, sessionStore);
      const session = await sm.getOrResumeSession('sess_run');
      expect(session).toBeInstanceOf(WorkflowSession);
      expect((session as WorkflowSession).executionId).toBe('exec_1');
      expect(session!.id).toBe('sess_run');
      expect(await sm.getOrResumeSession('sess_other')).toBeNull();
    });

    test.each([['sess_run', 'exec_1'], ['exec_1', 'sess_run']])('a run opened as %s and then as %s is listed once, under its session id', async (first, second) => {
      const wm = fakeWorkflowManager();
      wm.hydrateExecutionFromRow = vi.fn(async (id: string) => id === 'exec_1' ? { executionId: 'exec_1', workflowPath: 'wf.json', status: 'running', sseInstrumentation: {}, workflowConfig: {} } : null);
      wm.deleteExecution = vi.fn(async () => true);
      const sessionStore = { getWorkflow: vi.fn().mockResolvedValue(null), executionOfSession: vi.fn(async (id: string) => id === 'sess_run' ? 'exec_1' : null) } as any;
      const sm = new SessionManager(wm, undefined, sessionStore);
      await sm.getOrResumeSession(first);
      expect(sm.listSessions().map((s) => s.id)).toEqual([first]);
      await sm.getOrResumeSession(second);
      expect(sm.listSessions().map((s) => s.id)).toEqual(['sess_run']);
      // Either id still opens it, and deleting it leaves nothing behind.
      expect(sm.getSession('exec_1')).toBeInstanceOf(WorkflowSession);
      expect(await sm.deleteSession('sess_run')).toBe(true);
      expect(sm.listSessions()).toEqual([]);
    });
  });

  describe('endedMidTurn', () => {
    const log = (...types: string[]) => types.map((type, i) => ({ seq: i + 1, event: { type, data: {} } }));
    test('a chat at rest stays at rest after idle-time events', () => {
      expect(endedMidTurn(log('message_user', 'message_assistant', 'done', 'goal_updated'))).toBe(false);
      expect(endedMidTurn(log('message_user', 'done', 'progress', 'context_compacted', 'token_usage_updated'))).toBe(false);
      expect(endedMidTurn(log('message_user', 'turn_ended', 'progress', 'title_updated'))).toBe(false);
      expect(endedMidTurn(log('goal_updated', 'progress'))).toBe(false);
    });
    test('a user message after the last rest, or a tail cut off inside one long turn, is mid-turn', () => {
      expect(endedMidTurn(log('message_user', 'done', 'message_user', 'progress'))).toBe(true);
      expect(endedMidTurn(log('done', 'message_user', 'tool_call', 'notice'))).toBe(true);
      expect(endedMidTurn(log('subagent_tool_call', 'subagent_tool_result'))).toBe(true);
    });
  });

  describe('resumeChatSession — executor history seeding', () => {
    test('refreshes coordinator policy on resume without discarding the saved conversation', async () => {
      const exMsgs: any[] = [];
      const executor = fakeExecutor();
      executor.getMessages = vi.fn(() => exMsgs);
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai', model: 'm' });
      MockedConn.createExecutor.mockResolvedValue(executor);
      const wm = fakeWorkflowManager();
      wm.hydrateExecutionFromRow = vi.fn().mockResolvedValue(null);
      const saved = [{ role: 'user', content: 'Use Codex with its defaults for this task.' }, { role: 'assistant', content: 'Which directory?' }];
      const store = { ...eventStore(),
        getHistory: vi.fn().mockResolvedValue({
          agentConfig: { connectionId: 'c', coordinator: true, systemPrompt: 'Old launch policy' },
          messages: saved, executorMessages: saved,
        }),
        write: vi.fn().mockResolvedValue(undefined),
      } as any;
      const session = await new SessionManager(wm, store).getOrResumeSession('sess_coordinator');
      expect(session).not.toBeNull();
      expect(executor.setSystemPrompt).toHaveBeenLastCalledWith(COORDINATOR_PROMPT);
      expect(executor.setSystemPrompt).not.toHaveBeenCalledWith('Old launch policy');
      expect(exMsgs).toEqual(saved);
      expect(executor.addTool).toHaveBeenCalledWith(expect.objectContaining({ name: 'workspace_launch' }));
    });

    test('a project chat saved without a shell gets the main chat tools and prompt on resume', async () => {
      const executor = fakeExecutor();
      executor.getMessages = vi.fn(() => []);
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai', model: 'm' });
      MockedConn.createExecutor.mockResolvedValue(executor);
      const wm = fakeWorkflowManager();
      wm.hydrateExecutionFromRow = vi.fn().mockResolvedValue(null);
      const store = { ...eventStore(),
        getHistory: vi.fn().mockResolvedValue({
          agentConfig: { connectionId: 'c', allowAllSubagents: true, nativePlugins: ['knowledge-base', 'file-system'] },
          messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
        }),
        write: vi.fn().mockResolvedValue(undefined),
      } as any;
      const attach = vi.spyOn(SessionManager.prototype as any, 'attachToolSources');
      await new SessionManager(wm, store).getOrResumeSession('sess_scoped');
      expect(attach.mock.calls[0][2]).toEqual(expect.arrayContaining(['shell-exec', 'web-access', 'git-read']));
      attach.mockRestore();
      expect(executor.setSystemPrompt).toHaveBeenCalledWith(MAIN_CHAT_PROMPT);
    });

    test('rebuilds tool calls in the executor wire shape (tool_calls + tool messages)', async () => {
      const exMsgs: any[] = [];
      const executor = fakeExecutor();
      executor.getMessages = vi.fn(() => exMsgs);
      MockedConn.getConnection.mockResolvedValue({
        id: 'c',
        provider: 'openai',
        model: 'm',
        baseUrl: 'http://x',
      });
      MockedConn.createExecutor.mockResolvedValue(executor);
      const wm = fakeWorkflowManager();
      wm.hydrateExecutionFromRow = vi.fn().mockResolvedValue(null);
      const store = { ...eventStore(),
        getHistory: vi.fn().mockResolvedValue({
          agentConfig: { connectionId: 'c' },
          activityStatus: 'completed',
          createdAt: '2026-09-20 10:00:00',
          updatedAt: '2026-09-21 11:00:00',
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'read foo.ts' },
            {
              role: 'assistant',
              content: '',
              thinking: 'let me look',
              // SESSION-message shape: camelCase toolCalls with embedded results
              toolCalls: [
                {
                  id: 'call_1',
                  name: 'fs_read',
                  arguments: { path: 'foo.ts' },
                  result: 'const x = 1;',
                },
                { name: 'fs_glob', arguments: { pattern: '*.ts' }, error: 'denied' },
              ],
            },
            { role: 'assistant', content: 'foo.ts defines x.' },
          ],
        }),
        write: vi.fn().mockResolvedValue(undefined),
      } as any;

      const sm = new SessionManager(wm, store);
      const session = await sm.getOrResumeSession('sess_x');
      expect(session).not.toBeNull();
      expect(session!.getSnapshot()).toMatchObject({
        status: 'completed', createdAt: '2026-09-20T10:00:00.000Z', updatedAt: '2026-09-21T11:00:00.000Z',
      });

      expect(exMsgs).toEqual([
        expect.objectContaining({ role: 'user', content: 'read foo.ts' }),
        expect.objectContaining({
          role: 'assistant',
          content: '',
          thinking: 'let me look',
          tool_calls: [
            expect.objectContaining({
              id: 'call_1',
              name: 'fs_read',
              arguments: { path: 'foo.ts' },
            }),
            // id was missing on the persisted row → synthesised, still pairs up
            expect.objectContaining({ name: 'fs_glob', id: expect.stringMatching(/^restored_/) }),
          ],
        }),
        expect.objectContaining({ role: 'tool', tool_call_id: 'call_1', content: 'const x = 1;' }),
        expect.objectContaining({
          role: 'tool',
          tool_call_id: expect.stringMatching(/^restored_/),
          content: '[ERROR] denied',
        }),
        expect.objectContaining({ role: 'assistant', content: 'foo.ts defines x.' }),
      ]);
      // The synthesised ids on the assistant turn and its tool results must match.
      const assistant = exMsgs[1];
      const orphanTool = exMsgs[3];
      expect(orphanTool.tool_call_id).toBe(assistant.tool_calls[1].id);
      // System message is never replayed into the executor history.
      expect(exMsgs.some((m) => m.role === 'system')).toBe(false);
    });

    test('resumes from the COMPACTED executor history, not the full transcript', async () => {
      // The bug this guards: the display transcript never shrinks, so
      // rebuilding the executor from it discarded every compaction the
      // session had done. A chat compacted several times came back at its
      // full original size and could no longer fit its own context window.
      const exMsgs: any[] = [];
      const executor = fakeExecutor();
      executor.getMessages = vi.fn(() => exMsgs);
      MockedConn.getConnection.mockResolvedValue({
        id: 'c',
        provider: 'openai',
        model: 'm',
        baseUrl: 'http://x',
      });
      MockedConn.createExecutor.mockResolvedValue(executor);
      const wm = fakeWorkflowManager();
      wm.hydrateExecutionFromRow = vi.fn().mockResolvedValue(null);

      const transcript = Array.from({ length: 60 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `turn ${i}`,
      }));
      const compacted = [
        { role: 'user', content: 'THE ORIGINAL TASK' },
        { role: 'user', content: '[Compacted conversation history] …' },
        { role: 'assistant', content: 'turn 59' },
      ];

      const store = { ...eventStore(),
        getHistory: vi.fn().mockResolvedValue({
          agentConfig: { connectionId: 'c' },
          messages: transcript,
          executorMessages: compacted,
        }),
        write: vi.fn().mockResolvedValue(undefined),
      } as any;

      const sm = new SessionManager(wm, store);
      expect(await sm.getOrResumeSession('sess_compacted')).not.toBeNull();

      expect(
        exMsgs.length,
        `resumed with ${exMsgs.length} messages; the compacted history had ` +
          `${compacted.length} and the raw transcript ${transcript.length}`,
      ).toBe(compacted.length);
      expect(exMsgs).toEqual(compacted.map((m) => expect.objectContaining(m)));
    });

    test('answers a tool call the persisted history left hanging, so the next turn is accepted', async () => {
      // A power cut mid-turn: the checkpoint after the first tool result was
      // the last write. Resuming verbatim put the next turn's request at an
      // assistant tool_calls with no tool messages for the rest, and the
      // provider refused it ("must be followed by tool messages responding
      // to each tool_call_id"). Answered calls stay — they already happened.
      const exMsgs: any[] = [];
      const executor = fakeExecutor();
      executor.getMessages = vi.fn(() => exMsgs);
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai', model: 'm', baseUrl: 'http://x' });
      MockedConn.createExecutor.mockResolvedValue(executor);
      const wm = fakeWorkflowManager();
      wm.hydrateExecutionFromRow = vi.fn().mockResolvedValue(null);
      const store = { ...eventStore(),
        getHistory: vi.fn().mockResolvedValue({
          agentConfig: { connectionId: 'c' },
          messages: [{ role: 'user', content: 'fill the knowledge base' }],
          executorMessages: [
            { role: 'user', content: 'fill the knowledge base' },
            {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'call_a', name: 'kb_add', arguments: { title: 'A' } },
                { id: 'call_b', name: 'kb_add', arguments: { title: 'B' } },
              ],
            },
            { role: 'tool', tool_call_id: 'call_a', content: '{"ok":true,"id":"a1"}' },
          ],
        }),
        write: vi.fn().mockResolvedValue(undefined),
      } as any;

      const sm = new SessionManager(wm, store);
      expect(await sm.getOrResumeSession('sess_cut')).not.toBeNull();

      expect(exMsgs.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool']);
      expect(exMsgs[2]).toMatchObject({ tool_call_id: 'call_a', content: '{"ok":true,"id":"a1"}' });
      expect(exMsgs[3]).toMatchObject({ tool_call_id: 'call_b', content: expect.stringMatching(/^\[interrupted\]/) });
    });

    test('closes subagent runs the crash left open, and ends the cut-off turn', async () => {
      // The row was written mid-turn: a child had started and never finished,
      // and no `done` followed. Resumed as-is, the child stayed "running" for
      // ever and its bubble kept streaming.
      const executor = fakeExecutor();
      executor.getMessages = vi.fn(() => []);
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai', model: 'm', baseUrl: 'http://x' });
      MockedConn.createExecutor.mockResolvedValue(executor);
      const wm = fakeWorkflowManager();
      wm.hydrateExecutionFromRow = vi.fn().mockResolvedValue(null);
      const log = [
        { seq: 1, event: { type: 'message_user', data: { content: 'go' } } },
        { seq: 2, event: { type: 'subagent_started', data: { runId: 'r-done', personaId: 'reviewer' } } },
        { seq: 3, event: { type: 'subagent_finished', data: { runId: 'r-done', personaId: 'reviewer', ok: true } } },
        { seq: 4, event: { type: 'subagent_started', data: { runId: 'r-cut', personaId: 'coder-plus-plus' } } },
        { seq: 5, event: { type: 'subagent_tool_call', data: { runId: 'r-cut', personaId: 'coder-plus-plus', name: 'fs_read' } } },
      ];
      const store = { ...eventStore(),
        getHistory: vi.fn().mockResolvedValue({
          agentConfig: { connectionId: 'c' },
          messages: [{ role: 'user', content: 'go' }],
        }),
        write: vi.fn().mockResolvedValue(undefined),
        ...eventStore(log),
      } as any;

      const sm = new SessionManager(wm, store);
      const session = await sm.getOrResumeSession('sess_crashed');
      expect(session).not.toBeNull();

      const events = (session as any).sseInstrumentation.getRecentEvents(20) as Array<{ type: string; data: any }>;
      const tail = events.slice(-3);
      // Closed without a stored failure line (`interrupted`); the restart is
      // reported once, by a notice that is never saved into the transcript.
      expect(tail[0]).toMatchObject({
        type: 'subagent_finished',
        data: { runId: 'r-cut', personaId: 'coder-plus-plus', ok: false, interrupted: true, error: expect.stringMatching(/interrupted/) },
      });
      expect(tail[1]).toMatchObject({
        type: 'notice',
        data: { level: 'error', ephemeral: true, message: expect.stringContaining('1 subagent run(s) were cut off') },
      });
      expect(tail[2]).toMatchObject({ type: 'done', data: { status: 'idle' } });
      // The run that had finished is not finished again.
      expect(events.filter((e) => e.type === 'subagent_finished' && e.data.runId === 'r-done')).toHaveLength(1);
    });

    test('a log that ends at rest is left alone', async () => {
      const executor = fakeExecutor();
      executor.getMessages = vi.fn(() => []);
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai', model: 'm', baseUrl: 'http://x' });
      MockedConn.createExecutor.mockResolvedValue(executor);
      const wm = fakeWorkflowManager();
      wm.hydrateExecutionFromRow = vi.fn().mockResolvedValue(null);
      const log = [
        { seq: 1, event: { type: 'message_user', data: { content: 'go' } } },
        { seq: 2, event: { type: 'message_assistant', data: { content: 'ok' } } },
        { seq: 3, event: { type: 'done', data: { status: 'idle' } } },
        { seq: 4, event: { type: 'title_updated', data: { title: 'T' } } },
      ];
      const store = { ...eventStore(),
        getHistory: vi.fn().mockResolvedValue({
          agentConfig: { connectionId: 'c' },
          messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: 'ok' }],
        }),
        write: vi.fn().mockResolvedValue(undefined),
        ...eventStore(log),
      } as any;

      const sm = new SessionManager(wm, store);
      const session = await sm.getOrResumeSession('sess_rested');
      const events = (session as any).sseInstrumentation.getRecentEvents(20) as Array<{ type: string }>;
      expect(events.map((e) => e.type)).toEqual(['message_user', 'message_assistant', 'done', 'title_updated']);
    });

    test('falls back to the transcript for rows saved before the column existed', async () => {
      const exMsgs: any[] = [];
      const executor = fakeExecutor();
      executor.getMessages = vi.fn(() => exMsgs);
      MockedConn.getConnection.mockResolvedValue({
        id: 'c',
        provider: 'openai',
        model: 'm',
        baseUrl: 'http://x',
      });
      MockedConn.createExecutor.mockResolvedValue(executor);
      const wm = fakeWorkflowManager();
      wm.hydrateExecutionFromRow = vi.fn().mockResolvedValue(null);
      const store = { ...eventStore(),
        getHistory: vi.fn().mockResolvedValue({
          agentConfig: { connectionId: 'c' },
          messages: [
            { role: 'user', content: 'old question' },
            { role: 'assistant', content: 'old answer' },
          ],
          // No executorMessages at all — a legacy row.
        }),
        write: vi.fn().mockResolvedValue(undefined),
      } as any;

      const sm = new SessionManager(wm, store);
      expect(await sm.getOrResumeSession('sess_legacy')).not.toBeNull();
      expect(exMsgs).toEqual([
        expect.objectContaining({ role: 'user', content: 'old question' }),
        expect.objectContaining({ role: 'assistant', content: 'old answer' }),
      ]);
    });

    test('a child chat is still its parent\'s after a resume', async () => {
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai', model: 'm' });
      MockedConn.createExecutor.mockResolvedValue(fakeExecutor());
      const store = { ...eventStore(),
        getHistory: vi.fn().mockResolvedValue({
          agentConfig: { connectionId: 'c', parentSessionId: 'sess_parent' },
          messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }],
        }),
        write: vi.fn().mockResolvedValue(undefined),
      } as any;
      const sm = new SessionManager(fakeWorkflowManager(), store);
      const chat = await sm.getOrResumeSession('sess_child') as ChatSession;
      expect(chat.getHead().metadata).toMatchObject({ parentSessionId: 'sess_parent' });
      await expect(chat.setGoal({ state: 'on', text: 'Ship it' })).rejects.toThrow('Only a top-level chat');
      expect(chat.replayState()).not.toHaveProperty('goal');
    });

    test('caps oversized persisted tool results on resume', async () => {
      const exMsgs: any[] = [];
      const executor = fakeExecutor();
      executor.getMessages = vi.fn(() => exMsgs);
      MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai', model: 'm' });
      MockedConn.createExecutor.mockResolvedValue(executor);
      const wm = fakeWorkflowManager();
      wm.hydrateExecutionFromRow = vi.fn().mockResolvedValue(null);
      const store = { ...eventStore(),
        getHistory: vi.fn().mockResolvedValue({
          agentConfig: { connectionId: 'c' },
          messages: [
            { role: 'user', content: 'q' },
            {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 't1', name: 'big', arguments: {}, result: 'x'.repeat(50_000) }],
            },
          ],
        }),
        write: vi.fn().mockResolvedValue(undefined),
      } as any;

      const sm = new SessionManager(wm, store);
      await sm.getOrResumeSession('sess_big');

      const tool = exMsgs.find((m) => m.role === 'tool');
      expect(tool.content.length).toBeLessThan(9_000);
      expect(tool.content).toContain('[truncated on resume');
    });
  });
});
