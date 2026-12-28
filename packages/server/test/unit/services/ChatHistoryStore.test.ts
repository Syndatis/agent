import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { open } from 'sqlite';
import sqlite3 from 'sqlite3';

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

  test('an INSERT carrying a legacy event log seeds the column; follow-up writes leave it alone', async () => {
    const store = new ChatHistoryStore(tmpDbPath('eventlog'));
    await store.initialize();
    const log1 = sampleLog();
    await store.write({
      sessionId: 'e',
      agentConfig: { connectionId: 'c1' },
      messages: [{ role: 'user', content: 'hi' }],
      eventLog: encodeEventLog(log1),
    });
    expect(decodeEventLog((await store.getHistory('e')).eventLog)).toEqual(log1);
    await store.write({ sessionId: 'e', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }], eventLog: encodeEventLog([]) });
    const history = await store.getHistory('e');
    expect(history.messages).toHaveLength(2);
    expect(decodeEventLog(history.eventLog)).toEqual(log1);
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
      agentConfig: { provider: 'openai-compatible', connectionId: 'conn-a', projectDirectory: '/work/project', descriptiveMode: true },
      messages: [{ role: 'user', content: 'hi' }],
    });
    const changed = await store.setConnection('moving', {
      connectionId: 'conn-b', provider: 'openai-compatible', model: 'model-b',
      modelName: 'model-b', endpoint: 'https://gateway.example.com/v1',
    });
    expect(changed).toBe(1);
    const history = await store.getHistory('moving');
    expect(history.agentConfig).toEqual({
      provider: 'openai-compatible', connectionId: 'conn-b', model: 'model-b',
      projectDirectory: '/work/project', descriptiveMode: true,
    });
    expect(await store.setConnection('nobody', { connectionId: 'x', provider: 'p', model: null, modelName: null, endpoint: null })).toBe(0);
    await store.close();
  });

  // A null model reads on resume as a model named, which is refused: the chat could not be opened.
  test('setConnection without a model drops the one the chat had, rather than saving null', async () => {
    const store = new ChatHistoryStore(tmpDbPath('connection-default-model'));
    await store.initialize();
    await store.write({ sessionId: 'moving', agentConfig: { connectionId: 'conn-a', provider: 'openai-compatible', model: 'model-a' }, messages: [] });
    await store.setConnection('moving', { connectionId: 'conn-b', provider: 'openai-compatible', model: null, modelName: 'model-b', endpoint: null });
    expect((await store.getHistory('moving')).agentConfig).toEqual({ connectionId: 'conn-b', provider: 'openai-compatible' });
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

  test('a new working directory is added to the folders the chat may return to, with the one it replaces', async () => {
    const store = new ChatHistoryStore(tmpDbPath('cwd-grants'));
    await store.initialize();
    await store.write({ sessionId: 'old-row', agentConfig: { connectionId: 'c', projectDirectory: '/work/a' }, messages: [] });
    await store.setWorkingDirectory('old-row', '/work/b');
    expect((await store.getHistory('old-row')).agentConfig).toEqual({ connectionId: 'c', projectDirectory: '/work/b', grantedDirectories: ['/work/a', '/work/b'] });
    await store.setGrantedDirectories('old-row', ['/work/a', '/work/b', '/work/c']);
    await store.setWorkingDirectory('old-row', '/work/d');
    await store.setWorkingDirectory('old-row', '/work/c');
    expect((await store.getHistory('old-row')).agentConfig).toMatchObject({ projectDirectory: '/work/c', grantedDirectories: ['/work/a', '/work/b', '/work/c', '/work/d'] });
    await store.close();
  });
});

describe('ChatHistoryStore — what it hands back', () => {
  const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

  test('timestamps go out as ISO (UTC), not SQLite\'s zone-less form', async () => {
    const store = new ChatHistoryStore(tmpDbPath('iso'));
    await store.initialize();
    const before = Date.now() - 1000;
    await store.write({ sessionId: 't', agentConfig: { connectionId: 'c', projectDirectory: '/work/project', reflectionOf: { id: 'x', title: 'X' } }, messages: [] });
    const [recent] = await store.listRecent(5);
    const [activity] = await store.listActivity(5);
    const [head] = await store.listSessionHeads(['t']);
    const history = await store.getHistory('t');
    const [reflection] = await store.listReflections('x');
    const [directory] = await store.listWorkingDirectories();
    for (const value of [recent.createdAt, recent.updatedAt, activity.createdAt, activity.updatedAt, head.createdAt, head.updatedAt,
      history.createdAt, history.updatedAt, reflection.createdAt, reflection.updatedAt, directory.updatedAt]) {
      expect(value).toMatch(ISO);
      expect(Date.parse(value!)).toBeGreaterThan(before);
      expect(Date.parse(value!)).toBeLessThan(Date.now() + 1000);
    }
    await store.close();
  });

  test('a corrupt external_state does not stop the session from loading', async () => {
    const dbPath = tmpDbPath('corrupt-external');
    const store = new ChatHistoryStore(dbPath);
    await store.initialize();
    await store.write({ sessionId: 'c', agentConfig: { externalProvider: 'codex' }, messages: [{ role: 'user', content: 'hi' }], externalState: { thread: 'a' } });
    await store.close();
    const raw = await open({ filename: dbPath, driver: sqlite3.Database });
    await raw.run(`UPDATE chat_history SET external_state = '{not json' WHERE session_id = 'c'`);
    await raw.close();
    const reopened = new ChatHistoryStore(dbPath);
    await reopened.initialize();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const history = await reopened.getHistory('c');
    expect(history.messages).toHaveLength(1);
    expect(history.externalState).toBeUndefined();
    await reopened.close();
  });

  test('a follow-up write stores the activity status and external state with the transcript', async () => {
    const store = new ChatHistoryStore(tmpDbPath('activity'));
    await store.initialize();
    await store.write({ sessionId: 'a', agentConfig: { externalProvider: 'codex' }, messages: [], activityStatus: 'running' });
    expect((await store.getHistory('a')).activityStatus).toBe('running');
    await store.write({ sessionId: 'a', messages: [{ role: 'user', content: 'hi' }], activityStatus: 'completed', externalState: { thread: 't1' } });
    const history = await store.getHistory('a');
    expect(history).toMatchObject({ activityStatus: 'completed', externalState: { thread: 't1' } });
    // No opinion leaves both as they were.
    await store.write({ sessionId: 'a', messages: [{ role: 'user', content: 'hi' }] });
    expect(await store.getHistory('a')).toMatchObject({ activityStatus: 'completed', externalState: { thread: 't1' } });
    await store.close();
  });

  test('a write the database refuses fails with its own error, not with a failed rollback', async () => {
    const store = new ChatHistoryStore(tmpDbPath('refused'));
    await store.initialize();
    await store.write({ sessionId: 'full', agentConfig: { connectionId: 'c' }, messages: [] });
    // RAISE(ROLLBACK) ends any open transaction, as SQLITE_FULL does.
    await (store as unknown as { db: { exec(sql: string): Promise<void> } }).db.exec(
      `CREATE TRIGGER refuse BEFORE UPDATE ON chat_history WHEN NEW.session_id = 'full'
       BEGIN SELECT RAISE(ROLLBACK, 'database or disk is full'); END`,
    );
    await expect(store.write({ sessionId: 'full', messages: [{ role: 'user', content: 'x' }] })).rejects.toThrow(/disk is full/);
    // The queue goes on.
    await store.write({ sessionId: 'other', agentConfig: { connectionId: 'c' }, messages: [] });
    expect((await store.getHistory('other')).agentConfig).toEqual({ connectionId: 'c' });
    await store.close();
  });

  test('deleting a chat removes its completion record too', async () => {
    const store = new ChatHistoryStore(tmpDbPath('delete-completions'));
    await store.initialize();
    await store.write({ sessionId: 'gone', agentConfig: { connectionId: 'c' }, messages: [] });
    await store.appendEvents('gone', [
      { seq: 1, event: { type: 'message_user', data: { content: 'hi' }, timestamp: new Date().toISOString() } as never },
      { seq: 2, event: { type: 'done', data: { status: 'completed' }, timestamp: new Date().toISOString() } as never },
    ]);
    expect((await store.listCompletions('1970-01-01')).map((c) => c.id)).toEqual(['gone']);
    await store.deleteChat('gone');
    await store.write({ sessionId: 'gone', agentConfig: { connectionId: 'c' }, messages: [] });
    expect(await store.listCompletions('1970-01-01')).toEqual([]);
    await store.close();
  });
});


describe('ChatHistoryStore — the workspace overview\'s summaries', () => {
  test('a chat\'s summary is its last non-empty assistant message, kept current by each write', async () => {
    const store = new ChatHistoryStore(tmpDbPath('summary-write'));
    await store.initialize();
    await store.write({ sessionId: 's', agentConfig: {}, messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: 'First.' }] });
    expect((await store.listActivity()).find((a) => a.id === 's')?.summary).toBe('First.');
    await store.write({ sessionId: 's', messages: [
      { role: 'assistant', content: 'First.' }, { role: 'assistant', content: 'x'.repeat(1500) }, { role: 'assistant', content: '' }, { role: 'user', content: 'and?' },
    ] });
    expect((await store.listActivity()).find((a) => a.id === 's')?.summary).toBe('x'.repeat(1200));
    await store.deleteChat('s');
    const db = await open({ filename: (store as unknown as { dbPath: string }).dbPath, driver: sqlite3.Database });
    expect(await db.get(`SELECT * FROM chat_summaries WHERE session_id = 's'`)).toBeUndefined();
    await db.close();
    await store.close();
  });

  test('listActivity can take one project\'s chats only, unfiled chats counting as General', async () => {
    const store = new ChatHistoryStore(tmpDbPath('summary-scope'));
    await store.initialize();
    await store.write({ sessionId: 'a', agentConfig: {}, projectId: 'alpha', messages: [] });
    await store.write({ sessionId: 'b', agentConfig: {}, projectId: 'beta', messages: [] });
    await store.write({ sessionId: 'c', agentConfig: {}, messages: [] });
    expect((await store.listActivity(2000, 'alpha')).map((a) => a.id)).toEqual(['a']);
    expect((await store.listActivity(2000, 'general')).map((a) => a.id)).toEqual(['c']);
    expect((await store.listActivity()).map((a) => a.id).sort()).toEqual(['a', 'b', 'c']);
    // The research map reads titles as subjects: a model's name is none.
    await store.write({ sessionId: 'd', agentConfig: {}, modelName: 'some-model', messages: [] });
    expect((await store.listActivity(2000, undefined, true)).find((a) => a.id === 'd')?.title).toBe('Untitled chat');
    expect((await store.listActivity()).find((a) => a.id === 'd')?.title).toBe('some-model');
    await store.close();
  });

  test('chats stored before the summaries table get theirs on the next start, a broken transcript included', async () => {
    const dbPath = tmpDbPath('summary-backfill');
    const store = new ChatHistoryStore(dbPath);
    await store.initialize();
    await store.write({ sessionId: 'old', agentConfig: {}, messages: [{ role: 'assistant', content: 'Done before.' }, { role: 'user', content: 'ok' }] });
    await store.write({ sessionId: 'broken', agentConfig: {}, messages: [] });
    await store.close();
    // As a database from before the table: no summaries, no marker, and one transcript that does not parse.
    const db = await open({ filename: dbPath, driver: sqlite3.Database });
    await db.exec(`DROP TABLE chat_summaries; DELETE FROM app_state WHERE key = 'summary_backfill';
      UPDATE chat_history SET message_history = '[{"role":' WHERE session_id = 'broken'`);
    await db.close();

    const reopened = new ChatHistoryStore(dbPath);
    await reopened.initialize();
    const activity = await reopened.listActivity();
    expect(activity.find((a) => a.id === 'old')?.summary).toBe('Done before.');
    expect(activity.find((a) => a.id === 'broken')?.summary).toBe('');
    expect(await reopened.getState('summary_backfill')).toBeTruthy();
    await reopened.close();
  });
});

describe('ChatHistoryStore — other connections to the same file', () => {
  test('a long read in another connection does not stop a write', async () => {
    const dbPath = tmpDbPath('wal-reader');
    const store = new ChatHistoryStore(dbPath);
    await store.initialize();
    await store.write({ sessionId: 's', agentConfig: {}, messages: [] });
    const reader = await open({ filename: dbPath, driver: sqlite3.Database });
    expect(await reader.get('PRAGMA journal_mode')).toEqual({ journal_mode: 'wal' });
    await reader.exec('BEGIN');
    await reader.get('SELECT COUNT(*) FROM chat_history');
    const started = Date.now();
    await store.write({ sessionId: 's', messages: [{ role: 'assistant', content: 'Saved while read.' }] });
    expect(Date.now() - started).toBeLessThan(1000);
    await reader.exec('COMMIT');
    await reader.close();
    expect((await store.listActivity()).find((a) => a.id === 's')?.summary).toBe('Saved while read.');
    await store.close();
  });

  test('a write waits out another writer for longer than the driver\'s default second', async () => {
    const dbPath = tmpDbPath('busy-writer');
    const store = new ChatHistoryStore(dbPath);
    await store.initialize();
    await store.write({ sessionId: 's', agentConfig: {}, messages: [] });
    const other = await open({ filename: dbPath, driver: sqlite3.Database });
    await other.exec('BEGIN IMMEDIATE');
    const released = new Promise<void>((resolve) => setTimeout(() => { void other.exec('COMMIT').then(resolve); }, 1500));
    await store.write({ sessionId: 's', messages: [{ role: 'assistant', content: 'After the other writer.' }] });
    await released;
    await other.close();
    expect((await store.listActivity()).find((a) => a.id === 's')?.summary).toBe('After the other writer.');
    await store.close();
  });
});
