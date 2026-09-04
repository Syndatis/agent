import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { decodeEventLog, encodeEventLog, type BufferedEvent } from '../../../src/instrumentation/event-log.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';

function tmpDbPath(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `syndatis-chat-${label}-`));
  return path.join(dir, 'chat.db');
}

function sampleLog(): BufferedEvent[] {
  return [
    { seq: 1, event: { type: 'message_user', data: { content: 'hi' } } },
    { seq: 2, event: { type: 'tool_call', data: { id: 't1', name: 'run_subagent' } } },
    { seq: 3, event: { type: 'subagent_started', data: { personaId: 'p' } } },
    { seq: 4, event: { type: 'subagent_finished', data: { personaId: 'p', ok: true, report: 'done' } } },
    { seq: 9, event: { type: 'message_assistant', data: { content: 'hello' } } },
  ];
}

describe('ChatHistoryStore', () => {
  test('initialize creates schema and is idempotent', async () => {
    const store = new ChatHistoryStore(tmpDbPath('init'));
    await store.initialize();
    await store.initialize();
    await store.close();
  });

  test('write with agentConfig inserts a new row; write without updates latest', async () => {
    const store = new ChatHistoryStore(tmpDbPath('write'));
    await store.initialize();

    await store.write({
      sessionId: 'abc',
      modelName: 'gpt-4',
      systemPrompt: 'prompt',
      agentConfig: { provider: 'openai' },
      messages: [{ role: 'user', content: 'hi' }],
    });

    let history = await store.getHistory('abc');
    expect(history.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(history.agentConfig).toEqual({ provider: 'openai' });

    await store.write({
      sessionId: 'abc',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ],
    });

    history = await store.getHistory('abc');
    expect(history.messages).toHaveLength(2);
    expect(history.agentConfig).toEqual({ provider: 'openai' });

    await store.close();
  });

  test('filters out step-role messages before persisting', async () => {
    const store = new ChatHistoryStore(tmpDbPath('steps'));
    await store.initialize();

    await store.write({
      sessionId: 's',
      agentConfig: {},
      messages: [
        { role: 'user', content: 'x' },
        { role: 'step', content: 'internal' },
        { role: 'assistant', content: 'y' },
      ],
    });

    const history = await store.getHistory('s');
    expect(history.messages).toEqual([
      { role: 'user', content: 'x' },
      { role: 'assistant', content: 'y' },
    ]);

    await store.close();
  });

  test('listRecent orders by latest activity and returns one coherent row per session', async () => {
    const store = new ChatHistoryStore(tmpDbPath('recent'));
    await store.initialize();

    await store.write({ sessionId: 'a', agentConfig: {}, messages: [{ role: 'user', content: '1' }] });
    await new Promise((r) => setTimeout(r, 10));
    await store.write({ sessionId: 'b', agentConfig: {}, messages: [{ role: 'user', content: '2' }] });
    await new Promise((r) => setTimeout(r, 10));
    await store.write({ sessionId: 'a', messages: [{ role: 'user', content: '1' }, { role: 'user', content: '3' }] });

    const recent = await store.listRecent(10);
    expect(recent.map((r) => r.sessionId)).toEqual(['a', 'b']);

    await store.close();
  });

  test('getHistory returns empty shape for unknown session', async () => {
    const store = new ChatHistoryStore(tmpDbPath('unknown'));
    await store.initialize();
    const history = await store.getHistory('nope');
    expect(history).toEqual({ messages: [], agentConfig: null });
    await store.close();
  });

  test('write on uninitialized store throws', async () => {
    const store = new ChatHistoryStore(tmpDbPath('uninit'));
    await expect(store.write({ sessionId: 'x', messages: [] })).rejects.toThrow(/not initialized/);
  });

  test('persists and round-trips the event log across insert + follow-up updates', async () => {
    const store = new ChatHistoryStore(tmpDbPath('eventlog'));
    await store.initialize();

    // Insert carries the first turn's log.
    const log1 = sampleLog();
    await store.write({
      sessionId: 'e',
      agentConfig: { connectionId: 'c1' },
      messages: [{ role: 'user', content: 'hi' }],
      eventLog: encodeEventLog(log1),
    });

    let history = await store.getHistory('e');
    expect(decodeEventLog(history.eventLog)).toEqual(log1);

    // Follow-up turn appends to the log; the UPDATE path must refresh it.
    const log2 = [
      ...log1,
      { seq: 10, event: { type: 'message_user', data: { content: 'more' } } },
      { seq: 18, event: { type: 'message_assistant', data: { content: 'ok' } } },
    ];
    await store.write({
      sessionId: 'e',
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
      eventLog: encodeEventLog(log2),
    });

    history = await store.getHistory('e');
    expect(decodeEventLog(history.eventLog)).toEqual(log2);

    // store(restore(store(X))) through the DB is a fixed point.
    const restored = decodeEventLog(history.eventLog);
    await store.write({
      sessionId: 'e',
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
      eventLog: encodeEventLog(restored),
    });
    const again = await store.getHistory('e');
    expect(decodeEventLog(again.eventLog)).toEqual(log2);

    await store.close();
  });

  test('legacy write without an event log leaves it null and does not clobber on later updates', async () => {
    const store = new ChatHistoryStore(tmpDbPath('legacy'));
    await store.initialize();

    await store.write({
      sessionId: 'g',
      agentConfig: { connectionId: 'c1' },
      messages: [{ role: 'user', content: 'hi' }],
    });
    let history = await store.getHistory('g');
    expect(history.eventLog).toBeUndefined();

    // A follow-up that also omits eventLog must not touch the (null) column.
    await store.write({
      sessionId: 'g',
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }],
    });
    history = await store.getHistory('g');
    expect(history.messages).toHaveLength(2);
    expect(history.eventLog).toBeUndefined();

    await store.close();
  });
});
