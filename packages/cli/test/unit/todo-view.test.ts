import type { TodoElement, TodoSnapshot } from '@syndatis-agent/api-client';
import { buildTodoTree } from '@syndatis-agent/session-view';
import chalk from 'chalk';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import {
  foldedNotesLabel,
  formatTodo,
  loadTodoScope,
  parseTodoScope,
  todoCountsLine,
} from '../../src/lib/todo-view';

beforeAll(() => {
  chalk.level = 0;
});

const actor = { kind: 'agent' as const, id: 'sess_a', label: 'Claude Code' };

function element(id: string, title: string, extra: Partial<TodoElement> = {}): TodoElement {
  return {
    id,
    title,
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
    ...extra,
  };
}

function snapshot(elements: TodoElement[], extra: Partial<TodoSnapshot> = {}): TodoSnapshot {
  return {
    list: 'session:sess_a',
    scope: 'session',
    ownerId: 'sess_a',
    rev: 3,
    counts: { total: elements.length, open: elements.length, finished: 0, blocked: 0 },
    elements,
    derived: {},
    ...extra,
  };
}

const note = (seq: number, at: string, text: string) => ({
  id: `n${seq}`,
  seq,
  at,
  by: actor,
  kind: 'note' as const,
  text,
});

describe('buildTodoTree', () => {
  it('nests children in position order and treats an unknown parent as a root', () => {
    const nodes = buildTodoTree(
      snapshot([
        element('b', 'Second', { position: 1 }),
        element('a', 'First', { position: 0 }),
        element('a2', 'Child', { parent: 'a' }),
        element('orphan', 'Orphan', { parent: 'td_gone', position: 2 }),
      ]),
    );
    expect(nodes.map((n) => n.element.title)).toEqual(['First', 'Second', 'Orphan']);
    expect(nodes[0].children.map((n) => n.element.title)).toEqual(['Child']);
    expect(nodes[0].descendants).toBe(1);
  });

  it('names blockers by title, and one outside the list as such', () => {
    const nodes = buildTodoTree(
      snapshot([element('a', 'Build'), element('b', 'Test', { position: 1 })], {
        derived: { b: { blocked: true, blockers: ['a', 'td_elsewhere'] } },
      }),
    );
    expect(nodes[1].blockedBy).toEqual(['Build', 'an element outside this list']);
  });
});

describe('foldedNotesLabel', () => {
  const now = new Date('2026-11-16T15:00:00.000Z');

  it('counts notes and says when the latest was written', () => {
    const label = foldedNotesLabel(
      element('a', 'A', { notes: [note(1, '2026-11-16T10:00:00.000Z', 'x'), note(2, '2026-11-16T11:00:00.000Z', 'y')] }),
      now,
    );
    expect(label).toMatch(/^2 notes, latest \d\d:\d\d$/);
  });

  it('mentions details, and is null with nothing to unfold', () => {
    expect(foldedNotesLabel(element('a', 'A', { details: 'why' }), now)).toBe('details');
    expect(foldedNotesLabel(element('a', 'A', { doneWhen: 'tests pass', notes: [note(1, '2026-11-16T10:00:00.000Z', 'x')] }), now))
      .toMatch(/^details and 1 note, latest/);
    expect(foldedNotesLabel(element('a', 'A'), now)).toBeNull();
  });
});

describe('formatTodo', () => {
  const list = snapshot(
    [
      element('a', 'Ship the CLI', {
        status: 'in_progress',
        owner: actor,
        details: 'All of it',
        doneWhen: 'Tests pass',
        notes: [note(1, '2026-11-16T10:00:00.000Z', 'started'), note(2, '2026-11-16T11:00:00.000Z', 'halfway')],
      }),
      element('b', 'Closed parent', { status: 'finished', position: 1, outcome: 'Done and dusted' }),
      element('b1', 'Hidden child', { parent: 'b' }),
    ],
    {
      counts: { total: 3, open: 2, finished: 1, blocked: 0 },
      scopes: [
        { scope: 'session', list: 'session:sess_a', rev: 3, open: 2, total: 3 },
        { scope: 'task', list: 'task:p:t', name: 'Default', rev: 0, open: 0, total: 0 },
        { scope: 'project', list: 'project:p', name: 'Agent', rev: 4, open: 2, total: 5 },
      ],
    },
  );

  it('folds notes by default and says how many there are', () => {
    const text = formatTodo(list, { howToShow: (s) => `/todo ${s}` });
    expect(text).toContain("TODO · this session's list · 2 open of 3");
    // The latest note's time, with its date once that day has passed (the fixture's notes are dated).
    expect(text).toMatch(/Ship the CLI {2}\(details and 2 notes, latest (\d{1,2} \w{3}, )?\d\d:\d\d\)/);
    expect(text).toContain('worked on by Claude Code');
    expect(text).not.toContain('halfway');
    expect(text).not.toContain('All of it');
  });

  it('prints details, done-when and every note with --notes', () => {
    const text = formatTodo(list, { notes: true });
    expect(text).toContain('details: All of it');
    expect(text).toContain('done when: Tests pass');
    expect(text).toContain('Claude Code: started');
    expect(text).toContain('Claude Code: halfway');
  });

  it("folds a closed element's children unless --all", () => {
    expect(formatTodo(list)).toContain('Closed parent  (1 folded)');
    expect(formatTodo(list)).not.toContain('Hidden child');
    expect(formatTodo(list, { all: true })).toContain('Hidden child');
    expect(formatTodo(list)).toContain('outcome: Done and dusted');
  });

  it("unfolds the way to the session's assignment", () => {
    const text = formatTodo({ ...list, focus: 'b1' });
    expect(text).toContain('Hidden child');
    expect(text).toContain("this session's assignment");
  });

  it('points at the other lists the session can look at', () => {
    const text = formatTodo(list, { howToShow: (s) => `/todo ${s}` });
    expect(text).toContain('the list of the task Default (nothing on it): /todo task');
    expect(text).toContain('the list of the project Agent (2 open of 5): /todo project');
  });

  it('notes the archived task list kept before the TODO', () => {
    const text = formatTodo({ ...list, legacyTasks: { path: '/w/.synagent/tasks.json', entries: 35 } });
    expect(text).toContain('(35 entries) is archived, unchanged, at /w/.synagent/tasks.json');
  });
});

describe('loadTodoScope', () => {
  it("reads a wider list by the address the session's snapshot names", async () => {
    const own = snapshot([], {
      scopes: [
        { scope: 'session', list: 'session:sess_a', rev: 1, open: 0, total: 0 },
        { scope: 'task', list: 'task:proj:alpha', name: 'Alpha', rev: 2, open: 1, total: 1 },
      ],
    });
    const wider = snapshot([element('x', 'X')], { list: 'task:proj:alpha', scope: 'task' });
    const client = { getTodoSnapshot: vi.fn(async () => own), getTodoList: vi.fn(async () => wider) };
    const { snapshot: loaded } = await loadTodoScope(client, 'sess_a', 'task');
    expect(client.getTodoList).toHaveBeenCalledWith('task:proj:alpha');
    expect(loaded).toBe(wider);
    await expect(loadTodoScope(client, 'sess_a', 'project')).rejects.toThrow('no project list');
  });
});

describe('small helpers', () => {
  it('parses scope words and counts', () => {
    expect(parseTodoScope('T')).toBe('task');
    expect(parseTodoScope('project')).toBe('project');
    expect(parseTodoScope('nope')).toBeUndefined();
    expect(todoCountsLine({ counts: { total: 0, open: 0, finished: 0, blocked: 0 } })).toBe('empty');
    expect(todoCountsLine({ counts: { total: 5, open: 2, finished: 3, blocked: 1 } })).toBe('2 open of 5 · 1 blocked');
  });
});
