/**
 * The server's session history: a list across chats, workflows and coding
 * runs, and one session as a timeline — from the chat store's event log for
 * chats and Claude Code / Codex runs, from the transcript file for workflows.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { WorkspaceActivity } from '@syndatis-agent/session-view';

import type { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { SessionHistoryService } from '../../../src/services/SessionHistoryService.js';
import type { SessionManager } from '../../../src/sessions/SessionManager.js';

const activities: WorkspaceActivity[] = [
  { id: 'sess_code', kind: 'claude-code', title: 'Review PR 27773', projectId: 'llama-cpp', taskId: 'llama-cpp:glm-5-3', status: 'completed', updatedAt: '2026-09-29 12:10:00.000', createdAt: '2026-09-29 11:00:00.000', summary: 'No new critical bugs.', projectDirectory: '/home/dev/llama.cpp' },
  { id: 'exec_1', kind: 'workflow', title: 'adversarial-review', projectId: 'general', taskId: 'general:default', status: 'completed', updatedAt: '2026-09-28T09:00:00.000Z', createdAt: '2026-09-28T08:00:00.000Z', summary: '' },
];

const at = (min: number) => `2026-09-29T11:${String(min).padStart(2, '0')}:00.000Z`;
const codingLog = [
  { type: 'message_user', data: { content: 'Launch a reviewer' }, timestamp: at(0) },
  { type: 'tool_call', data: { id: 'agent-1', name: 'Agent', arguments: { description: 'Review the PR' } }, timestamp: at(1) },
  { type: 'subagent_started', data: { runId: 'agent-1', personaId: 'general-purpose', personaName: 'Review the PR', instruction: 'Review it.' }, timestamp: at(1) },
  { type: 'tool_result', data: { id: 'agent-1', result: 'Async agent launched' }, timestamp: at(1) },
  { type: 'message_assistant', data: { content: 'Launched.' }, timestamp: at(2) },
  { type: 'subagent_tool_call', data: { runId: 'agent-1', personaId: 'general-purpose', id: 'r1', name: 'Read', arguments: { file_path: 'src/a.cpp' } }, timestamp: at(3) },
  { type: 'subagent_tool_result', data: { runId: 'agent-1', personaId: 'general-purpose', id: 'r1', error: 'ENOENT' }, timestamp: at(4) },
  { type: 'subagent_finished', data: { runId: 'agent-1', personaId: 'general-purpose', ok: true }, timestamp: at(9) },
  { type: 'message_assistant', data: { content: 'The review is in.' }, timestamp: at(10) },
  { type: 'tool_call', data: { id: 'item_9', name: 'mcp_tool_call', arguments: { id: 'item_9', type: 'mcp_tool_call', server: 'syndatis_knowledge', tool: 'kb_query', arguments: { question: 'k-pool' } } }, timestamp: at(11) },
].map((event, i) => ({ seq: i + 1, event }));

let dir: string;
let service: SessionHistoryService;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'session-history-'));
  mkdirSync(join(dir, 'exec_1'));
  writeFileSync(join(dir, 'exec_1', 'transcript.jsonl'), [
    { ts: '2026-09-28T08:00:00.000Z', emitter: 'adversarial-review', type: 'agent_start', data: { initialState: 'planAngles' } },
    { ts: '2026-09-28T08:00:05.000Z', emitter: 'adversarial-review', type: 'tool_call_requested', data: { id: 't1', name: 'fs_read', arguments: { wfDescription: 'Read the transport', path: 'x.ts' } } },
    { ts: '2026-09-28T08:00:06.000Z', emitter: 'adversarial-review', type: 'tool_call_finished', data: { toolCall: { id: 't1', name: 'fs_read' }, result: 'export function x() {}' } },
    { ts: '2026-09-28T08:10:00.000Z', emitter: 'adversarial-review', type: 'agent_progress', data: { fromState: 'planAngles', toState: 'reviewAngles', transition: 'angles_ready' } },
    { ts: '2026-09-28T08:20:00.000Z', emitter: 'adversarial-review__foreach_reviewAngles#0', type: 'agent_message', data: { content: 'Angle 0 settled.' } },
    { ts: '2026-09-28T09:00:00.000Z', emitter: 'adversarial-review', type: 'agent_response', data: { finalState: 'end' } },
  ].map((line) => JSON.stringify(line)).join('\n') + '\n');
  const manager = {
    overview: { get: async (projectId?: string) => ({ sessions: activities.filter((a) => !projectId || a.projectId === projectId) }) },
    getSession: () => null,
  } as unknown as SessionManager;
  const store = {
    getHistory: async () => ({ messages: [], agentConfig: null }),
    // Events are stored one by one (session_events).
    readEvents: async (id: string) => (id === 'sess_code' ? codingLog : []),
  } as unknown as ChatHistoryStore;
  service = new SessionHistoryService(manager, store, dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('a coding run reads as a timeline, its subagent\'s work filed under the subagent', async () => {
  const history = (await service.history('sess_code', { detail: 'steps' }))!;
  expect(history.session).toMatchObject({ kind: 'claude-code', updatedAt: '2026-09-29T12:10:00.000Z', createdAt: '2026-09-29T11:00:00.000Z' });
  expect(history.items.map((i) => `${i.who}|${i.kind}|${i.text}`)).toEqual([
    'user|message|Launch a reviewer',
    'agent|tool|Agent({"description":"Review the PR"}) → ok: Async agent launched',
    'Review the PR|subagent|started: Review it.',
    'agent|message|Launched.',
    'Review the PR|tool|Read({"file_path":"src/a.cpp"}) → error: ENOENT',
    'Review the PR|subagent|finished',
    'agent|message|The review is in.',
    'agent|tool|kb_query({"question":"k-pool"})',
  ]);
  const said = (await service.history('sess_code', { detail: 'messages' }))!;
  expect(said.items.map((i) => i.text)).toEqual(['Launch a reviewer', 'started: Review it.', 'Launched.', 'finished', 'The review is in.']);
});

test('a workflow reads from its transcript: states, narrated tool calls, nested agents', async () => {
  const history = (await service.history('exec_1', {}))!;
  expect(history.items.map((i) => `${i.who}|${i.text}`)).toEqual([
    'agent|started in planAngles',
    'agent|fs_read: Read the transport → ok: export function x() {}',
    'agent|planAngles → reviewAngles (angles_ready)',
    'adversarial-review__foreach_reviewAngles#0|Angle 0 settled.',
    'agent|finished at end',
  ]);
});

test('a window by time, and the most recent items with a cursor to page back', async () => {
  const late = (await service.history('sess_code', { since: at(5) }))!;
  expect(late.items.map((i) => i.text)).toEqual(['finished', 'The review is in.', 'kb_query({"question":"k-pool"})']);
  const tail = (await service.history('sess_code', { limit: 2 }))!;
  expect(tail).toMatchObject({ first: 6, total: 8 });
  expect(tail.items.map((i) => i.text)).toEqual(['The review is in.', 'kb_query({"question":"k-pool"})']);
  const before = (await service.history('sess_code', { limit: 2, before: tail.first }))!;
  expect(before).toMatchObject({ first: 4 });
  expect(before.items.map((i) => i.text)).toEqual(['Read({"file_path":"src/a.cpp"}) → error: ENOENT', 'finished']);
});

test('lists sessions by project, kind, time and text; an unknown id is null', async () => {
  expect((await service.list({})).map((s) => s.id)).toEqual(['sess_code', 'exec_1']);
  expect((await service.list({ projectId: 'llama-cpp' })).map((s) => s.id)).toEqual(['sess_code']);
  expect((await service.list({ kind: 'workflow' })).map((s) => s.id)).toEqual(['exec_1']);
  expect((await service.list({ since: '2026-09-29T00:00:00.000Z' })).map((s) => s.id)).toEqual(['sess_code']);
  expect((await service.list({ until: '2026-09-28T23:59:59.000Z' })).map((s) => s.id)).toEqual(['exec_1']);
  expect((await service.list({ text: 'critical' })).map((s) => s.id)).toEqual(['sess_code']);
  expect(await service.history('nope', {})).toBeNull();
});
