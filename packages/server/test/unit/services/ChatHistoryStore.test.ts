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

  test('a coding session written with a parentSessionId exposes it in listRecent and listActivity', async () => {
    const store = new ChatHistoryStore(tmpDbPath('parent-coding'));
    await store.initialize();

    // Mirrors CodingSession.persist(): run_coding_agent / workspace_launch
    // record the spawning session, and the params (incl. parentSessionId) are
    // spread into agent_config on the first write.
    await store.write({
      sessionId: 'coder',
      agentConfig: { externalProvider: 'codex', parentSessionId: 'host', projectDirectory: '/repo' },
      messages: [{ role: 'assistant', content: 'done' }],
    });

    const recent = await store.listRecent(10);
    expect(recent.find((r) => r.sessionId === 'coder')?.parentSessionId).toBe('host');

    const activity = await store.listActivity();
    expect(activity.find((a) => a.id === 'coder')?.parentSessionId).toBe('host');

    await store.close();
  });

  test('a top-level parentSessionId is folded into agent_config on INSERT and survives a follow-up', async () => {
    const store = new ChatHistoryStore(tmpDbPath('parent-chat'));
    await store.initialize();

    // ChatSession.persist() sets parentSessionId at the record level; the store
    // folds it into agent_config on the INSERT.
    await store.write({
      sessionId: 'child',
      agentConfig: { connectionId: 'c1' },
      parentSessionId: 'parent',
      messages: [{ role: 'user', content: 'hi' }],
    });
    // A follow-up turn carries no agentConfig and no parent — it must not erase it.
    await store.write({
      sessionId: 'child',
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }],
    });

    const recent = await store.listRecent(10);
    expect(recent.find((r) => r.sessionId === 'child')?.parentSessionId).toBe('parent');

    await store.close();
  });

  test('a reflection chat names the session it reflects on in listRecent and listSessionHeads', async () => {
    const store = new ChatHistoryStore(tmpDbPath('reflection'));
    await store.initialize();
    await store.write({
      sessionId: 'mirror',
      agentConfig: { connectionId: 'c1', reflectionOf: { id: 'target', title: 'Parser refactor' } },
      messages: [{ role: 'user', content: 'how is it going?' }],
    });
    await store.write({ sessionId: 'plain', agentConfig: { connectionId: 'c1' }, messages: [{ role: 'user', content: 'hi' }] });

    const recent = await store.listRecent(10);
    expect(recent.find((r) => r.sessionId === 'mirror')?.reflectionOf).toEqual({ id: 'target', title: 'Parser refactor' });
    expect(recent.find((r) => r.sessionId === 'plain')).not.toHaveProperty('reflectionOf');
    const heads = await store.listSessionHeads(['mirror', 'plain']);
    expect(heads.find((h) => h.id === 'mirror')?.reflectionOf).toEqual({ id: 'target', title: 'Parser refactor' });
    expect(heads.find((h) => h.id === 'plain')).not.toHaveProperty('reflectionOf');

    await store.close();
  });

  test('working directories: one per project and directory, signed by the session that used it last', async () => {
    const store = new ChatHistoryStore(tmpDbPath('directories'));
    await store.initialize();
    const write = async (sessionId: string, projectDirectory: string | undefined, projectId?: string) => {
      await store.write({ sessionId, agentConfig: projectDirectory ? { projectDirectory } : {}, projectId, messages: [] });
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    await write('a1', '/repo', 'p1');
    await write('a2', '/repo', 'p1');
    await write('b1', '/other', 'p2');
    await write('g1', '/repo');
    await write('none', undefined, 'p1');

    expect((await store.listWorkingDirectories()).map((d) => [d.directory, d.projectId, d.sessionId])).toEqual([
      ['/repo', 'general', 'g1'], ['/other', 'p2', 'b1'], ['/repo', 'p1', 'a2'],
    ]);
    await store.close();
  });

  test('a chat with no parent reads as a root (undefined)', async () => {
    const store = new ChatHistoryStore(tmpDbPath('parent-root'));
    await store.initialize();
    await store.write({ sessionId: 'solo', agentConfig: { connectionId: 'c1' }, messages: [] });
    const recent = await store.listRecent(10);
    expect(recent.find((r) => r.sessionId === 'solo')?.parentSessionId).toBeUndefined();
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

/**
 * The executor's history is stored separately from the display transcript.
 *
 * The transcript is append-only by design — the user scrolls their whole
 * conversation — so it is NOT a valid thing to rebuild the executor from:
 * doing that discards every compaction the session performed, and a chat that
 * had compacted several times comes back at its full uncompacted size.
 */
describe('ChatHistoryStore — compacted executor history survives a restart', () => {
  const transcript = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `turn ${i}`,
  }));
  /** What the executor actually holds after compaction: anchor, summary, tail. */
  const compacted = [
    { role: 'user', content: 'turn 0' },
    { role: 'user', content: '[Compacted conversation history] …' },
    { role: 'assistant', content: 'turn 39' },
  ];

  test('the executor history round-trips independently of the transcript', async () => {
    const store = new ChatHistoryStore(tmpDbPath('exec-history'));
    await store.initialize();
    await store.write({
      sessionId: 's1',
      agentConfig: { provider: 'openai' },
      messages: transcript,
      executorMessages: compacted,
    });

    const history = await store.getHistory('s1');
    expect(history.messages).toHaveLength(40);
    expect(
      history.executorMessages,
      'the compacted executor history was not persisted, so a resume would rebuild ' +
        'the full transcript and blow the context window',
    ).toEqual(compacted);
    await store.close();
  });

  test('a follow-up write replaces it rather than growing it', async () => {
    const store = new ChatHistoryStore(tmpDbPath('exec-update'));
    await store.initialize();
    await store.write({
      sessionId: 's1',
      agentConfig: {},
      messages: transcript,
      executorMessages: transcript,
    });
    // A later turn compacts; the stored copy must shrink with it.
    await store.write({ sessionId: 's1', messages: transcript, executorMessages: compacted });

    const history = await store.getHistory('s1');
    expect(history.executorMessages).toHaveLength(compacted.length);
    await store.close();
  });

  test('a writer with no opinion leaves the stored copy alone', async () => {
    const store = new ChatHistoryStore(tmpDbPath('exec-keep'));
    await store.initialize();
    await store.write({
      sessionId: 's1',
      agentConfig: {},
      messages: transcript,
      executorMessages: compacted,
    });
    // Title generation and similar writers pass no executorMessages at all;
    // that must not silently wipe the compacted history.
    await store.write({ sessionId: 's1', messages: transcript });

    expect((await store.getHistory('s1')).executorMessages).toEqual(compacted);
    await store.close();
  });

  test('rows written before the column existed still load', async () => {
    const store = new ChatHistoryStore(tmpDbPath('exec-legacy'));
    await store.initialize();
    await store.write({ sessionId: 's1', agentConfig: {}, messages: transcript });

    const history = await store.getHistory('s1');
    expect(history.messages).toHaveLength(40);
    // undefined, not [] — the caller uses that to choose the rebuild fallback.
    expect(history.executorMessages).toBeUndefined();
    await store.close();
  });

  test('setConnection moves a chat to another connection and model, keeping the rest of its config', async () => {
    const store = new ChatHistoryStore(tmpDbPath('connection'));
    await store.initialize();
    await store.write({
      sessionId: 'moving',
      modelName: 'step-5-preview',
      agentConfig: { provider: 'openai-compatible', connectionId: 'stepfun', projectDirectory: '/devel/x', descriptiveMode: true },
      messages: [{ role: 'user', content: 'hi' }],
    });
    const changed = await store.setConnection('moving', {
      connectionId: 'ds4flash', provider: 'openai-compatible', model: 'deepseek-v4.1-flash',
      modelName: 'deepseek-v4.1-flash', endpoint: 'https://gateway/v1',
    });
    expect(changed).toBe(1);
    const history = await store.getHistory('moving');
    expect(history.agentConfig).toEqual({
      provider: 'openai-compatible', connectionId: 'ds4flash', model: 'deepseek-v4.1-flash',
      projectDirectory: '/devel/x', descriptiveMode: true,
    });
    expect(await store.setConnection('nobody', { connectionId: 'x', provider: 'p', model: null, modelName: null, endpoint: null })).toBe(0);
    await store.close();
  });

  // A null model was read on resume as a model named, and refused: the chat
  // could no longer be opened ("Session not found", 2026-10-25).
  test('setConnection without a model drops the one the chat had, rather than saving null', async () => {
    const store = new ChatHistoryStore(tmpDbPath('connection-default-model'));
    await store.initialize();
    await store.write({ sessionId: 'moving', agentConfig: { connectionId: 'go', provider: 'openai-compatible', model: 'deepseek-v4.1-flash' }, messages: [] });
    await store.setConnection('moving', { connectionId: 'free', provider: 'openai-compatible', model: null, modelName: 'beam-free', endpoint: null });
    expect((await store.getHistory('moving')).agentConfig).toEqual({ connectionId: 'free', provider: 'openai-compatible' });
    await store.close();
  });

  test('setMcpServers records the servers a chat attached, keeping the rest of its config', async () => {
    const store = new ChatHistoryStore(tmpDbPath('mcp-servers'));
    await store.initialize();
    await store.write({
      sessionId: 'profiling',
      agentConfig: { connectionId: 'c', mcpServers: [], nativePlugins: ['knowledge-base'] },
      messages: [{ role: 'user', content: 'profile it' }],
    });
    await store.setMcpServers('profiling', ['rocprof-studio']);
    expect((await store.getHistory('profiling')).agentConfig).toEqual({ connectionId: 'c', mcpServers: ['rocprof-studio'], nativePlugins: ['knowledge-base'] });
    await store.close();
  });
});
