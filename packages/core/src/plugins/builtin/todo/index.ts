/**
 * Native plugin: the TODO tree (`todo_list`, `todo_add`, `todo_update`).
 *
 * The tools are the hosted ones (services/todo/host): they act for whatever
 * run the host has named, so a workflow state that asks for them by ability
 * writes its launcher's list as its launcher, and a state with no run behind
 * it is refused. Chats and persona subagents get the same tools without
 * loading this plugin.
 *
 * `project:tasks`, the old task list's ability, names them too for one
 * release, so a workflow definition written against it still gets a list.
 */
import { createHostedTodoTools } from '../../../services/todo/host.js';
import type { NativePlugin } from '../../types.js';

export const TODO_READ_ABILITY = 'todo:read';
export const TODO_WRITE_ABILITY = 'todo:write';
/** The ability of the plugin these tools replace; an alias until the next release. */
export const LEGACY_TASK_LIST_ABILITY = 'project:tasks';

export function createTodoPlugin(): NativePlugin {
  return {
    name: 'todo',
    version: '0.1.0',
    description:
      'The TODO tree shared by chats, persona subagents and external coding agents: elements with eight statuses, ' +
      'prerequisites and append-only notes. Tools: todo_list, todo_add, todo_update.',
    abilities: {
      [TODO_READ_ABILITY]: ['todo_list'],
      [TODO_WRITE_ABILITY]: ['todo_add', 'todo_update'],
      [LEGACY_TASK_LIST_ABILITY]: ['todo_list', 'todo_add', 'todo_update'],
    },
    tools: createHostedTodoTools(),
  };
}
