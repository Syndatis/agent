import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CodingSessionParams, SessionMessage } from '@syndatis-agent/session-view';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import type { CodingRunner } from '../../../src/services/coding/runner.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';

let dir: string;
let store: ChatHistoryStore;
const sessions: CodingSession[] = [];
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'coding-session-'));
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.shutdown()));
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});
function make(id: string, runner: CodingRunner, access: CodingSessionParams['access'] = 'read-only') {
  const session = new CodingSession(id, { provider: 'codex', projectDirectory: dir, projectId: 'general', taskId: 'general:default', access }, store, undefined, runner);
  sessions.push(session);
  return session;
}

test('persists provider identity, transcript and tool events and resumes the provider conversation', async () => {
  const first = make('one', async (_run, emit) => {
    emit({ type: 'provider_session', data: { id: 'provider-123' } });
    emit({ type: 'tool_call', data: { id: 'tool-1', name: 'command_execution', arguments: 'git status' } });
    emit({ type: 'tool_result', data: { id: 'tool-1', result: 'clean' } });
    emit({ type: 'message_assistant', data: { content: 'Verified the checkout.' } });
  });
  await first.persist();
  await first.sendMessage('Inspect this checkout');
  const saved = await store.getHistory('one');
  expect(saved.externalState?.providerSessionId).toBe('provider-123');
  expect(saved.activityStatus).toBe('completed');
  expect(saved.eventLog).toContain('git status');
  expect((await store.listActivity())[0]).toMatchObject({ kind: 'codex', summary: 'Verified the checkout.', status: 'completed' });
  const runner = vi.fn<CodingRunner>().mockResolvedValue(undefined);
  const resumed = new CodingSession('one', first.params, store, { messages: saved.messages as unknown as SessionMessage[], state: saved.externalState, eventLog: saved.eventLog }, runner);
  sessions.push(resumed);
  await resumed.sendMessage('Continue');
  expect(runner.mock.calls[0][0].providerSessionId).toBe('provider-123');
  expect((await store.getHistory('one')).messages.map((m) => m.content)).toEqual(['Inspect this checkout', 'Verified the checkout.', 'Continue']);
});

test('restarted active work becomes interrupted, never completed or silently relaunched', () => {
  const runner = vi.fn<CodingRunner>();
  const resumed = new CodingSession('restart', { provider: 'codex', projectDirectory: dir }, store, { messages: [], state: { status: 'running', providerSessionId: 'existing' } }, runner);
  sessions.push(resumed);
  expect(resumed.status).toBe('interrupted');
  expect(resumed.getSnapshot().error).toContain('restarted');
  expect(runner).not.toHaveBeenCalled();
});

test('requires an exact approval token, replays pending input, and cancels permission waits', async () => {
  let allowed: boolean | undefined;
  const session = make('approval', async (_run, _emit, permission) => { allowed = await permission('Bash', { command: 'pnpm test' }); });
  const turn = session.sendMessage('Test');
  await vi.waitFor(() => expect(session.status).toBe('waiting-input'));
  const pending = session.getPendingInput()!;
  expect(session.provideInput('allow:old-request')).toBe(false);
  const option = (pending.data as { options: Array<{ name: string }> }).options[0].name;
  expect(session.provideInput(option)).toBe(true);
  expect(session.provideInput(option)).toBe(false);
  await turn;
  expect(allowed).toBe(true);
  const second = session.sendMessage('Test again');
  await vi.waitFor(() => expect(session.status).toBe('waiting-input'));
  session.interrupt();
  await second;
  expect(allowed).toBe(false);
  expect(session.status).toBe('interrupted');
  expect(session.getPendingInput()).toBeUndefined();
});

test('relays a multiple-choice question and returns the chosen option to the runner', async () => {
  let answer: string | null | undefined;
  const session = make('question', async (_run, _emit, _permission, _signal, askQuestion) => {
    answer = await askQuestion!('Which library?', [
      { name: 'a', label: 'date-fns' },
      { name: 'b', label: 'luxon' },
    ]);
  });
  const turn = session.sendMessage('Ask me something');
  await vi.waitFor(() => expect(session.status).toBe('waiting-input'));
  const pending = session.getPendingInput()!;
  expect((pending.data as { prompt: string }).prompt).toBe('Which library?');
  expect((pending.data as { options: Array<{ label: string }> }).options.map((o) => o.label)).toEqual(['date-fns', 'luxon']);
  // A stale token is refused; the real option resolves the awaiting runner.
  expect(session.provideInput('nonexistent')).toBe(false);
  expect(session.provideInput('b')).toBe(true);
  await turn;
  expect(answer).toBe('b');
  expect(session.status).toBe('completed');
});

test('rejects simultaneous turns and overlapping writers, then releases the directory on stop', async () => {
  const wait: CodingRunner = async (_run, _emit, _permission, signal) => new Promise<void>((resolve) => {
    if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true });
  });
  const first = make('writer', wait, 'workspace-write');
  const second = make('reader', async () => {});
  const turn = first.sendMessage('Change');
  expect(() => first.sendMessage('Again')).toThrow('already running');
  expect(() => second.sendMessage('Inspect')).toThrow('already using');
  first.interrupt();
  await turn;
  await second.sendMessage('Inspect');
  expect(second.status).toBe('completed');
});

test('persists runner failures and concurrent session writes without nested SQLite transactions', async () => {
  const first = make('a', async () => { throw new Error('Login required'); });
  const second = make('b', async (_run, emit) => { emit({ type: 'message_assistant', data: { content: 'Done' } }); });
  await Promise.all([first.sendMessage('A'), second.sendMessage('B')]);
  expect(first.status).toBe('error');
  expect((await store.getHistory('a')).externalState?.error).toBe('Login required');
  expect((await store.listActivity()).map((s) => s.id).sort()).toEqual(['a', 'b']);
});
