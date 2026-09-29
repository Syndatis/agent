/**
 * Recent Chats lists open chats that are not saved yet. A chat is written at
 * its first message, so one started empty from a project or task button was
 * missing from the list its client refreshed right after creating it.
 */
import { withOpenChats } from '../../../src/routes/chatHistoryRoutes.js';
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
