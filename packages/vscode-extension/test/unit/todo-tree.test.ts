import { describe, expect, it } from 'vitest';

import { buildTodoTree, notesFoldLabel, pathTo, statusLabel, todoCallList, todoTitlesByList } from '../../src/todo/todo-tree';

import { element, note, snapshot } from './todo-fixtures';

describe('buildTodoTree', () => {
  it('nests children under their parent, in the server order', () => {
    const tree = buildTodoTree(
      snapshot([
        element('b', { position: 2 }),
        element('a', { position: 1 }),
        element('a2', { parent: 'a', position: 2 }),
        element('a1', { parent: 'a', position: 1 }),
      ]),
    );
    expect(tree.map((n) => n.element.id)).toEqual(['a', 'b']);
    expect(tree[0].children.map((n) => n.element.id)).toEqual(['a1', 'a2']);
    expect(tree[0].descendants).toBe(2);
  });

  it('shows an element whose parent is not in the list at the top', () => {
    const tree = buildTodoTree(snapshot([element('orphan', { parent: 'gone' })]));
    expect(tree.map((n) => n.element.id)).toEqual(['orphan']);
  });

  it('names blockers by their title in the same list, never by id', () => {
    const tree = buildTodoTree(
      snapshot([element('a', { title: 'Write the parser' }), element('b')], {
        derived: { b: { blocked: true, blockers: ['a', 'elsewhere'] } },
      }),
    );
    expect(tree[1].blockedBy).toEqual(['Write the parser', 'an element outside this list']);
  });

  it('marks finished, cancelled and rejected elements closed', () => {
    const tree = buildTodoTree(snapshot([element('a', { status: 'finished' }), element('b', { status: 'in_progress' })]));
    expect(tree.map((n) => n.closed)).toEqual([true, false]);
    expect(statusLabel('in_progress')).toBe('in progress');
  });

  it('finds the path down to a focus element', () => {
    const tree = buildTodoTree(snapshot([element('a'), element('b', { parent: 'a' }), element('c', { parent: 'b' })]));
    expect(pathTo(tree, 'c')).toEqual(['a', 'b']);
    expect(pathTo(tree, undefined)).toEqual([]);
  });
});

describe('notesFoldLabel', () => {
  const now = new Date('2026-11-16T18:00:00.000Z');

  it('is null when there is nothing to fold', () => {
    expect(notesFoldLabel([], false, now)).toBeNull();
  });

  it('says Details for details alone, and counts notes with the latest time', () => {
    expect(notesFoldLabel([], true, now)).toBe('Details');
    const label = notesFoldLabel([note('n1', 'one'), note('n2', 'two')], true, now);
    expect(label).toMatch(/^Details and 2 notes, latest /);
    expect(notesFoldLabel([note('n1', 'one')], false, now)).toMatch(/^1 note, latest /);
  });
});

describe('todoTitlesByList', () => {
  it('looks a title up only in the list the call named, the session’s by default', () => {
    const own = snapshot([element('a', { title: 'Own' })]);
    const task = snapshot([element('a', { title: 'Task one' })], { list: 'task:p:t' });
    const titleOf = todoTitlesByList([own, task], own.list);
    expect(titleOf('a')).toBe('Own');
    expect(titleOf('a', 'task:p:t')).toBe('Task one');
    expect(titleOf('a', 'project:p')).toBeUndefined();
    expect(todoCallList({ list: 'task:p:t' })).toBe('task:p:t');
    expect(todoCallList({ arguments: { list: 'project:p' } })).toBe('project:p');
  });
});
