import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { describe, expect, test } from 'vitest';

import { runWithWorkingDirectory } from '../../src/lib/working-directory.js';
import {
  createTaskListPlugin,
  readTasks,
  TASKS_RELATIVE_PATH,
  TASK_STATUSES,
} from '../../src/plugins/builtin/task-list/index.js';

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-'));
}

function tools() {
  const plugin = createTaskListPlugin();
  const byName = Object.fromEntries(plugin.tools.map((t) => [t.name, t]));
  return { plugin, byName };
}

/** Pull the ids out of a task_add result line ("Added 2 task(s): t1 — a; t2 — b"). */
function idsIn(result: string): string[] {
  return [...result.matchAll(/\bt(\d+)\b/g)].map((m) => `t${m[1]}`);
}

describe('task-list plugin', () => {
  test('declares the project:tasks ability over all five tools', () => {
    const { plugin } = tools();
    expect(plugin.abilities['project:tasks'].sort()).toEqual([
      'task_add',
      'task_list',
      'task_move',
      'task_note',
      'task_set_status',
    ]);
  });

  test('refuses to run without an explicit project directory', async () => {
    // Falling back to process.cwd() would write the plan into the SERVER's
    // directory, which is the whole reason project-scoped state is gated.
    const { byName } = tools();
    await expect(byName.task_add.executor({ titles: ['x'] })).rejects.toThrow(
      /requires a project directory/,
    );
  });

  test('adds tasks and persists them to .synagent/tasks.json', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      const added = (await byName.task_add.executor({
        titles: ['Design the schema', 'Write the migration'],
      })) as string;
      expect(idsIn(added)).toEqual(['t1', 't2']);
    });

    expect(fs.existsSync(path.join(dir, TASKS_RELATIVE_PATH))).toBe(true);
    const file = readTasks(dir);
    expect(file.tasks.map((t) => t.title)).toEqual(['Design the schema', 'Write the migration']);
    expect(file.tasks.every((t) => t.status === 'pending')).toBe(true);
    expect(file.tasks.every((t) => t.parent === null)).toBe(true);
  });

  test('tolerates a bare string where the schema asks for an array', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: 'Just the one' });
    });
    expect(readTasks(dir).tasks.map((t) => t.title)).toEqual(['Just the one']);
  });

  test('nests subtasks under a parent and renders them indented', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    const rendered = await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['Ship the feature'] });
      // Siblings take the next two ids, so Backend is t2 and Frontend t3.
      await byName.task_add.executor({ titles: ['Backend', 'Frontend'], parent_id: 't1' });
      await byName.task_add.executor({ titles: ['Routes'], parent_id: 't2' });
      return (await byName.task_list.executor({})) as string;
    });

    // Depth-first: a subtree is rendered before the next sibling.
    const lines = rendered.split('\n');
    expect(lines[0]).toMatch(/^\[t1\] .*Ship the feature/);
    expect(lines[1]).toMatch(/^ {2}\[t2\] .*Backend/);
    expect(lines[2]).toMatch(/^ {4}\[t4\] .*Routes/);
    expect(lines[3]).toMatch(/^ {2}\[t3\] .*Frontend/);
  });

  test('rejects an unknown parent id with the ids that do exist', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['Real task'] });
      await expect(
        byName.task_add.executor({ titles: ['Orphan'], parent_id: 't99' }),
      ).rejects.toThrow(/No task with id "t99".*t1/s);
    });
  });

  test('moves a task through every status', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['A'] });
      for (const status of TASK_STATUSES) {
        await byName.task_set_status.executor({ id: 't1', status });
        expect(readTasks(dir).tasks[0].status).toBe(status);
      }
    });
  });

  test('rejects an invalid status and names the valid ones', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['A'] });
      await expect(
        byName.task_set_status.executor({ id: 't1', status: 'in-progress' }),
      ).rejects.toThrow(/Invalid status.*pending, started, cancelled, obsoleted, done/);
    });
  });

  test('accepts a status regardless of case', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['A'] });
      await byName.task_set_status.executor({ id: 't1', status: 'DONE' });
    });
    expect(readTasks(dir).tasks[0].status).toBe('done');
  });

  test('records append-only, timestamped notes', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['Investigate the flake'] });
      await byName.task_note.executor({ id: 't1', note: 'Reproduced on the 3rd run' });
      await byName.task_set_status.executor({
        id: 't1',
        status: 'done',
        note: 'Race in the fixture teardown',
      });
    });

    const notes = readTasks(dir).tasks[0].notes;
    expect(notes.map((n) => n.text)).toEqual([
      'Reproduced on the 3rd run',
      'Race in the fixture teardown',
    ]);
    expect(notes.every((n) => !Number.isNaN(Date.parse(n.at)))).toBe(true);
  });

  test('cascades a status to the whole subtree on request', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['Root'] });
      await byName.task_add.executor({ titles: ['Child'], parent_id: 't1' });
      await byName.task_add.executor({ titles: ['Grandchild'], parent_id: 't2' });
      await byName.task_set_status.executor({
        id: 't1',
        status: 'obsoleted',
        note: 'Approach superseded',
        cascade: true,
      });
    });
    expect(readTasks(dir).tasks.map((t) => t.status)).toEqual([
      'obsoleted',
      'obsoleted',
      'obsoleted',
    ]);
  });

  test('leaves descendants alone when cascade is not requested', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['Root'] });
      await byName.task_add.executor({ titles: ['Child'], parent_id: 't1' });
      await byName.task_set_status.executor({ id: 't1', status: 'done' });
    });
    expect(readTasks(dir).tasks.map((t) => t.status)).toEqual(['done', 'pending']);
  });

  test('filters by status but keeps ancestors for context', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    const rendered = await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['Epic'] });
      await byName.task_add.executor({ titles: ['Doing it', 'Not yet'], parent_id: 't1' });
      await byName.task_set_status.executor({ id: 't2', status: 'started' });
      return (await byName.task_list.executor({ status: ['started'] })) as string;
    });

    // The parent is shown so the started task keeps its place in the plan,
    // but the unrelated sibling is filtered out.
    expect(rendered).toContain('Epic');
    expect(rendered).toContain('Doing it');
    expect(rendered).not.toContain('Not yet');
  });

  test('scopes the view to a subtree with root_id', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    const rendered = await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['Branch A', 'Branch B'] });
      await byName.task_add.executor({ titles: ['Leaf of A'], parent_id: 't1' });
      return (await byName.task_list.executor({ root_id: 't1' })) as string;
    });
    expect(rendered).toContain('Leaf of A');
    expect(rendered).not.toContain('Branch B');
  });

  test('shows only the latest note by default, all on request', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    const { latest, all, none } = await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['A'] });
      await byName.task_note.executor({ id: 't1', note: 'first note' });
      await byName.task_note.executor({ id: 't1', note: 'second note' });
      return {
        latest: (await byName.task_list.executor({})) as string,
        all: (await byName.task_list.executor({ notes: 'all' })) as string,
        none: (await byName.task_list.executor({ notes: 'none' })) as string,
      };
    });

    expect(latest).not.toContain('first note');
    expect(latest).toContain('second note');
    expect(all).toContain('first note');
    expect(all).toContain('second note');
    expect(none).not.toContain('second note');
  });

  test('re-parents a task without losing its notes', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['Old home', 'New home'] });
      await byName.task_add.executor({ titles: ['Wanderer'], parent_id: 't1' });
      await byName.task_note.executor({ id: 't3', note: 'history worth keeping' });
      await byName.task_move.executor({ id: 't3', parent_id: 't2' });
    });

    const moved = readTasks(dir).tasks.find((t) => t.id === 't3')!;
    expect(moved.parent).toBe('t2');
    expect(moved.notes.map((n) => n.text)).toEqual(['history worth keeping']);
  });

  test('moves a task to the top level when no parent is given', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['Parent'] });
      await byName.task_add.executor({ titles: ['Child'], parent_id: 't1' });
      await byName.task_move.executor({ id: 't2' });
    });
    expect(readTasks(dir).tasks.find((t) => t.id === 't2')!.parent).toBeNull();
  });

  test('refuses a move that would create a cycle', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['Root'] });
      await byName.task_add.executor({ titles: ['Child'], parent_id: 't1' });
      await byName.task_add.executor({ titles: ['Grandchild'], parent_id: 't2' });
      // Root under its own grandchild would detach the whole branch.
      await expect(byName.task_move.executor({ id: 't1', parent_id: 't3' })).rejects.toThrow(
        /cycle/,
      );
      await expect(byName.task_move.executor({ id: 't1', parent_id: 't1' })).rejects.toThrow(
        /cycle/,
      );
    });
  });

  test('survives a corrupt task file rather than losing the tool', async () => {
    const dir = tmpProject();
    fs.mkdirSync(path.join(dir, '.synagent'), { recursive: true });
    fs.writeFileSync(path.join(dir, TASKS_RELATIVE_PATH), '{ not json at all', 'utf8');

    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      const listed = (await byName.task_list.executor({})) as string;
      expect(listed).toContain('no tasks yet');
      await byName.task_add.executor({ titles: ['Starting over'] });
    });
    expect(readTasks(dir).tasks.map((t) => t.title)).toEqual(['Starting over']);
  });

  test('never reuses an id, even if the counter is lost', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['A', 'B', 'C'] });
    });

    // Simulate a hand-edited file whose counter has regressed.
    const file = readTasks(dir);
    fs.writeFileSync(
      path.join(dir, TASKS_RELATIVE_PATH),
      JSON.stringify({ ...file, nextId: 1 }),
      'utf8',
    );

    await runWithWorkingDirectory(dir, async () => {
      const added = (await byName.task_add.executor({ titles: ['D'] })) as string;
      expect(added).toContain('t4');
    });
    const ids = readTasks(dir).tasks.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('reports progress counts alongside the tree', async () => {
    const dir = tmpProject();
    const { byName } = tools();
    const rendered = await runWithWorkingDirectory(dir, async () => {
      await byName.task_add.executor({ titles: ['A', 'B', 'C'] });
      await byName.task_set_status.executor({ id: 't1', status: 'done' });
      await byName.task_set_status.executor({ id: 't2', status: 'cancelled' });
      return (await byName.task_list.executor({})) as string;
    });
    // cancelled counts as closed, not as done.
    expect(rendered).toContain('3 task(s): 1 done, 1 open.');
  });
});
