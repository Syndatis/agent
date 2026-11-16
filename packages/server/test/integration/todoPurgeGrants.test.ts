/**
 * A task's or a project's list that was removed stays removed, whoever asks.
 *
 * Removing a list used to revoke the grants that existed and nothing else.
 * The registry still names a project or task until its deletion finishes, so
 * a run minted after the revocation (while the removal waited on the store,
 * or after it, before the registry entry went) was given the list again and
 * wrote it back at revision 1. Asserted here:
 *
 *  - the removal puts a tombstone on the name, on file, before anything is
 *    removed; while it is there no run is given the list, across a restart
 *    too, and it goes when the registry stops naming the project;
 *  - the same check is made again at the store, on every call: a run that
 *    holds the list although the mint and the revocation never saw it is
 *    refused there;
 *  - a revoked run holds nothing for the list: not in what it may write or
 *    read, and not its operation limit.
 *
 * The first test is the probe the final verification ran (probe P): a grant
 * minted during the reference lookup of a purge, then a write with it.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { getWorkspaceRegistry } from '@syndatis-agent/core/services';
import {
  applyHostTodoCommands, createHostedTodoTools, DELEGATE_OPERATIONS, runWithTodoRun,
  type TodoRun,
} from '@syndatis-agent/core/services/todo/index';

import { codingTodoRun, sessionTodoRun } from '../../src/services/TodoService.js';
import type { ChatSession } from '../../src/sessions/ChatSession.js';

import { SCRATCH, TodoFixture } from './todoFixture.js';

let fx: TodoFixture;
const hosted = Object.fromEntries(createHostedTodoTools().map((tool) => [tool.name, tool]));
const errorsOf = (result: any): string => (result?.errors ?? []).map((e: { error: string }) => e.error).join(' | ');
const call = async (run: TodoRun, tool: 'todo_list' | 'todo_add' | 'todo_update', args: Record<string, unknown>): Promise<any> =>
  JSON.parse(String(await runWithTodoRun(run, () => hosted[tool].executor(args))));
const chatRun = (id: string): TodoRun => (fx.manager.getSession(id) as ChatSession).todoRun()!;
/** Everything a run's scope holds for `list`. */
const holds = (run: TodoRun, list: string) => ({
  writable: run.scope.writableLists.includes(list),
  readable: (run.scope.readableLists ?? []).includes(list),
  operations: Object.hasOwn(run.scope.operations ?? {}, list),
});
const NOTHING = { writable: false, readable: false, operations: false };
const lifetimes = (): any => JSON.parse(readFileSync(`${fx.dbPath}.lifetimes.json`, 'utf8'));
/** Bind a finished run to an element, so a removal of the list has a reference to look up. */
const bind = (list: string, runId: string, ref: string): Promise<any> =>
  applyHostTodoCommands({ defaultList: list, writableLists: [list], requireBinding: false }, { kind: 'system', id: 'test', label: 'Test' },
    { list, receipt: `bind:${runId}`, items: [{ type: 'bind', runId, ref, ops: DELEGATE_OPERATIONS }] });
/** The session manager's own answer to "which of these runs can still come back", put back after a test replaced it. */
const restoreStoredSessions = (): void =>
  fx.todos.setStoredSessions((ids) => (fx.manager as unknown as { existingSessionIds(ids: string[]): Promise<string[]> }).existingSessionIds(ids));

beforeAll(async () => {
  fx = await new TodoFixture('purge-grants', join(dirname(SCRATCH), 'todo-final')).start();
}, 60_000);
afterAll(async () => { await fx.stop(); }, 60_000);
afterEach(() => { expect(fx.model.unanswered).toEqual([]); });

describe('a grant minted while its project\'s list is being removed', () => {
  test('is not given the list, and neither it nor a later one writes the list back', async () => {
    const LIST = 'project:probe';
    const TASK = 'task:probe:default';
    const registry = getWorkspaceRegistry();
    expect(registry.createProject({ name: 'Probe' }).id).toBe('probe');
    const scope = { projectId: 'probe' };
    // A session of the project, working before the deletion.
    const old = sessionTodoRun('old', 'Chat', scope);
    expect(holds(old, LIST)).toEqual({ writable: true, readable: true, operations: true });
    expect(await call(old, 'todo_add', { list: LIST, receipt: 'p1', items: [{ title: 'Shared work' }] })).toMatchObject({ ok: true, list: LIST, rev: 1 });
    // A finished run is bound into the list: the removal has a reference to look up, and waits on it.
    expect(await bind(LIST, 'run-finished', 'Shared work')).toMatchObject({ ok: true });

    // The probe: during that lookup, a second session of the same project starts a turn.
    let fresh: TodoRun | undefined;
    let tombstoneDuringLookup: unknown;
    fx.todos.setStoredSessions(() => {
      tombstoneDuringLookup = lifetimes().tombstones?.[LIST];
      fresh = sessionTodoRun('new-turn', 'Chat', scope);
      return [];
    });
    let removed;
    try {
      removed = await fx.todos.purgeScopes({ projectIds: ['probe'], taskIds: ['probe:default'] });
    } finally { restoreStoredSessions(); }
    expect(removed).toEqual({ deleted: 1, purged: [LIST], kept: [] });
    expect(fresh).toBeDefined();
    // The tombstone was on file before the removal looked anything up.
    expect(tombstoneDuringLookup).toMatchObject({ at: expect.any(String), incarnation: registry.getProject('probe')!.createdAt });

    // The registry still names the project: its deletion has not reached that step.
    expect(registry.getProject('probe')).toBeDefined();
    // Minted during the removal: its own list, and neither of the project's.
    expect(fresh!.scope).toEqual({ defaultList: 'session:new-turn', writableLists: ['session:new-turn'], requireBinding: false });
    // Minted after it, with the project still in the registry: the same.
    const late = sessionTodoRun('late-turn', 'Chat', scope);
    expect(late.scope.writableLists).toEqual(['session:late-turn']);
    // The run from before holds nothing for either list: not to write, not to read, and no operation limit.
    expect(holds(old, LIST)).toEqual(NOTHING);
    expect(holds(old, TASK)).toEqual(NOTHING);
    expect(old.scope).toEqual({ defaultList: 'session:old', writableLists: ['session:old'], readableLists: ['session:old'], requireBinding: false, operations: {} });

    // None of the three writes the list back.
    for (const [name, run] of [['old', old], ['new-turn', fresh!], ['late-turn', late]] as const) {
      const written = await call(run, 'todo_add', { list: LIST, receipt: `after-${name}`, items: [{ title: 'Recreated after purge' }] });
      expect(written.ok, name).toBe(false);
      expect(errorsOf(written), name).toMatch(/outside the writable scope/);
      expect(errorsOf(await call(run, 'todo_list', { list: LIST })), name).toMatch(/outside the readable scope/);
    }
    expect(await fx.snapshot(LIST)).toMatchObject({ list: LIST, rev: 0, counts: { total: 0 }, elements: [] });
    expect(await fx.todos.bindingOf('run-finished')).toBeUndefined();
    // What the panel is told of a session filed there: no list of the project's to show.
    const filed = await fx.chat('FIXTURE-CHAT-PROBE', { projectId: 'probe' });
    expect((await fx.get(`/api/todos/scopes?sessionId=${filed}`)).body.scopes.map((s: { list: string }) => s.list)).toEqual([`session:${filed}`]);
    expect(chatRun(filed).scope.writableLists).toEqual([`session:${filed}`]);

    // The tombstone is on file, so a restart changes nothing while the deletion is unfinished.
    await fx.restart();
    expect(Object.keys(fx.todos.tombstones()).sort()).toEqual([LIST, TASK]);
    const afterRestart = sessionTodoRun('after-restart', 'Chat', scope);
    expect(afterRestart.scope.writableLists).toEqual(['session:after-restart']);
    expect((await call(afterRestart, 'todo_add', { list: LIST, receipt: 'r1', items: [{ title: 'Recreated after purge' }] })).ok).toBe(false);
    expect((await fx.snapshot(LIST)).rev).toBe(0);

    // The deletion finishes: the registry stops naming the project, and the tombstones go.
    const done = await fx.delete('/api/projects/probe?force=1');
    expect(done.status).toBe(200);
    expect(registry.getProject('probe')).toBeUndefined();
    expect(fx.todos.tombstones()).toEqual({});
    expect(lifetimes().tombstones).toEqual({});
    // A project created under the name starts on an empty list of its own.
    expect(registry.createProject({ name: 'Probe' }).id).toBe('probe');
    const next = sessionTodoRun('next-project', 'Chat', scope);
    expect(holds(next, LIST)).toEqual({ writable: true, readable: true, operations: true });
    expect(await call(next, 'todo_add', { list: LIST, receipt: 'n1', items: [{ title: 'A new start' }] })).toMatchObject({ ok: true, list: LIST, rev: 1 });
    expect((await fx.snapshot(LIST)).elements.map((e) => e.title)).toEqual(['A new start']);
    expect((await fx.delete('/api/projects/probe?force=1')).status).toBe(200);
  }, 60_000);

  test('a run that holds the list unseen by the mint and the revocation is refused at the store', async () => {
    const LIST = 'project:boundary';
    const registry = getWorkspaceRegistry();
    expect(registry.createProject({ name: 'Boundary' }).id).toBe('boundary');
    const scope = { projectId: 'boundary' };
    const minted = sessionTodoRun('seen', 'Chat', scope);
    expect(await call(minted, 'todo_add', { list: LIST, receipt: 'b1', items: [{ title: 'Before' }] })).toMatchObject({ ok: true, rev: 1 });
    // A copy of the grant, as anything that passes a run on might make: the revocation never learns of it.
    const copy: TodoRun = { actor: { ...minted.actor, id: 'copy' }, scope: { ...minted.scope, writableLists: ['session:copy', ...minted.scope.writableLists.slice(1)], defaultList: 'session:copy' } };
    expect(holds(copy, LIST)).toEqual({ writable: true, readable: true, operations: true });

    await fx.todos.purgeScopes({ projectIds: ['boundary'], taskIds: ['boundary:default'] });
    expect(holds(minted, LIST)).toEqual(NOTHING);
    // Nothing took the list out of the copy; the store does, on its next call.
    expect(holds(copy, LIST).writable).toBe(true);
    const refused = await call(copy, 'todo_add', { list: LIST, receipt: 'b2', items: [{ title: 'Recreated after purge' }] });
    expect(refused.ok).toBe(false);
    expect(errorsOf(refused)).toMatch(/outside the writable scope/);
    expect(holds(copy, LIST)).toEqual(NOTHING);
    expect(holds(copy, 'task:boundary:default')).toEqual(NOTHING);
    // Its own list is untouched by any of it.
    expect(await call(copy, 'todo_add', { receipt: 'b3', items: [{ title: 'Its own work' }] })).toMatchObject({ ok: true, list: 'session:copy', rev: 1 });
    expect((await fx.snapshot(LIST)).rev).toBe(0);
    expect((await fx.delete('/api/projects/boundary?force=1')).status).toBe(200);
  }, 60_000);

  test('a grant from before the removal is not good for the list a later project gets under the name', async () => {
    const LIST = 'project:again';
    const registry = getWorkspaceRegistry();
    expect(registry.createProject({ name: 'Again' }).id).toBe('again');
    const scope = { projectId: 'again' };
    const before = sessionTodoRun('before', 'Chat', scope);
    expect(await call(before, 'todo_add', { list: LIST, receipt: 'a1', items: [{ title: 'First project\'s work' }] })).toMatchObject({ ok: true });
    // A copy of that grant which the service was never told about, and which has made a call: the store has seen it.
    const copy: TodoRun = { actor: { ...before.actor, id: 'copy-2' }, scope: { ...before.scope } };
    expect(await call(copy, 'todo_list', { list: LIST })).toMatchObject({ ok: true, counts: { total: 1 } });
    // The revocation misses both runs (as if they had been lost from the service's own record of who was given what).
    (fx.todos as unknown as { runsNaming: Map<string, unknown> }).runsNaming.clear();

    expect((await fx.delete('/api/projects/again?force=1')).body).toMatchObject({ todosDeleted: 1 });
    expect(fx.todos.tombstones()).toEqual({});
    expect(registry.createProject({ name: 'Again' }).id).toBe('again');
    const second = sessionTodoRun('second', 'Chat', scope);
    expect(await call(second, 'todo_add', { list: LIST, receipt: 's1', items: [{ title: 'Second project\'s work' }] })).toMatchObject({ ok: true, rev: 1 });

    // Same address, another list: the old grant was minted before the removal, and the store knows.
    expect(holds(before, LIST).writable).toBe(true);
    const stale = await call(before, 'todo_add', { list: LIST, receipt: 'a2', items: [{ title: 'Written into somebody else\'s project' }] });
    expect(stale.ok).toBe(false);
    expect(errorsOf(stale)).toMatch(/outside the writable scope/);
    expect(holds(before, LIST)).toEqual(NOTHING);
    // The copy the store had seen before the removal: refused the same way, and it reads nothing of the new list.
    expect(holds(copy, LIST).writable).toBe(true);
    expect(errorsOf(await call(copy, 'todo_list', { list: LIST }))).toMatch(/outside the readable scope/);
    expect((await call(copy, 'todo_add', { list: LIST, receipt: 'c2', items: [{ title: 'Written into somebody else\'s project' }] })).ok).toBe(false);
    expect(holds(copy, LIST)).toEqual(NOTHING);
    expect((await fx.snapshot(LIST)).elements.map((e) => e.title)).toEqual(['Second project\'s work']);
    // The second project's own grant is good.
    expect(await call(second, 'todo_add', { list: LIST, receipt: 's2', items: [{ title: 'More of it' }] })).toMatchObject({ ok: true, rev: 2 });
    expect((await fx.delete('/api/projects/again?force=1')).status).toBe(200);
  }, 60_000);

  test('a tombstone left by a deletion that never finished is lifted by the next project under the name, and by nothing else', async () => {
    const LIST = 'project:left-over';
    const registry = getWorkspaceRegistry();
    expect(registry.createProject({ name: 'Left over' }).id).toBe('left-over');
    await fx.todos.purgeScopes({ projectIds: ['left-over'], taskIds: ['left-over:default'] });
    // The server stopped after the registry entry went and before the deletion said so.
    registry.deleteProject('left-over');
    await fx.restart();
    expect(fx.todos.tombstones()[LIST]).toBeDefined();
    // A session still filed there resolves to General, as any session of a deleted project does.
    expect(sessionTodoRun('stray', 'Chat', { projectId: 'left-over' }).scope.writableLists).toEqual(['session:stray', 'task:general:default', 'project:general']);
    expect(fx.todos.tombstones()[LIST]).toBeDefined();

    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(registry.createProject({ name: 'Left over' }).id).toBe('left-over');
    const run = sessionTodoRun('heir', 'Chat', { projectId: 'left-over' });
    expect(run.scope.writableLists).toEqual(['session:heir', 'task:left-over:default', LIST]);
    expect(fx.todos.tombstones()).toEqual({});
    expect(await call(run, 'todo_add', { list: LIST, receipt: 'h1', items: [{ title: 'Its own' }] })).toMatchObject({ ok: true, rev: 1 });
    expect((await fx.delete('/api/projects/left-over?force=1')).status).toBe(200);
  }, 60_000);

  test('a task\'s removal keeps its project\'s list for the sessions filed there', async () => {
    const registry = getWorkspaceRegistry();
    expect(registry.createProject({ name: 'Half' }).id).toBe('half');
    const task = registry.createTask({ projectId: 'half', name: 'Side' });
    const run = sessionTodoRun('half-1', 'Chat', { projectId: 'half', taskId: task.id });
    expect(run.scope.writableLists).toEqual(['session:half-1', 'task:half:side', 'project:half']);
    // A coding delegate of a session filed there reads both lists and writes neither.
    const delegate = (await codingTodoRun('half-delegate', 'Claude Code', true, 'half-1', { projectId: 'half', taskId: task.id }))!;
    expect(delegate.scope).toEqual({ defaultList: 'session:half-1', writableLists: ['session:half-1'], readableLists: ['session:half-1', 'task:half:side', 'project:half'], requireBinding: true });
    await fx.todos.purgeScopes({ projectIds: [], taskIds: [task.id] });
    // The removal reaches the delegate at once, without waiting for its next call.
    expect(delegate.scope.readableLists).toEqual(['session:half-1', 'project:half']);
    // The task is still in the registry: its list is withheld, the project's is not.
    expect(holds(run, 'task:half:side')).toEqual(NOTHING);
    expect(holds(run, 'project:half')).toEqual({ writable: true, readable: true, operations: true });
    const during = sessionTodoRun('half-2', 'Chat', { projectId: 'half', taskId: task.id });
    expect(during.scope).toEqual({
      defaultList: 'session:half-2', writableLists: ['session:half-2', 'project:half'], readableLists: ['session:half-2', 'project:half'],
      requireBinding: false, operations: { 'project:half': ['add', 'note'] },
    });
    expect((await fx.delete(`/api/tasks/${task.id}?force=1`)).status).toBe(200);
    expect(fx.todos.tombstones()).toEqual({});
    expect((await fx.delete('/api/projects/half?force=1')).status).toBe(200);
  }, 60_000);
});
