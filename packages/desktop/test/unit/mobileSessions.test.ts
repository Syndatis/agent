/**
 * The sessions list's shaping: chats and workflow runs in one list, newest
 * first, grouped by the scope they are filed under.
 */
import { describe, expect, it } from 'vitest';

import { groupRows, timeValue, toRows, when } from '../../src/mobile/MobileSessions';

describe('toRows', () => {
  it('merges chats and workflows newest first, with a fallback title and the directory', () => {
    const rows = toRows(
      [
        { sessionId: 'c1', createdAt: '2026-09-20T10:00:00Z', updatedAt: '2026-09-21T09:00:00Z', title: 'Parser', projectDirectory: '/home/me/proj/parser', projectId: 'rpg', taskId: 'rpg:combat' },
        { sessionId: 'c2', createdAt: '2026-09-19T10:00:00Z' },
      ],
      [
        { executionId: 'w1', workflowPath: '/x/workflows/coding-council.json', status: 'running', startTime: '2026-09-21T08:00:00Z', updatedAt: '2026-09-21T10:00:00Z' },
      ],
    );
    expect(rows.map((r) => r.id)).toEqual(['w1', 'c1', 'c2']);
    expect(rows[0]).toMatchObject({ kind: 'workflow', title: 'coding-council', status: 'running' });
    expect(rows[1]).toMatchObject({ projectId: 'rpg', taskId: 'rpg:combat', directory: '/home/me/proj/parser' });
    // A chat predating the registry files under General / Default.
    expect(rows[2]).toMatchObject({ title: 'Chat', projectId: 'general', taskId: 'general:default' });
  });

  it('files a workflow run under its own project and task', () => {
    const rows = toRows([], [
      { executionId: 'w1', workflowPath: 'research.json', status: 'completed', startTime: '2026-09-21T08:00:00Z', projectId: 'rpg', taskId: 'rpg:combat' },
      { executionId: 'w2', workflowPath: 'old.json', status: 'completed', startTime: '2026-09-20T08:00:00Z', projectId: null, taskId: null },
    ]);
    expect(rows[0]).toMatchObject({ projectId: 'rpg', taskId: 'rpg:combat' });
    expect(rows[1]).toMatchObject({ projectId: 'general', taskId: 'general:default' });
  });
});

describe('groupRows', () => {
  it('groups by project and task, ordering groups by their newest row', () => {
    const groups = groupRows([
      { id: 'a', kind: 'chat', title: 'a', projectId: 'rpg', taskId: 'rpg:default', updatedAt: '3' },
      { id: 'b', kind: 'chat', title: 'b', projectId: 'general', taskId: 'general:default', updatedAt: '2' },
      { id: 'c', kind: 'chat', title: 'c', projectId: 'rpg', taskId: 'rpg:default', updatedAt: '1' },
    ]);
    expect(groups.map((g) => [g.projectId, g.rows.map((r) => r.id)])).toEqual([
      ['rpg', ['a', 'c']],
      ['general', ['b']],
    ]);
  });
});

describe('when', () => {
  const now = Date.parse('2026-09-21T12:00:00Z');
  it('reads as relative time', () => {
    expect(when('2026-09-21T11:59:40Z', now)).toBe('just now');
    expect(when('2026-09-21T11:35:00Z', now)).toBe('25 min ago');
    expect(when('2026-09-21T07:00:00Z', now)).toBe('5 h ago');
    expect(when('2026-09-18T12:00:00Z', now)).toBe('3 d ago');
    expect(when('not a date', now)).toBe('');
  });

  it("reads SQLite's zone-less timestamps as UTC, as the server writes them", () => {
    expect(timeValue('2026-09-21 11:35:00.123')).toBe(Date.parse('2026-09-21T11:35:00.123Z'));
    expect(when('2026-09-21 11:35:00', now)).toBe('25 min ago');
    expect(timeValue(undefined)).toBe(0);
    expect(timeValue('nonsense')).toBe(0);
  });
});

describe('toRows ordering', () => {
  it('orders mixed timestamp formats by time, not by text', () => {
    const rows = toRows(
      [
        { sessionId: 'sqlite', createdAt: '2026-09-21 09:30:00' },
        { sessionId: 'iso', createdAt: '2026-09-21T09:00:00Z' },
      ],
      [],
    );
    expect(rows.map((r) => r.id)).toEqual(['sqlite', 'iso']);
  });
});
