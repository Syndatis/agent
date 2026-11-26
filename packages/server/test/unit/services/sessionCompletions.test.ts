import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { completionEvent, type CompletionState } from '../../../src/services/session-completions.js';

test('completion timestamps are stable across duplicate coding done events and replay', () => {
  let state: CompletionState = { seq: 0, running: false, error: false };
  const event = (seq: number, type: string, status?: string) => {
    state = completionEvent(state, seq, { type, data: { status }, timestamp: new Date(seq * 1000).toISOString() });
  };
  event(1, 'message_user');
  event(2, 'done', 'completed');
  const first = state.finishedAt;
  event(3, 'done', 'completed');
  expect(state.finishedAt).toBe(first);
  event(2, 'done', 'completed');
  expect(state.finishedAt).toBe(first);
  event(4, 'session_status', 'running');
  event(5, 'turn_ended', 'error');
  expect(state.error).toBe(true);
  expect(state.finishedAt).not.toBe(first);
  event(6, 'session_status', 'running');
  event(7, 'done', 'interrupted');
  expect(state.finishedAt).toBe(new Date(5000).toISOString());
});

test('a stopped or paused turn, or one a restart cut off, is no completion', () => {
  let state: CompletionState = { seq: 0, running: false, error: false };
  const event = (seq: number, type: string, data: Record<string, unknown> = {}) => {
    state = completionEvent(state, seq, { type, data, timestamp: new Date(seq * 1000).toISOString() });
  };
  event(1, 'message_user');
  event(2, 'turn_ended', { status: 'error', stopped: true });
  expect(state.finishedAt).toBeUndefined();
  expect(state.running).toBe(false);
  event(3, 'message_user');
  event(4, 'done', { status: 'idle', stopped: true });
  expect(state.finishedAt).toBeUndefined();
  event(5, 'message_user');
  event(6, 'done', { status: 'idle' });
  expect(state.finishedAt).toBe(new Date(6000).toISOString());
});

test('persisted completions survive closing the store and are separate from metadata updates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'completion-'));
  let store = new ChatHistoryStore(join(dir, 'chat.db'));
  try {
    await store.initialize();
    await store.write({ sessionId: 'a', agentConfig: { externalProvider: 'codex' }, messages: [], title: 'Task' });
    await store.appendEvents('a', [
      { seq: 1, event: { type: 'message_user', data: {}, timestamp: '2026-11-05T12:00:00.000Z' } },
      { seq: 2, event: { type: 'done', data: { status: 'completed' }, timestamp: '2026-11-05T12:01:00.000Z' } },
    ]);
    await store.setTitle('a', 'Renamed');
    await store.close();
    store = new ChatHistoryStore(join(dir, 'chat.db'));
    await store.initialize();
    expect(await store.listCompletions('2026-11-05T12:00:00.000Z')).toMatchObject([
      { id: 'a', title: 'Renamed', kind: 'codex', finishedAt: '2026-11-05T12:01:00.000Z', error: false },
    ]);
  } finally { await store.close(); rmSync(dir, { recursive: true, force: true }); }
});
