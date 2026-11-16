/**
 * The startup sweep of proposal D12: which TODO lists on file have lost
 * their owner. It reports, to the log and to the health routes, and removes
 * nothing: removal stays with the deletion of the owner and with the
 * explicit purge of detached lists.
 *
 * `/api/health` is unauthenticated, so it carries numbers only; the list
 * addresses (which name sessions and projects) are behind authentication at
 * `/api/todos/health`.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { getWorkspaceRegistry } from '@syndatis-agent/core/services';
import {
  applyHostTodoCommands, createHostedTodoTools, DELEGATE_OPERATIONS, runWithTodoRun,
  type TodoRun,
} from '@syndatis-agent/core/services/todo/index';

import { todoHealth } from '../../src/routes/healthRoutes.js';
import { sessionTodoRun, TodoService } from '../../src/services/TodoService.js';
import type { ChatSession } from '../../src/sessions/ChatSession.js';

import { SCRATCH, TodoFixture } from './todoFixture.js';

let fx: TodoFixture;
const hosted = Object.fromEntries(createHostedTodoTools().map((tool) => [tool.name, tool]));
const call = async (run: TodoRun, tool: 'todo_list' | 'todo_add' | 'todo_update', args: Record<string, unknown>): Promise<any> =>
  JSON.parse(String(await runWithTodoRun(run, () => hosted[tool].executor(args))));
const chatRun = (id: string): TodoRun => (fx.manager.getSession(id) as ChatSession).todoRun()!;
const bind = (list: string, runId: string, ref: string): Promise<any> =>
  applyHostTodoCommands({ defaultList: list, writableLists: [list], requireBinding: false }, { kind: 'system', id: 'test', label: 'Test' },
    { list, receipt: `bind:${runId}`, items: [{ type: 'bind', runId, ref, ops: DELEGATE_OPERATIONS }] });
const restoreStoredSessions = (): void =>
  fx.todos.setStoredSessions((ids) => (fx.manager as unknown as { existingSessionIds(ids: string[]): Promise<string[]> }).existingSessionIds(ids));

beforeAll(async () => {
  fx = await new TodoFixture('orphan-sweep', join(dirname(SCRATCH), 'todo-final')).start();
}, 60_000);
afterAll(async () => { await fx.stop(); }, 60_000);
afterEach(() => { expect(fx.model.unanswered).toEqual([]); });

describe('the startup sweep', () => {
  test('reports the lists whose owner is gone, to the log and the health routes, and removes none of them', async () => {
    const registry = getWorkspaceRegistry();
    // An owner each: a chat with a list, a project with a list.
    const kept = await fx.chat('FIXTURE-CHAT-SWEEP');
    expect(await call(chatRun(kept), 'todo_add', { receipt: 'k1', items: [{ title: 'Owned' }] })).toMatchObject({ ok: true });
    expect(registry.createProject({ name: 'Owned project' }).id).toBe('owned-project');
    expect(await call(sessionTodoRun('writer', 'Chat', { projectId: 'owned-project' }), 'todo_add', { list: 'project:owned-project', receipt: 'k2', items: [{ title: 'Shared' }] })).toMatchObject({ ok: true });
    // Lists nobody owns: a session the server never had, a project and a task that are not in the registry.
    const stray = sessionTodoRun('never-stored', 'Chat');
    expect(await call(stray, 'todo_add', { receipt: 'o1', items: [{ title: 'Left behind' }] })).toMatchObject({ ok: true });
    for (const list of ['project:long-gone', 'task:long-gone:default']) {
      expect(await applyHostTodoCommands({ defaultList: list, writableLists: [list], requireBinding: false }, { kind: 'system', id: 'test', label: 'Test' },
        { list, receipt: 'o2', items: [{ type: 'add', title: 'Left behind' }] })).toMatchObject({ ok: true });
    }
    // A list kept on purpose: its chat was deleted while a live run was bound into it.
    const gone = await fx.chat('FIXTURE-CHAT-SWEEP-GONE');
    const goneList = `session:${gone}`;
    expect(await call(chatRun(gone), 'todo_add', { receipt: 'g1', items: [{ title: 'Held' }] })).toMatchObject({ ok: true });
    expect(await bind(goneList, 'exec-still-stored', 'Held')).toMatchObject({ ok: true });
    fx.todos.setStoredSessions(() => ['exec-still-stored']);
    try { expect(await fx.manager.deleteSession(gone)).toBe(true); } finally { restoreStoredSessions(); }
    expect(fx.todos.detachedLists().map((d) => d.list)).toEqual([goneList]);

    const before = Object.fromEntries(await Promise.all([`session:${kept}`, 'project:owned-project', 'session:never-stored', 'project:long-gone', 'task:long-gone:default', goneList]
      .map(async (list) => [list, await fx.snapshot(list)] as const)));

    // Nothing is known of a sweep before one has run.
    await fx.restart();
    expect(fx.todos.orphanReport()).toBeUndefined();
    expect(todoHealth(fx.todos)).toBeUndefined();
    expect((await fx.get('/api/todos/health')).body).toMatchObject({ swept: false, orphans: [] });

    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let report;
    try {
      report = await fx.todos.sweepOrphans();
      // To the log: how many, which, and that nothing was removed.
      const line = warned.mock.calls.map((args) => String(args[0])).find((text) => text.includes('have lost their owner'))!;
      expect(line).toMatch(/^\[TodoService\] 4 of 6 TODO list\(s\) on file have lost their owner; nothing was removed: /);
      for (const list of ['session:never-stored', 'project:long-gone', 'task:long-gone:default', goneList]) expect(line).toContain(list);
      expect(line).toContain(`${goneList} (session gone; kept for exec-still-stored)`);
    } finally { warned.mockRestore(); }

    const byList = (a: { list: string }, b: { list: string }) => a.list.localeCompare(b.list);
    const expected = [
      { list: 'project:long-gone', scope: 'project', missing: 'project', detached: false },
      { list: 'session:never-stored', scope: 'session', missing: 'session', detached: false },
      { list: goneList, scope: 'session', missing: 'session', detached: true, neededBy: ['exec-still-stored'] },
      { list: 'task:long-gone:default', scope: 'task', missing: 'task', detached: false },
    ].sort(byList);
    expect([...report.orphans].sort(byList)).toEqual(expected);
    expect(report.error).toBeUndefined();
    expect(report.orphans.map((o) => o.list)).not.toContain(`session:${kept}`);
    expect(report.orphans.map((o) => o.list)).not.toContain('project:owned-project');

    // The health probe (unauthenticated) carries numbers and no address.
    const probe = todoHealth(fx.todos)!;
    expect(probe).toEqual({ sweptAt: report.at, lists: report.lists, orphans: 4, detached: 1 });
    expect(JSON.stringify(probe)).not.toMatch(/session:|project:|task:/);
    // The authenticated route names them.
    const detail = (await fx.get('/api/todos/health')).body;
    expect(detail).toMatchObject({ swept: true, sweptAt: report.at, lists: report.lists, tombstones: {} });
    expect([...detail.orphans].sort(byList)).toEqual(expected);
    expect(detail.detached.map((d: { list: string }) => d.list)).toEqual([goneList]);
    expect((await fetch(`${fx.base}/api/todos/health`)).status).toBe(401);

    // Nothing was removed or changed: every list reads as it did, the binding included.
    for (const [list, snapshot] of Object.entries(before)) expect(await fx.snapshot(list), list).toEqual(snapshot);
    expect(await fx.todos.bindingOf('exec-still-stored')).toMatchObject({ list: goneList });
    expect(fx.todos.detachedLists().map((d) => d.list)).toEqual([goneList]);
  }, 60_000);

  test('does not create a database that was never written, and says when it could not look', async () => {
    const path = join(fx.dir, 'never-written', 'todos.sqlite');
    const untouched = new TodoService(path);
    expect(await untouched.sweepOrphans()).toEqual({ at: expect.any(String), lists: 0, orphans: [] });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(dirname(path))).toBe(false);
    await untouched.close();

    const failing = new TodoService(fx.dbPath);
    failing.setKnownSessions(() => { throw new Error('the session store is closed'); });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const report = await failing.sweepOrphans();
      expect(report).toMatchObject({ lists: 0, orphans: [], error: 'the session store is closed' });
      expect(warned.mock.calls.map((args) => String(args[0])).join('\n')).toMatch(/could not be checked for lost owners: the session store is closed/);
      expect(todoHealth(failing)).toMatchObject({ orphans: 0, failed: true });
    } finally {
      warned.mockRestore();
      await failing.close();
    }
  }, 60_000);
});
