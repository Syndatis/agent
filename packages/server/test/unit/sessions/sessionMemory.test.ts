/**
 * What the server keeps in memory per session. A loaded session held its whole
 * event buffer, parents held full copies of their coding delegates' command
 * output, a delegate announced "running" after every event, and no session
 * ever left memory: after 20 hours the API server ran out of heap.
 */
import { ConnectionService } from '@syndatis-agent/core/services';

import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { mirrorPreview, MIRROR_PREVIEW_CHARS } from '../../../src/sessions/mirror-preview.js';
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

describe('a delegate in its parent', () => {
  it('is a preview: a long string is cut with a marker naming where the full value is', () => {
    const long = 'line\n'.repeat(5_000);
    const preview = mirrorPreview(long, 'sess_d') as string;
    expect(preview.length).toBeLessThan(MIRROR_PREVIEW_CHARS + 200);
    expect(preview.startsWith(long.slice(0, MIRROR_PREVIEW_CHARS))).toBe(true);
    expect(preview).toMatch(/\[… 21,000 more characters; the full value is in the delegate's own session, sess_d\]$/);
  });

  it('keeps an object\'s shape, so a call stays readable, and leaves small values alone', () => {
    const args = { command: `bash -lc 'cat <<EOF\n${'y'.repeat(20_000)}\nEOF'`, cwd: '/devel/x' };
    const preview = mirrorPreview(args, 'sess_d') as { command: string; cwd: string };
    expect(preview.cwd).toBe('/devel/x');
    expect(preview.command.startsWith("bash -lc 'cat <<EOF")).toBe(true);
    expect(preview.command).toContain('sess_d');
    expect(mirrorPreview({ command: 'ls' }, 'sess_d')).toEqual({ command: 'ls' });
    expect(mirrorPreview(undefined, 'sess_d')).toBeUndefined();
  });

  it('falls back to the start of the JSON when many small fields add up', () => {
    const many = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`k${i}`, 'v'.repeat(20)]));
    const preview = mirrorPreview(many, 'sess_d') as { _preview: string };
    expect(preview._preview.length).toBeLessThan(MIRROR_PREVIEW_CHARS + 200);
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
});
