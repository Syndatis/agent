import { DELIVERABLE_SORTS } from '@syndatis-agent/api-client';
import { describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';

import { deliverableItems } from '../../src/commands/artifacts';
import {
  rememberedSort,
  rememberSort,
  sortChoices,
  sortDeliverables,
  sortRow,
} from '../../src/commands/deliverable-sort';

const item = (path: string, modified: string, size = 10) => ({ path, modified, size });

const items = [
  item('report-10.html', '2026-11-03T10:00:00Z', 300),
  item('Notes.md', '2026-11-05T10:00:00Z', 20),
  item('report-2.html', '2026-11-01T10:00:00Z', 300),
  item('bench', '2026-11-04T10:00:00Z', 5000),
];

const paths = (list: Array<{ path: string }>) => list.map((i) => i.path);

/** A Memento that keeps values in a map, as globalState does. */
function memory(): vscode.Memento {
  const values = new Map<string, unknown>();
  return {
    keys: () => [...values.keys()],
    get: <T>(key: string, fallback?: T) => (values.has(key) ? values.get(key) as T : fallback),
    update: async (key: string, value: unknown) => { values.set(key, value); },
  } as vscode.Memento;
}

describe('sortDeliverables', () => {
  it('orders by date, name (natural, case ignored) and size, the same orders as the desktop lists', () => {
    expect(paths(sortDeliverables(items, 'newest'))).toEqual(['Notes.md', 'bench', 'report-10.html', 'report-2.html']);
    expect(paths(sortDeliverables(items, 'oldest'))).toEqual(['report-2.html', 'report-10.html', 'bench', 'Notes.md']);
    expect(paths(sortDeliverables(items, 'name'))).toEqual(['bench', 'Notes.md', 'report-2.html', 'report-10.html']);
    expect(paths(sortDeliverables(items, 'name-desc'))).toEqual(['report-10.html', 'report-2.html', 'Notes.md', 'bench']);
    expect(paths(sortDeliverables(items, 'largest'))).toEqual(['bench', 'report-10.html', 'report-2.html', 'Notes.md']);
  });

  it('keeps the server’s order for ties and leaves its input alone', () => {
    const same = [item('b', '2026-11-01T00:00:00Z'), item('a', '2026-11-01T00:00:00Z')];
    expect(paths(sortDeliverables(same, 'newest'))).toEqual(['b', 'a']);
    expect(paths(same)).toEqual(['b', 'a']);
  });
});

describe('the sort row and its choices', () => {
  it('names the current order and stays while the user filters', () => {
    expect(sortRow('name')).toMatchObject({ label: '$(list-ordered) Sort: Name A→Z', alwaysShow: true });
    const choices = sortChoices('oldest');
    expect(choices.map((c) => c.sort)).toEqual(DELIVERABLE_SORTS.map((s) => s.value));
    expect(choices.filter((c) => c.label.startsWith('$(check)')).map((c) => c.sort)).toEqual(['oldest']);
  });

  it('remembers the sort per picker, newest first until one is chosen', async () => {
    const state = memory();
    expect(rememberedSort(state, 'recent')).toBe('newest');
    expect(rememberedSort(undefined, 'recent')).toBe('newest');
    await rememberSort(state, 'recent', 'name-desc');
    expect(rememberedSort(state, 'recent')).toBe('name-desc');
    expect(rememberedSort(state, 'session')).toBe('newest');
    expect(state.get('syndatis.deliverables.recent.sort')).toBe('name-desc');
    await state.update('syndatis.deliverables.session.sort', 'sideways');
    expect(rememberedSort(state, 'session')).toBe('newest');
  });
});

it('the project picker lists the sorted entries', () => {
  const recent = [
    { ...item('b.md', '2026-11-01T00:00:00Z'), isDir: false, href: '/b', url: '', directory: '/w', projectId: 'p', sessionId: 's' },
    { ...item('a', '2026-11-02T00:00:00Z'), isDir: true, href: '/a', url: '', directory: '/w', projectId: 'p', sessionId: 's' },
  ];
  expect(deliverableItems(sortDeliverables(recent, 'name')).map((i) => i.label)).toEqual(['$(folder) a', '$(file-media) b.md']);
});
