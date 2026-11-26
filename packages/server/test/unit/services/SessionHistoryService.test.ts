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
  { id: 'sess_code', kind: 'claude-code', title: 'Review the PR', projectId: 'proj-a', taskId: 'proj-a:task-1', status: 'completed', updatedAt: '2026-09-29 12:10:00.000', createdAt: '2026-09-29 11:00:00.000', summary: 'No new critical bugs.', projectDirectory: '/work/project' },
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
let manager: SessionManager & { overview: { get: ReturnType<typeof vi.fn> } };
let store: Record<'getHistory' | 'readEvents' | 'readEventTail' | 'readEventsOfTypes' | 'listSessionHeads', ReturnType<typeof vi.fn>>;
let live: Array<Record<string, unknown>>;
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
  live = [];
  manager = {
    overview: { get: vi.fn(async (projectId?: string) => ({ sessions: activities.filter((a) => !projectId || a.projectId === projectId) })) },
    listSessions: () => live,
    getSession: () => null,
  } as unknown as typeof manager;
  const log = (id: string) => (id === 'sess_code' ? codingLog : []);
  store = {
    getHistory: vi.fn(async () => ({ messages: [], agentConfig: null })),
    // Events are stored one by one (session_events).
    readEvents: vi.fn(async (id: string, { afterSeq = 0 }: { afterSeq?: number } = {}) => log(id).filter((e) => e.seq > afterSeq)),
    readEventTail: vi.fn(async (id: string, limit: number) => log(id).slice(-limit)),
    readEventsOfTypes: vi.fn(async (id: string, types: string[]) => log(id).filter((e) => types.includes(e.event.type))),
    listSessionHeads: vi.fn(async (ids: string[]) => (ids.includes('sess_code')
      ? [{ id: 'sess_code', kind: 'claude-code', title: 'Review the PR', projectId: 'proj-a', taskId: 'proj-a:task-1', status: 'completed', updatedAt: '2026-09-29 12:10:00.000', createdAt: '2026-09-29 11:00:00.000' }]
      : [])),
  };
  service = new SessionHistoryService(manager, store as unknown as ChatHistoryStore, dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('a coding run reads as a timeline, its subagent\'s work filed under the subagent', async () => {
  const history = (await service.history('sess_code', { detail: 'steps' }))!;
  expect(history.session).toMatchObject({
    kind: 'claude-code', updatedAt: '2026-09-29T12:10:00.000Z', createdAt: '2026-09-29T11:00:00.000Z', summary: 'The review is in.',
  });
  // A stored chat is found by its head, not by building the whole overview.
  expect(manager.overview.get).not.toHaveBeenCalled();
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
  expect((await service.list({ projectId: 'proj-a' })).map((s) => s.id)).toEqual(['sess_code']);
  expect((await service.list({ kind: 'workflow' })).map((s) => s.id)).toEqual(['exec_1']);
  expect((await service.list({ since: '2026-09-29T00:00:00.000Z' })).map((s) => s.id)).toEqual(['sess_code']);
  expect((await service.list({ until: '2026-09-28T23:59:59.000Z' })).map((s) => s.id)).toEqual(['exec_1']);
  expect((await service.list({ text: 'critical' })).map((s) => s.id)).toEqual(['sess_code']);
  expect(await service.history('nope', {})).toBeNull();
});

test('a messages timeline reads only message events; a steps timeline only the newest stored events', async () => {
  await service.history('sess_code', { detail: 'messages' });
  expect(store.readEventsOfTypes).toHaveBeenCalledWith('sess_code', expect.arrayContaining(['message_user', 'message_assistant', 'subagent_message']));
  expect(store.readEvents).not.toHaveBeenCalled();

  // A long session: the steps before the window are named, not read.
  store.readEventTail.mockResolvedValueOnce([{ seq: 30_000, event: { type: 'message_user', data: {} } }]);
  store.readEvents.mockResolvedValueOnce([{ seq: 30_000, event: { type: 'message_user', data: { content: 'Latest ask' } } }]);
  const history = (await service.history('sess_code', {}))!;
  expect(store.readEvents).toHaveBeenLastCalledWith('sess_code', { afterSeq: 10_000 });
  expect(history.items.map((i) => `${i.kind}|${i.text}`)).toEqual([
    "notice|The steps before stored event #10001 are not read here; detail 'messages' reads the whole conversation.",
    'message|Latest ask',
  ]);
});

test('a workflow run started this boot is one session: read by its session id or its execution id', async () => {
  live.push({ id: 'sess_wf', type: 'workflow', status: 'running', title: 'Review run', createdAt: '2026-09-28T08:00:00.000Z', updatedAt: '2026-09-28T09:00:00.000Z', metadata: { executionId: 'exec_1' } });
  const bySession = (await service.history('sess_wf', {}))!;
  expect(bySession.session).toMatchObject({ id: 'sess_wf', kind: 'workflow', status: 'running' });
  expect(bySession.items.map((i) => i.text)).toContain('planAngles → reviewAngles (angles_ready)');
  const byExecution = (await service.history('exec_1', {}))!;
  expect(byExecution.session.id).toBe('sess_wf');
  expect(byExecution.total).toBe(bySession.total);
});
