/**
 * What a session's info button shows, read from a real event store: the turn
 * count must not depend on what a session still holds in memory.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConnectionService } from '@syndatis-agent/core/services';
import { setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services/workspace/index';

import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { readSessionInfo } from '../../../src/sessions/session-info.js';
import type { Session } from '../../../src/sessions/Session.js';
import { WorkflowSession } from '../../../src/sessions/WorkflowSession.js';

let dir: string;
let store: ChatHistoryStore;
const getConnection = vi.spyOn(ConnectionService, 'getConnection');

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'session-info-'));
  store = new ChatHistoryStore(join(dir, 'history.db'));
  await store.initialize();
  const registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
  registry.ensureDefaults();
  const project = registry.createProject({ name: 'Acme' });
  registry.createTask({ projectId: project.id, name: 'Checkout' });
  setWorkspaceRegistry(registry);
  getConnection.mockReset().mockImplementation(async (id) => (id === 'c-1' ? { id, name: 'Team model', provider: 'openai', model: 'big-model' } : null));
});
afterEach(async () => {
  setWorkspaceRegistry(null);
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

const event = (seq: number, type: string, data: unknown = {}) => ({ seq, event: { type, data } });

function chat(metadata: Record<string, unknown>, flush = async () => {}): Session {
  return {
    id: 'chat-1', flush,
    getHead: () => ({ id: 'chat-1', type: 'chat', status: 'idle', createdAt: '2026-11-08T09:00:00.000Z', updatedAt: '', metadata }),
  } as unknown as Session;
}

test('a chat counts the messages that started a turn, not one steered into a running turn', async () => {
  await store.appendEvents('chat-1', [
    event(1, 'message_user', { content: 'one' }),
    event(2, 'message_user', { content: 'also this', delivery: 'steer' }),
    event(3, 'message_assistant', { content: 'done' }),
    event(4, 'message_user', { content: 'two', delivery: 'queue' }),
  ]);
  await store.appendEvents('chat-2', [event(1, 'message_user', { content: 'another chat' })]);
  const info = await readSessionInfo(chat({ connectionId: 'c-1', effort: 'high', projectId: 'acme', taskId: 'acme:checkout' }), store);
  expect(info).toEqual({
    id: 'chat-1', type: 'chat', startedAt: '2026-11-08T09:00:00.000Z', turns: 2, turnUnit: 'message',
    connection: { id: 'c-1', name: 'Team model' }, model: 'big-model', effort: 'high',
    project: { id: 'acme', name: 'Acme' }, task: { id: 'acme:checkout', name: 'Checkout' },
  });
});

test('events still waiting to be stored are counted, and a failed write does not hide the rest', async () => {
  const write = () => store.appendEvents('chat-1', [event(1, 'message_user', { content: 'one' })]);
  expect((await readSessionInfo(chat({}, write), store)).turns).toBe(1);
  expect((await readSessionInfo(chat({}, async () => { throw new Error('disk full'); }), store)).turns).toBe(1);
});

test('a deleted connection keeps its id, and an unfiled chat is in General', async () => {
  const info = await readSessionInfo(chat({ connectionId: 'gone', externalProvider: 'codex' }), store);
  expect(info).toMatchObject({ connection: { id: 'gone' }, agent: 'codex', project: { name: 'General' }, task: { name: 'Default' } });
  expect(info.connection).not.toHaveProperty('name');
});

test("a revived workflow run reports its own start, its connection, and its model calls under its execution's id", async () => {
  await store.appendEvents('exec-1', [event(1, 'workflow_started'), event(2, 'prompt_execution_started'), event(3, 'prompt_execution_finished'), event(4, 'prompt_execution_started')]);
  const manager = {
    getExecutionStatus: () => ({
      status: 'running', startTime: new Date('2026-11-08T08:00:00.000Z'), workspaceScope: { projectId: 'acme', taskId: 'acme:checkout' },
      connection: { id: 'c-1', name: 'Team model', provider: 'openai', model: 'run-model', reasoningEffort: 'low' },
    }),
    isAwaitingInput: () => false,
    flushRunEvents: async () => {},
  };
  const session = new WorkflowSession('sess-1', manager as never, 'exec-1', 'wf.json', new SSEStreamInstrumentation());
  expect(await readSessionInfo(session, store)).toMatchObject({
    id: 'sess-1', type: 'workflow', startedAt: '2026-11-08T08:00:00.000Z', turns: 2, turnUnit: 'model-call',
    connection: { id: 'c-1', name: 'Team model' }, model: 'run-model', effort: 'low', task: { name: 'Checkout' },
  });
});
