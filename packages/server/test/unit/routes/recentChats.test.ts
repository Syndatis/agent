/**
 * Recent Chats lists open chats that are not saved yet. A chat is written at
 * its first message, so one started empty from a project or task button was
 * missing from the list its client refreshed right after creating it.
 */
import { recentRoots, withOpenChats } from '../../../src/routes/chatHistoryRoutes.js';
import type { SessionSnapshot } from '../../../src/sessions/types.js';

const saved = [
  { sessionId: 'sess_saved', title: 'Saved chat', createdAt: '2026-09-29 20:00:00.000', updatedAt: '2026-09-29 20:05:00.000', projectId: 'lemonade', taskId: 'lemonade:default' },
  { sessionId: 'sess_older', createdAt: '2026-09-29 10:00:00.000', updatedAt: '2026-09-29 10:00:00.000' },
];
const open = (id: string, type: 'chat' | 'workflow', updatedAt: string, extra: Partial<SessionSnapshot> = {}): SessionSnapshot => ({
  id, type, status: 'idle', createdAt: updatedAt, updatedAt, messages: [],
  metadata: { projectId: 'llama-cpp', taskId: 'llama-cpp:glm-5-3', projectDirectory: '/home/dev/llama.cpp', model: 'ds4flash' },
  ...extra,
} as SessionSnapshot);

test('an open chat not saved yet is listed, newest first, with its scope', () => {
  const merged = withOpenChats(saved, [open('sess_new', 'chat', '2026-09-29T21:00:00.000Z')]);
  expect(merged.map((c) => c.sessionId)).toEqual(['sess_new', 'sess_saved', 'sess_older']);
  expect(merged[0]).toEqual({
    sessionId: 'sess_new', modelName: 'ds4flash', createdAt: '2026-09-29T21:00:00.000Z', updatedAt: '2026-09-29T21:00:00.000Z',
    projectDirectory: '/home/dev/llama.cpp', projectId: 'llama-cpp', taskId: 'llama-cpp:glm-5-3',
  });
});

test('an open reflection chat names the session it reflects on', () => {
  const [mirror] = withOpenChats([], [open('sess_mirror', 'chat', '2026-09-29T21:00:00.000Z', {
    metadata: { reflectionOf: { id: 'sess_saved', title: 'Saved chat' } },
  })]);
  expect(mirror.reflectionOf).toEqual({ id: 'sess_saved', title: 'Saved chat' });
});

test('a saved chat is not listed twice, and workflows are not chats', () => {
  const merged = withOpenChats(saved, [
    open('sess_saved', 'chat', '2026-09-29T20:05:00.000Z', { title: 'Saved chat' }),
    open('exec_1', 'workflow', '2026-09-29T22:00:00.000Z'),
  ]);
  expect(merged.map((c) => c.sessionId)).toEqual(['sess_saved', 'sess_older']);
});

test('the store\'s timestamps and a live session\'s ISO ones sort together', () => {
  const merged = withOpenChats(saved, [open('sess_between', 'chat', '2026-09-29T15:00:00.000Z')]);
  expect(merged.map((c) => c.sessionId)).toEqual(['sess_saved', 'sess_between', 'sess_older']);
});

describe('recentRoots: the last N chats, not the last N rows', () => {
  // 2026-10-07: the ten most recent rows were two chats and eight of their
  // delegates, so the sidebar showed one or two chats however it was expanded.
  const at = (min: number) => `2026-10-07 09:${String(min).padStart(2, '0')}:00.000`;
  const row = (sessionId: string, min: number, parentSessionId?: string) => ({
    sessionId, createdAt: at(min), updatedAt: at(min), ...(parentSessionId ? { parentSessionId } : {}),
  });
  const rows = [
    row('d1', 50, 'qwen'),
    row('qwen', 49),
    row('d2', 48, 'ci'),
    row('d2a', 47, 'd2'),
    row('ci', 46),
    row('d3', 45, 'qwen'),
    row('older', 30),
    row('d4', 29, 'oldest'),
    row('oldest', 10),
    row('loner', 5),
  ];

  test('three chats, each followed by everything under it', () => {
    expect(recentRoots(rows, 3).map((c) => c.sessionId)).toEqual(['d1', 'qwen', 'd3', 'd2', 'd2a', 'ci', 'older']);
  });

  test("a chat counts as recent when its sub-session is, and keeps its sub-sessions' order", () => {
    expect(recentRoots(rows, 4).map((c) => c.sessionId).slice(-2)).toEqual(['d4', 'oldest']);
  });

  test('a sub-session whose parent is not listed is a chat of its own; a loop ends', () => {
    const orphan = [row('o1', 50, 'gone'), row('a', 40, 'b'), row('b', 30, 'a'), row('c', 20)];
    expect(recentRoots(orphan, 2).map((c) => c.sessionId)).toEqual(['o1', 'a']);
  });
});
