import { emptyNotifications, notificationReducer } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';

import type { CompletionNotice } from '../../src/api/types';
import { completionMessage, newlyUnread } from '../../src/notifications/completions';

const row = (id: string, finishedAt: string, extra: Partial<CompletionNotice> = {}): CompletionNotice => ({
  id,
  title: `T ${id}`,
  kind: 'chat',
  finishedAt,
  error: false,
  ...extra,
});

describe('completion notifications', () => {
  it('reads everything the first poll returns: it is the baseline', () => {
    const state = notificationReducer(emptyNotifications(), {
      type: 'poll',
      generatedAt: '2026-11-16T10:00:00.000Z',
      completions: [row('a', '2026-11-16T09:59:00.000Z')],
    });
    expect(state.baselineAt).toBe('2026-11-16T10:00:00.000Z');
    expect(Object.keys(state.unread)).toEqual([]);
  });

  it('announces a session that finishes after the baseline once', () => {
    const base = notificationReducer(emptyNotifications(), { type: 'poll', generatedAt: '2026-11-16T10:00:00.000Z', completions: [] });
    const after = notificationReducer(base, {
      type: 'poll',
      generatedAt: '2026-11-16T10:01:00.000Z',
      completions: [row('b', '2026-11-16T10:00:30.000Z')],
    });
    expect(newlyUnread(base, after).map((r) => r.id)).toEqual(['b']);
    const read = notificationReducer(after, { type: 'read', id: 'b', at: '2026-11-16T10:00:30.000Z' });
    const again = notificationReducer(read, {
      type: 'poll',
      generatedAt: '2026-11-16T10:02:00.000Z',
      completions: [row('b', '2026-11-16T10:00:30.000Z')],
    });
    expect(newlyUnread(read, again)).toEqual([]);
  });

  it('never announces spawned sessions, upkeep runs, or the session on screen', () => {
    const base = notificationReducer(emptyNotifications(), { type: 'poll', generatedAt: '2026-11-16T10:00:00.000Z', completions: [] });
    const after = notificationReducer(base, {
      type: 'poll',
      generatedAt: '2026-11-16T10:01:00.000Z',
      openId: 'open',
      completions: [
        row('child', '2026-11-16T10:00:10.000Z', { parentSessionId: 'p' }),
        row('kb', '2026-11-16T10:00:20.000Z', { kind: 'workflow', maintenance: true }),
        row('open', '2026-11-16T10:00:30.000Z'),
      ],
    });
    expect(newlyUnread(base, after)).toEqual([]);
  });

  it('words the notice by kind and outcome', () => {
    expect(completionMessage(row('a', 'x', { title: 'Port parser' }))).toBe('Chat “Port parser” finished.');
    expect(completionMessage(row('a', 'x', { kind: 'workflow', error: true, title: 'Nightly' }))).toBe('Workflow “Nightly” failed.');
  });
});
