/**
 * `task-list` — retired. Its five tools (`task_list`, `task_add`,
 * `task_set_status`, `task_note`, `task_move`) are replaced by the TODO tools
 * (`todo_list`, `todo_add`, `todo_update`; services/todo).
 *
 * The plugin name and the tool names stay for one release, because an
 * installed persona is never overwritten: an installed Orchestrator still
 * lists `task-list` among its plugins and tells its model to call `task_add`.
 * Each old tool now answers with how to make the same call on the new tools,
 * and the old ability, `project:tasks`, gives a workflow state the TODO tools
 * instead of these.
 * It reads nothing and writes nothing: there are no adapters, so the TODO
 * store has one command path. Chats and persona subagents carry the TODO
 * tools whatever their plugin list says.
 *
 * An existing `<project>/.synagent/tasks.json` is left exactly as it is.
 */
import * as path from 'path';

import type { Tool, ToolParameter } from '../../../classes/LLMExecutor.js';
import type { NativePlugin } from '../../types.js';

/** Project-relative location of the old task file, which is kept and no longer read. */
export const TASKS_RELATIVE_PATH = path.join('.synagent', 'tasks.json');

export const LEGACY_TASK_TOOL_NAMES = ['task_list', 'task_add', 'task_set_status', 'task_note', 'task_move'] as const;
export type LegacyTaskToolName = (typeof LEGACY_TASK_TOOL_NAMES)[number];

const STATUS_MAP = 'pending → new, started → in_progress, done → finished, cancelled → cancelled, obsoleted → cancelled (say why in the note)';
const KEPT = `The old list in ${TASKS_RELATIVE_PATH} was not read or changed; it is kept as it is.`;

/** What to call instead of each retired tool, with a call the model can copy. */
export const LEGACY_TASK_GUIDANCE: Record<LegacyTaskToolName, { replacedBy: string; how: string; example: Record<string, unknown> }> = {
  task_list: {
    replacedBy: 'todo_list',
    how: 'Call todo_list. With no arguments it reads this session\'s TODO; `root` shows one subtree, `notes` is "none", "latest" or "all".',
    example: { notes: 'latest' },
  },
  task_add: {
    replacedBy: 'todo_add',
    how: 'Call todo_add with a receipt and flat `items`. `titles` becomes one item per title; `parent_id` becomes each item\'s `parent`: '
      + 'an existing element\'s title or id, or {"item": N} for an earlier item of the same call. Titles name the work, not a code such as "t3".',
    example: { receipt: 'plan-1', items: [{ title: 'Rewrite the parser' }, { title: 'Cover the parser with tests', parent: { item: 0 } }] },
  },
  task_set_status: {
    replacedBy: 'todo_update',
    how: `Call todo_update with a receipt and \`changes\`: [{ref, status, note}]. \`ref\` is the element's title or its td_ id, not a "t3" id. Statuses: ${STATUS_MAP}. `
      + 'A parent is finished only after its children are closed; `cascade` has no equivalent.',
    example: { receipt: 'status-1', changes: [{ ref: 'Cover the parser with tests', status: 'finished', note: 'What was done and how it was checked.' }] },
  },
  task_note: {
    replacedBy: 'todo_update',
    how: 'Call todo_update with a receipt and `changes`: [{ref, note}]. `ref` is the element\'s title or its td_ id. A change with only a note appends it.',
    example: { receipt: 'note-1', changes: [{ ref: 'Rewrite the parser', note: 'What was found, and what it changes.' }] },
  },
  task_move: {
    replacedBy: 'todo_update',
    how: 'Call todo_update with a receipt and `changes`: [{ref, parent, position}]. `parent` is a title or id, or null for the top level; `position` is the zero-based place among its siblings.',
    example: { receipt: 'move-1', changes: [{ ref: 'Cover the parser with tests', parent: null, position: 0 }] },
  },
};

/** The answer a retired tool gives: what replaces it, and that nothing was done. */
function legacyTaskGuidance(name: LegacyTaskToolName): string {
  const { replacedBy, how, example } = LEGACY_TASK_GUIDANCE[name];
  return JSON.stringify({
    ok: false,
    retired: name,
    replacedBy,
    error: `${name} is retired and did nothing. ${how} ${KEPT}`,
    example,
  });
}

// The old arguments, all optional: a call written for the old tool must reach
// the guidance instead of failing on its arguments first.
const LEGACY_PARAMETERS: Record<LegacyTaskToolName, ToolParameter[]> = {
  task_list: [
    { name: 'status', type: 'array', items: { type: 'string' }, description: 'Retired.', required: false },
    { name: 'root_id', type: 'string', description: 'Retired.', required: false },
    { name: 'notes', type: 'string', description: 'Retired.', required: false },
  ],
  task_add: [
    { name: 'titles', type: 'array', items: { type: 'string' }, description: 'Retired.', required: false },
    { name: 'parent_id', type: 'string', description: 'Retired.', required: false },
  ],
  task_set_status: [
    { name: 'id', type: 'string', description: 'Retired.', required: false },
    { name: 'status', type: 'string', description: 'Retired.', required: false },
    { name: 'note', type: 'string', description: 'Retired.', required: false },
    { name: 'cascade', type: 'boolean', description: 'Retired.', required: false },
  ],
  task_note: [
    { name: 'id', type: 'string', description: 'Retired.', required: false },
    { name: 'note', type: 'string', description: 'Retired.', required: false },
  ],
  task_move: [
    { name: 'id', type: 'string', description: 'Retired.', required: false },
    { name: 'parent_id', type: 'string', description: 'Retired.', required: false },
  ],
};

export function createTaskListPlugin(): NativePlugin {
  const tools: Tool[] = LEGACY_TASK_TOOL_NAMES.map((name) => ({
    name,
    readOnly: true,
    description: `Retired: use ${LEGACY_TASK_GUIDANCE[name].replacedBy}. Calling this changes nothing and answers with the equivalent ${LEGACY_TASK_GUIDANCE[name].replacedBy} call.`,
    parameters: LEGACY_PARAMETERS[name],
    executor: async (): Promise<string> => legacyTaskGuidance(name),
  }));

  return {
    name: 'task-list',
    version: '0.2.0',
    description:
      'Retired task list. Its tools (task_list, task_add, task_set_status, task_note, task_move) answer with the ' +
      'todo_list / todo_add / todo_update call that replaces them and change nothing.',
    // `project:tasks` now names the TODO tools alone (the todo plugin maps it).
    abilities: {},
    tools,
  };
}
