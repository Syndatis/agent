/**
 * What the server keeps in memory per session: a bounded tail of its events,
 * and nothing at all once it has been idle long enough to be unloaded, so a
 * long-running server does not run out of heap.
 */
import { ConnectionService } from '@syndatis-agent/core/services';

import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';

vi.mock('@syndatis-agent/core/services', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    ConnectionService: { getConnection: vi.fn(), createExecutor: vi.fn(), getDefaultConnectionId: vi.fn() },
  };
});
const MockedConn = ConnectionService as unknown as { getConnection: ReturnType<typeof vi.fn>; createExecutor: ReturnType<typeof vi.fn> };

const event = (n: number, size = 10) => ({ type: 'tool_result', data: { n, result: 'x'.repeat(size) } }) as never;

describe('the event buffer', () => {
  it('keeps the newest events under a byte budget as well as a count', () => {
    const sse = new SSEStreamInstrumentation(1_000, 5_000);
    for (let i = 0; i < 100; i++) sse.emitToClient('s', event(i, 400));
    const kept = sse.exportLog();
    expect(sse.bufferStats().bytes).toBeLessThanOrEqual(5_000);
    expect(kept.length).toBeGreaterThan(5);
    expect(kept.at(-1)!.seq).toBe(100);
    expect(kept.map((e) => e.seq)).toEqual(kept.map((_, i) => 100 - kept.length + 1 + i));
  });

  it('keeps exactly the count it was given, and never drops the newest even when it alone is over budget', () => {
    const sse = new SSEStreamInstrumentation(5, 1_000_000);
    for (let i = 0; i < 3_000; i++) sse.emitToClient('s', event(i));
    expect(sse.exportLog().map((e) => e.seq)).toEqual([2996, 2997, 2998, 2999, 3000]);
    expect(sse.getRecentEvents(2)).toHaveLength(2);

    const tiny = new SSEStreamInstrumentation(50, 10);
    tiny.emitToClient('s', event(1, 500));
    expect(tiny.exportLog()).toHaveLength(1);
  });

  it('applies the same limits to a stored log it loads', () => {
    const sse = new SSEStreamInstrumentation(10, 2_000);
    sse.importLog(Array.from({ length: 50 }, (_, i) => ({ seq: i + 1, event: event(i, 300) })));
    expect(sse.bufferStats().bytes).toBeLessThanOrEqual(2_000);
    expect(sse.exportLog().at(-1)!.seq).toBe(50);
  });

  it('counts the clients attached to a session', () => {
    const sse = new SSEStreamInstrumentation();
    const res = { write: vi.fn() };
    sse.registerClient('s', res);
    expect(sse.clientCount('s')).toBe(1);
    expect(sse.clientCount('other')).toBe(0);
    sse.unregisterClient('s', res);
    expect(sse.clientCount('s')).toBe(0);
  });
});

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
    getTool: vi.fn(() => undefined),
    setAutoPerformTool: vi.fn(),
  } as any;
}

describe('idle sessions leave memory', () => {
  const HOUR = 60 * 60_000;
  let manager: SessionManager;
  let store: any;

  beforeEach(() => {
    MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai', model: 'm' });
    MockedConn.createExecutor.mockImplementation(async () => fakeExecutor());
    store = { write: vi.fn().mockResolvedValue(undefined) };
    manager = new SessionManager({ startWorkflow: vi.fn(), getExecutionStatus: vi.fn() } as any, store);
  });

  afterEach(() => manager.shutdown());

  it('after a quiet half hour with nobody watching: saved, then dropped', async () => {
    const id = await manager.createChatSession({ connectionId: 'c' });
    store.write.mockClear();
    expect(await manager.unloadIdleSessions(Date.now() + 10 * 60_000)).toEqual([]);
    expect(await manager.unloadIdleSessions(Date.now() + HOUR)).toEqual([id]);
    expect(store.write).toHaveBeenCalledWith(expect.objectContaining({ sessionId: id }));
    expect(manager.getSession(id)).toBeNull();
  });

  it('not while a client watches it, it is busy, or a child of it runs', async () => {
    const watched = await manager.createChatSession({ connectionId: 'c' });
    manager.getSession(watched)!.sseInstrumentation.registerClient(watched, { write: vi.fn() });

    const busy = await manager.createChatSession({ connectionId: 'c' });
    (manager.getSession(busy) as any).isQuiescent = () => false;

    const parent = await manager.createChatSession({ connectionId: 'c' });
    const child = await manager.createChatSession({ connectionId: 'c' });
    const childSession = manager.getSession(child) as any;
    const snapshot = childSession.getSnapshot.bind(childSession);
    childSession.getSnapshot = () => ({ ...snapshot(), metadata: { ...(snapshot().metadata ?? {}), parentSessionId: parent } });
    childSession.isQuiescent = () => false;

    expect(await manager.unloadIdleSessions(Date.now() + HOUR)).toEqual([]);
    for (const id of [watched, busy, parent, child]) expect(manager.getSession(id)).not.toBeNull();
  });

  it('one that cannot save stays loaded', async () => {
    const id = await manager.createChatSession({ connectionId: 'c' });
    (manager.getSession(id) as any).flush = async () => { throw new Error('disk full'); };
    expect(await manager.unloadIdleSessions(Date.now() + HOUR)).toEqual([]);
    expect(manager.getSession(id)).not.toBeNull();
  });

  it('a chat whose events cannot be stored stays loaded with them, and is unloaded once they are', async () => {
    store.appendEvents = vi.fn().mockRejectedValue(Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }));
    const id = await manager.createChatSession({ connectionId: 'c' });
    const chat = manager.getSession(id) as any;
    chat.pushEvent({ type: 'notice', data: { level: 'info', message: 'not stored yet' } });
    expect(await manager.unloadIdleSessions(Date.now() + HOUR)).toEqual([]);
    expect(manager.getSession(id)).toBe(chat);
    // Still open: it takes events, and nothing it held was closed.
    expect(() => chat.pushEvent({ type: 'notice', data: { level: 'info', message: 'later' } })).not.toThrow();

    store.appendEvents.mockResolvedValue(undefined);
    expect(await manager.unloadIdleSessions(Date.now() + HOUR)).toEqual([id]);
    const stored = store.appendEvents.mock.calls.at(-1)[1].map((e: any) => e.event.data.message);
    expect(stored).toEqual(['not stored yet', 'later']);
  });

  it('a chat whose transcript cannot be written stays loaded', async () => {
    const id = await manager.createChatSession({ connectionId: 'c' });
    store.write.mockRejectedValue(new Error('database is locked'));
    expect(await manager.unloadIdleSessions(Date.now() + HOUR)).toEqual([]);
    expect(manager.getSession(id)).not.toBeNull();
  });

  it('a finished workflow run leaves memory with its execution, and comes back under the id its clients know', async () => {
    const state = { status: 'running' };
    const sse = new SSEStreamInstrumentation();
    const wm = {
      startWorkflow: vi.fn().mockResolvedValue('exec_wf_1'),
      getExecutionStatus: vi.fn(() => ({ status: state.status, sseInstrumentation: sse, workflowConfig: {} })),
      isAwaitingInput: vi.fn(() => false),
      forgetExecution: vi.fn().mockResolvedValue(undefined),
      flushRunEvents: vi.fn().mockResolvedValue(undefined),
      setEventStore: vi.fn(),
      hydrateExecutionFromRow: vi.fn(async (executionId: string) => ({ executionId, workflowPath: 'wf.json', status: 'completed', sseInstrumentation: new SSEStreamInstrumentation(), workflowConfig: {} })),
    };
    const runs = new SessionManager(wm as never, store);
    const id = await runs.createWorkflowSession({ workflowId: 'wf', title: 'Nightly review' });
    expect(await runs.unloadIdleSessions(Date.now() + HOUR)).toEqual([]);
    state.status = 'completed';
    // Idle time counts from when it was found finished, not from its start.
    expect(await runs.unloadIdleSessions(Date.now())).toEqual([]);
    expect(await runs.unloadIdleSessions(Date.now() + HOUR)).toEqual([id]);
    expect(wm.forgetExecution).toHaveBeenCalledWith('exec_wf_1');
    expect(runs.getSession(id)).toBeNull();
    const back = await runs.getOrResumeSession(id) as any;
    expect(wm.hydrateExecutionFromRow).toHaveBeenCalledWith('exec_wf_1');
    expect(back.id).toBe(id);
    expect(back.executionId).toBe('exec_wf_1');
    // Its stored events are read by the execution id they were written under.
    store.readEventsOfTypes = vi.fn().mockResolvedValue([]);
    await runs.replayOutline(id);
    expect(store.readEventsOfTypes).toHaveBeenCalledWith('exec_wf_1', expect.any(Array));
    expect(wm.setEventStore).toHaveBeenCalledWith(store);
    await runs.shutdown();
  });

  it('a session being unloaded is not handed out: a resume waits for it to close, then rebuilds it', async () => {
    const id = await manager.createChatSession({ connectionId: 'c' });
    const chat = manager.getSession(id) as any;
    let release!: () => void;
    const shutdown = chat.shutdown.bind(chat);
    chat.shutdown = (options: unknown) => new Promise<void>((resolve) => { release = () => resolve(shutdown(options)); });
    const restored = { id } as never;
    const restore = vi.spyOn(manager as any, 'restoreSession').mockResolvedValue(restored);
    const unloading = manager.unloadIdleSessions(Date.now() + HOUR);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(manager.getSession(id)).toBeNull();
    const resumed = manager.getOrResumeSession(id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(restore).not.toHaveBeenCalled();
    release();
    expect(await unloading).toEqual([id]);
    expect(await resumed).toBe(restored);
    // The closed chat refuses a message handed to it by someone who still held it.
    await expect(chat.sendMessage('hello')).rejects.toThrow('closed');
  });
});
