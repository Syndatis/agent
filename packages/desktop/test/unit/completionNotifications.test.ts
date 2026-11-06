import { expect, test } from 'vitest';

import { emptyNotifications, notificationReducer, type CompletionNotice } from '../../src/lib/completion-notifications';

const at = (minute: number) => new Date(Date.UTC(2026, 10, 5, 12, minute)).toISOString();
const row = (id: string, minute = 2, extra: Partial<CompletionNotice> = {}): CompletionNotice => ({
  id, title: id, kind: 'chat', finishedAt: at(minute), error: false, ...extra,
});
const poll = (completions: CompletionNotice[], openId?: string) => ({ type: 'poll' as const, completions, generatedAt: at(3), openId });
const baseline = () => notificationReducer(emptyNotifications(), { ...poll([row('old', 0)]), generatedAt: at(1) });

test('first load baselines historical completions and retains that baseline across reload', () => {
  const state = baseline();
  expect(state.unread).toEqual({});
  const reloaded = JSON.parse(JSON.stringify(state)) as typeof state;
  expect(notificationReducer(reloaded, poll([row('old', 0)])).unread).toEqual({});
});

test('counts top-level chats, workflows and coding sessions; excludes open, subagent and maintenance runs', () => {
  const state = notificationReducer(baseline(), poll([
    row('chat'), row('workflow', 2, { kind: 'workflow' }), row('coding', 2, { kind: 'codex', error: true }),
    row('open'), row('child', 2, { parentSessionId: 'chat' }), row('maintenance', 2, { maintenance: true }),
  ], 'open'));
  expect(Object.keys(state.unread)).toEqual(['chat', 'workflow', 'coding']);
  expect(state.unread.coding.error).toBe(true);
});

test('dedupes reconnects, mark read and mark all read persist, and a later turn can notify again', () => {
  let state = notificationReducer(baseline(), poll([row('chat'), row('coding')]));
  expect(notificationReducer(state, poll([row('chat'), row('coding')]))).toEqual(state);
  state = notificationReducer(state, { type: 'read', id: 'chat' });
  state = notificationReducer(JSON.parse(JSON.stringify(state)), poll([row('chat'), row('coding')]));
  expect(Object.keys(state.unread)).toEqual(['coding']);
  state = notificationReducer(state, { type: 'read-all' });
  state = notificationReducer(state, poll([row('chat', 4), row('coding')]));
  expect(Object.keys(state.unread)).toEqual(['chat']);
});

test('opening a session dismisses it; delayed polling does not re-raise a completion seen while open', () => {
  const state = notificationReducer(baseline(), { type: 'read', id: 'chat', at: at(3) });
  expect(notificationReducer(state, poll([row('chat', 2)])).unread).toEqual({});
});
