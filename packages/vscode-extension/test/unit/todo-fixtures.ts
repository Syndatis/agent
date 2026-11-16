import type { TodoElement, TodoNote, TodoSnapshot } from '../../src/api/todo-types';

const actor = { kind: 'agent' as const, id: 'a1', label: 'Coder' };

export function element(id: string, overrides: Partial<TodoElement> = {}): TodoElement {
  return {
    id,
    title: `Title ${id}`,
    status: 'planned',
    parent: null,
    position: 0,
    requires: [],
    notes: [],
    committed: true,
    origin: 'agent',
    createdBy: actor,
    createdAt: '2026-11-16T10:00:00.000Z',
    updatedAt: '2026-11-16T10:00:00.000Z',
    statusSince: '2026-11-16T10:00:00.000Z',
    ...overrides,
  };
}

export function note(id: string, text: string, at = '2026-11-16T12:05:00.000Z'): TodoNote {
  return { id, seq: 1, at, by: actor, kind: 'note', text };
}

export function snapshot(elements: TodoElement[], overrides: Partial<TodoSnapshot> = {}): TodoSnapshot {
  const open = elements.filter((e) => !['finished', 'cancelled', 'rejected'].includes(e.status)).length;
  return {
    list: 'session:s1',
    scope: 'session',
    ownerId: 's1',
    rev: 1,
    counts: { total: elements.length, open, finished: elements.length - open, blocked: 0 },
    elements,
    derived: {},
    ...overrides,
  };
}
