import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConnectionService } from '@syndatis-agent/core/services';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { ChatSession } from '../../../src/sessions/ChatSession.js';
import { SelfImprovementSession } from '../../../src/sessions/SelfImprovementSession.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';

vi.mock('@syndatis-agent/core/services', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@syndatis-agent/core/services')>()),
  ConnectionService: { getConnection: vi.fn(), createExecutor: vi.fn(), getDefaultConnectionId: vi.fn() },
}));

const MockedConn = ConnectionService as unknown as Record<string, ReturnType<typeof vi.fn>>;

/**
 * The whole way, on a real store: a finished run is stored, reopened as a run,
 * spoken to, and comes back as a chat whose model sees the run's reports.
 */
test('a stored finished run reopens, and the first message turns it into a chat that knows its reports', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'si-continue-'));
  const store = new ChatHistoryStore(join(dir, 'history.db'));
  await store.initialize();
  try {
    const sent: unknown[][] = [];
    const messages: unknown[] = [];
    const executor = {
      execute: vi.fn(), setSystemPrompt: vi.fn(), setModel: vi.fn(), setParams: vi.fn(), interrupt: vi.fn(),
      setInstrumentation: vi.fn(), addTool: vi.fn(), getTool: vi.fn(() => undefined), setAutoPerformTool: vi.fn(),
      listTools: vi.fn(() => []), removeTool: vi.fn(), getSystemPrompt: vi.fn(() => ''), getName: vi.fn(() => 'x'), setName: vi.fn(),
      getMessages: vi.fn(() => messages),
      executeStreaming: vi.fn(async (prompt: string) => {
        sent.push([...messages, prompt]);
        return { content: 'Here is what changed.' };
      }),
    };
    MockedConn.getConnection.mockResolvedValue({ id: 'native', provider: 'openai', model: 'm' });
    MockedConn.createExecutor.mockResolvedValue(executor);

    const request = { mode: 'general' as const, connectionId: 'native', projectId: 'general', taskId: 'general:default' };
    const first = new SessionManager({} as never, store);
    const run = new SelfImprovementSession('sess_run', request, dir, first, store);
    await run.flush();
    await run.shutdown();
    await store.write({
      sessionId: 'sess_run', messages: [], activityStatus: 'completed',
      externalState: { progress: { next: 3, reports: [{ stage: 'plan', sessionId: 's1', report: 'Plan: speed up startup' }] } },
    });

    const manager = new SessionManager({ hydrateExecutionFromRow: vi.fn().mockResolvedValue(null) } as never, store);
    const reopened = await manager.getOrResumeSession('sess_run');
    expect(reopened).toBeInstanceOf(SelfImprovementSession);
    await reopened!.sendMessage('What changed?');

    const chat = manager.getSession('sess_run');
    expect(chat).toBeInstanceOf(ChatSession);
    expect(JSON.stringify(sent[0])).toContain('Plan: speed up startup');
    expect(sent[0].at(-1)).toContain('What changed?');
    expect(await store.isSelfImprovement('sess_run')).toBe(false);
    await chat!.shutdown();
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
