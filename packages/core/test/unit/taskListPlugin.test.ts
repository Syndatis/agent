import * as fs from 'fs';
import * as path from 'path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import {
  createTaskListPlugin,
  LEGACY_TASK_GUIDANCE,
  LEGACY_TASK_TOOL_NAMES,
  TASKS_RELATIVE_PATH,
} from '../../src/plugins/builtin/task-list/index.js';
import { createTodoPlugin, LEGACY_TASK_LIST_ABILITY } from '../../src/plugins/builtin/todo/index.js';
import { createTodoTools } from '../../src/services/todo/tools.js';

import { fixture } from './todoTestSupport.js';

/** What each old tool was called with: the arguments an installed prompt still sends. */
const OLD_CALLS: Record<string, Record<string, unknown>> = {
  task_list: { status: ['pending'], notes: 'all' },
  task_add: { titles: ['Plan the work', 'Do the work'], parent_id: 't1' },
  task_set_status: { id: 't3', status: 'done', note: 'finished', cascade: true },
  task_note: { id: 't3', note: 'half way' },
  task_move: { id: 't3', parent_id: '' },
};

describe('task-list plugin, retired', () => {
  let todo: Awaited<ReturnType<typeof fixture>>;
  beforeAll(async () => { todo = await fixture(); });
  afterAll(async () => { await todo.cleanup(); });

  test('keeps its name and its five tool names, and leaves its old ability to the TODO tools', () => {
    const plugin = createTaskListPlugin();
    expect(plugin.name).toBe('task-list');
    expect(plugin.tools.map((t) => t.name)).toEqual([...LEGACY_TASK_TOOL_NAMES]);
    expect(plugin.abilities[LEGACY_TASK_LIST_ABILITY]).toBeUndefined();
  });

  test('a call with the old arguments answers the replacement and writes nothing', async () => {
    const dir = fs.mkdtempSync(path.join(todo.directory, 'legacy-'));
    const file = path.join(dir, TASKS_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const before = JSON.stringify({ nextId: 4, tasks: [{ id: 't3', title: 'Old task', status: 'started', parent: null, notes: [] }] });
    fs.writeFileSync(file, before);
    const listing = () => fs.readdirSync(dir, { recursive: true }).map(String).sort();
    const entries = listing();
    for (const tool of createTaskListPlugin().tools) {
      const answer = JSON.parse(String(await runWithWorkingDirectory(dir, () => tool.executor(OLD_CALLS[tool.name]))));
      expect(answer.ok).toBe(false);
      expect(answer.retired).toBe(tool.name);
      expect(answer.replacedBy).toBe(LEGACY_TASK_GUIDANCE[tool.name as keyof typeof LEGACY_TASK_GUIDANCE].replacedBy);
      expect(answer.error).toContain(answer.replacedBy);
      expect(answer.error).toContain('did nothing');
      expect(answer.example).toBeTypeOf('object');
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(listing()).toEqual(entries);
  });

  test('works without a working directory, where the old tools threw', async () => {
    const answer = JSON.parse(String(await createTaskListPlugin().tools[1].executor({ titles: ['x'] })));
    expect(answer.replacedBy).toBe('todo_add');
  });

  test('every example is a call the replacement accepts', async () => {
    const tools = Object.fromEntries(createTodoTools(todo.store, { defaultList: 'session:legacy', writableLists: ['session:legacy'], requireBinding: false },
      { kind: 'agent', id: 'legacy', label: 'Orchestrator' }).map((t) => [t.name, t]));
    // In the order a plan runs: add, then status, note and move on what was added.
    for (const name of ['task_add', 'task_list', 'task_set_status', 'task_note', 'task_move'] as const) {
      const { replacedBy, example } = LEGACY_TASK_GUIDANCE[name];
      const result = JSON.parse(String(await tools[replacedBy].executor(example)));
      expect(result, `${name} → ${replacedBy}`).toMatchObject({ ok: true });
    }
  });

  test('the old ability also names the TODO tools, for one release', () => {
    const plugin = createTodoPlugin();
    expect(plugin.tools.map((t) => t.name)).toEqual(['todo_list', 'todo_add', 'todo_update']);
    expect(plugin.abilities[LEGACY_TASK_LIST_ABILITY]).toEqual(['todo_list', 'todo_add', 'todo_update']);
    expect(plugin.abilities['todo:read']).toEqual(['todo_list']);
    expect(plugin.abilities['todo:write']).toEqual(['todo_add', 'todo_update']);
  });
});
