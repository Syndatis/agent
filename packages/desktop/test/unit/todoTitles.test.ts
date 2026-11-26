/**
 * Titles for tool-call labels when more than one TODO list is loaded: an id
 * is looked up in the list the call was about, and in no other.
 */
import { todoCallList, todoTitlesByList } from '@syndatis-agent/session-view';
import { describe, expect, it } from 'vitest';


import { element, PROJECT_LIST, snapshot, TASK_LIST, todoId } from './todoFixtures';

const own = snapshot([element(1, 'Rewrite the parser')]);
const task = snapshot([element(10, 'Ship the scope selector')], { list: TASK_LIST });

describe('todoTitlesByList', () => {
  const titleOf = todoTitlesByList([own, task], own.list);

  it('looks an id up in the session\'s list when the call named none', () => {
    expect(titleOf(todoId(1))).toBe('Rewrite the parser');
    // The task's list is loaded and holds this id. A call on the session's list does not get its title.
    expect(titleOf(todoId(10))).toBeUndefined();
  });

  it('looks an id up in the list the call named, and only there', () => {
    expect(titleOf(todoId(10), TASK_LIST)).toBe('Ship the scope selector');
    expect(titleOf(todoId(1), TASK_LIST)).toBeUndefined();
    expect(titleOf(todoId(1), own.list)).toBe('Rewrite the parser');
  });

  it('answers nothing for a list that is not loaded, or when no list is known', () => {
    expect(titleOf(todoId(1), PROJECT_LIST)).toBeUndefined();
    expect(todoTitlesByList([own], own.list)(todoId(10), TASK_LIST)).toBeUndefined();
    expect(todoTitlesByList([undefined, task], undefined)(todoId(10))).toBeUndefined();
  });
});

describe('todoCallList', () => {
  it('reads the list a call named, through each door', () => {
    // A chat, and Claude Code over the bridge: the tool's own arguments.
    expect(todoCallList({ list: TASK_LIST, receipt: 'r', changes: [] })).toBe(TASK_LIST);
    // Codex: an mcp_tool_call item with the arguments one level down.
    expect(todoCallList({ server: 'syndatis_knowledge', tool: 'todo_update', arguments: { list: PROJECT_LIST, receipt: 'r' } })).toBe(PROJECT_LIST);
  });

  it('answers nothing when the call named no list, which means the session\'s own', () => {
    expect(todoCallList({ receipt: 'r', items: [] })).toBeUndefined();
    expect(todoCallList({ tool: 'todo_add', arguments: { receipt: 'r' } })).toBeUndefined();
    expect(todoCallList({ list: '' })).toBeUndefined();
    expect(todoCallList(undefined)).toBeUndefined();
    expect(todoCallList('task:a:b')).toBeUndefined();
  });
});
