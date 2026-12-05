/**
 * Every chat can write to another session, whatever native plugins it names:
 * the tool belongs to the session, not to a checkout, so a plain chat has it
 * without anyone ticking a box. The permission packs still govern the call.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConnectionService } from '@syndatis-agent/core/services';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';

vi.mock('@syndatis-agent/core/services', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    ConnectionService: { getConnection: vi.fn(), createExecutor: vi.fn(), getDefaultConnectionId: vi.fn() },
  };
});
const MockedConn = ConnectionService as unknown as { getConnection: ReturnType<typeof vi.fn>; createExecutor: ReturnType<typeof vi.fn> };

function fakeExecutor() {
  const tools = new Map<string, { name: string }>();
  return {
    execute: vi.fn().mockResolvedValue({ content: '' }),
    executeStreaming: vi.fn().mockResolvedValue({ content: '' }),
    setSystemPrompt: vi.fn(), setModel: vi.fn(), setParams: vi.fn(), getMessages: vi.fn(() => []),
    interrupt: vi.fn(), setInstrumentation: vi.fn(), setAutoPerformTool: vi.fn(),
    addTool: vi.fn((tool: { name: string }) => { tools.set(tool.name, tool); }),
    getTool: (name: string) => tools.get(name),
    removeTool: (name: string) => tools.delete(name),
    listTools: () => [...tools.values()],
  } as any;
}

describe('every chat can message another session', () => {
  let manager: SessionManager;

  beforeEach(() => {
    MockedConn.getConnection.mockResolvedValue({ id: 'c', provider: 'openai', model: 'm' });
    MockedConn.createExecutor.mockImplementation(async () => fakeExecutor());
    manager = new SessionManager({ startWorkflow: vi.fn(), getExecutionStatus: vi.fn() } as any, { write: vi.fn() } as any);
  });

  afterEach(() => manager.shutdown());

  it('gives a chat that names no plugins the session_send_message tool', async () => {
    const id = await manager.createChatSession({ connectionId: 'c' });
    const executor = (manager.getSession(id) as any).executor;
    expect(executor.getTool('session_send_message')).toBeTruthy();
  });

  it('keeps it alongside the plugins a chat does name, without duplicating it', async () => {
    const id = await manager.createChatSession({ connectionId: 'c', nativePlugins: ['session-messaging', 'knowledge-base'] });
    const executor = (manager.getSession(id) as any).executor;
    expect(executor.listTools().filter((tool: { name: string }) => tool.name === 'session_send_message')).toHaveLength(1);
  });

  it('gives a chat saved before the feature existed the tool when it is resumed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-messaging-'));
    const store = new ChatHistoryStore(join(dir, 'chat.db'));
    await store.initialize();
    await store.write({
      sessionId: 'sess-old',
      agentConfig: { connectionId: 'c', provider: 'openai', nativePlugins: ['knowledge-base'], mcpServers: [], workflows: [] },
      modelName: 'm', systemPrompt: '', messageHistory: [], createdAt: new Date().toISOString(),
    } as never);
    const resuming = new SessionManager({
      startWorkflow: vi.fn(), getExecutionStatus: vi.fn(), getExecution: vi.fn(),
      hydrateExecutionFromRow: vi.fn(async () => null),
    } as any, store);
    try {
      const session = await resuming.getOrResumeSession('sess-old');
      expect((session as any)?.executor.getTool('session_send_message')).toBeTruthy();
    } finally {
      await resuming.shutdown();
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records the plugin in the chat\'s own configuration, so a resumed chat keeps it', async () => {
    const id = await manager.createChatSession({ connectionId: 'c' });
    const session = manager.getSession(id) as any;
    expect(session.getHead().metadata).toBeDefined();
    // agentConfig is what a resume reads back.
    const config = session.historyMeta?.agentConfig ?? session.agentConfig;
    expect(JSON.stringify(config ?? {})).toContain('session-messaging');
  });
});
