/**
 * The TODO tree every client draws: elements under their parents in the
 * server's order, blockers by title, and folded notes described.
 */
import { describe, expect, it } from 'vitest';

import { buildTodoTree, notesFoldLabel, pathTo, statusLabel, todoCallList, todoTitlesByList, type TodoTreeElement } from '../../src/index.js';

const el = (id: string, over: Partial<TodoTreeElement & { extra: string }> = {}) => ({
  id, title: `T ${id}`, parent: null, position: 0, createdAt: '2026-01-01T00:00:00Z', status: 'planned', extra: id, ...over,
});

describe('buildTodoTree', () => {
  it('nests by parent, orders by position, names blockers by title, keeps the caller’s element type', () => {
    const tree = buildTodoTree({
      elements: [el('b', { position: 1 }), el('a'), el('c', { parent: 'a', status: 'finished' }), el('d', { parent: 'missing' })],
      derived: { b: { blockers: ['a', 'elsewhere'] } },
    });
    expect(tree.map((n) => n.element.id)).toEqual(['a', 'd', 'b']);
    expect(tree[0].children[0]).toMatchObject({ closed: true, element: { extra: 'c' } });
    expect(tree[0].descendants).toBe(1);
    expect(tree[2].blockedBy).toEqual(['T a', 'an element outside this list']);
    expect(pathTo(tree, 'c')).toEqual(['a']);
  });
});

describe('labels', () => {
  it('words statuses, folded notes and the list a call named', () => {
    expect(statusLabel('in_progress')).toBe('in progress');
    expect(notesFoldLabel([], false)).toBeNull();
    expect(notesFoldLabel([{ at: 'not a date' }, { at: 'x' }], true)).toBe('Details and 2 notes');
    expect(todoCallList({ arguments: { list: 'task:p:t' } })).toBe('task:p:t');
    const titleOf = todoTitlesByList([{ list: 'session:s', elements: [el('a')] }], 'session:s');
    expect(titleOf('a')).toBe('T a');
    expect(titleOf('a', 'task:p:t')).toBeUndefined();
  });
});
