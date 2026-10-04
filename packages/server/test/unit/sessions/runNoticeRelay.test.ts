/**
 * Errors and restart notices are live-only; the executor's interventions
 * reach the chat's stream as events the transcript renders.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isEphemeralEvent } from '../../../src/instrumentation/event-log.js';
import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import type { CodingRunner } from '../../../src/services/coding/runner.js';
import { ChatSession } from '../../../src/sessions/ChatSession.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';

test('an ephemeral notice is live-only, like an error; a plain notice is kept', () => {
  expect(isEphemeralEvent({ type: 'error', data: {} } as never)).toBe(true);
  expect(isEphemeralEvent({ type: 'notice', data: { ephemeral: true, message: 'x' } } as never)).toBe(true);
  expect(isEphemeralEvent({ type: 'notice', data: { message: 'x' } } as never)).toBe(false);
});

test('a chat relays a saved tool result and an executor notice', () => {
  let bridge: any;
  const executor = {
    executeStreaming: vi.fn(), setSystemPrompt: vi.fn(), interrupt: vi.fn(), clearInterrupt: vi.fn(),
    setInstrumentation: vi.fn((i: unknown) => { bridge = i; }), getMessages: vi.fn(() => []),
  } as any;
  const sse = new SSEStreamInstrumentation();
  new ChatSession('s1', executor, sse);
  bridge.emit({ type: 'tool_response_truncated', data: { toolName: 'fs_read', originalLength: 90000, truncatedLength: 45000, persistedTo: '/x/a.log', originalEstimatedTokens: 22500 } });
  bridge.emit({ type: 'executor_notice', data: { kind: 'loop_guard', message: 'Refused to run `fs_read` again.' } });
  const events = sse.getRecentEvents(10) as Array<{ type: string; data: any }>;
  expect(events.find((e) => e.type === 'tool_response_truncated')?.data).toEqual({ toolName: 'fs_read', originalLength: 90000, truncatedLength: 45000, persistedTo: '/x/a.log' });
  expect(events.find((e) => e.type === 'executor_notice')?.data).toEqual({ kind: 'loop_guard', message: 'Refused to run `fs_read` again.' });
});

describe('a coding session', () => {
  let dir: string;
  let store: ChatHistoryStore;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'run-notices-'));
    store = new ChatHistoryStore(join(dir, 'chat.db'));
    await store.initialize();
  });
  afterEach(async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); });

  test('reports a restart once, live, and never stores it or a failure', async () => {
    const restarted = new CodingSession('c1', { provider: 'codex', projectDirectory: dir }, store, {
      messages: [], state: { status: 'running', providerSessionId: 'p' },
    }, vi.fn<CodingRunner>());
    const live = restarted.sseInstrumentation.getRecentEvents(10) as Array<{ type: string; data: any }>;
    expect(live.find((e) => e.type === 'notice')?.data).toMatchObject({ level: 'error', ephemeral: true, message: expect.stringContaining('restarted') });

    const failing = new CodingSession('c2', { provider: 'codex', projectDirectory: dir }, store, undefined, async () => { throw new Error('This content was flagged.'); });
    await failing.sendMessage('go');
    await restarted.persist();
    for (const id of ['c1', 'c2']) {
      const stored = (await store.getHistory(id)).eventLog ?? '[]';
      expect(stored).not.toContain('"type":"error"');
      expect(stored).not.toContain('"ephemeral":true');
    }
    await Promise.all([restarted.shutdown(), failing.shutdown()]);
  });
});
