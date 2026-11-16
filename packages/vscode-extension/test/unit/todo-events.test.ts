import { describe, expect, it } from 'vitest';

import { todoCallFinished } from '../../src/todo/todo-events';

describe('todoCallFinished', () => {
  it('is true when the result of a TODO call seen earlier arrives, by id alone', () => {
    const pending = new Set<string>();
    expect(todoCallFinished(pending, { type: 'tool_call', data: { id: 'c1', name: 'todo_update', arguments: {} } })).toBe(false);
    expect(pending.has('c1')).toBe(true);
    expect(todoCallFinished(pending, { type: 'tool_result', data: { id: 'c1', result: 'ok' } })).toBe(true);
    expect(pending.size).toBe(0);
  });

  it('ignores calls of other tools', () => {
    const pending = new Set<string>();
    todoCallFinished(pending, { type: 'subagent_tool_call', data: { id: 'c2', name: 'fs_read', arguments: {} } });
    expect(todoCallFinished(pending, { type: 'subagent_tool_result', data: { id: 'c2', result: 'x' } })).toBe(false);
  });

  it('reads a result whose call the replay left out by its tool name', () => {
    expect(todoCallFinished(new Set(), { type: 'tool_result', data: { id: 'c3', name: 'todo_add', result: {} } })).toBe(true);
  });
});
