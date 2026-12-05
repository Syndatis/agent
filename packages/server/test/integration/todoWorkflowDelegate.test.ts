/**
 * A workflow run launched from inside a turn is a delegate for as long as it
 * exists, also after the process that started it has gone.
 *
 * What makes it one is stored with the run (`workflow_executions.todo_delegate`,
 * the caller's list), as a coding delegate's `todoDelegate` is. Before it was,
 * the caller lived in memory only: a run whose assignment could not be written
 * was refused its writes while it ran, then rebuilt after a restart as a
 * top-level run with a list of its own, and its writes went through.
 *
 * Everything here goes through the real start (`startWorkflow`), the real row
 * (`SessionStore` on SQLite) and the real rebuild (`hydrateExecutionFromRow`),
 * on a second `WorkflowManager` standing for the restarted process. The
 * workflow itself is one End state: no model is asked anything.
 */
import { dirname, join } from 'node:path';

import { ConnectionService } from '@syndatis-agent/core/services';
import {
  createHostedTodoTools, delegateTodoRun, runWithTodoRun,
  type TodoRun,
} from '@syndatis-agent/core/services/todo/index';
import { open } from 'sqlite';
import sqlite3 from 'sqlite3';

import { SessionStore } from '../../src/services/SessionStore.js';
import { WorkflowManager, type WorkflowExecution } from '../../src/services/WorkflowManager.js';
import type { ChatSession } from '../../src/sessions/ChatSession.js';

import { SCRATCH, TodoFixture, until } from './todoFixture.js';

let fx: TodoFixture;
let rows: SessionStore;
const hosted = Object.fromEntries(createHostedTodoTools().map((tool) => [tool.name, tool]));
const errorsOf = (result: any): string => (result?.errors ?? []).map((e: { error: string }) => e.error).join(' | ');
const call = async (run: TodoRun, tool: 'todo_list' | 'todo_add' | 'todo_update', args: Record<string, unknown>): Promise<any> =>
  JSON.parse(String(await runWithTodoRun(run, () => hosted[tool].executor(args))));
const chatRun = (id: string): TodoRun => (fx.manager.getSession(id) as ChatSession).todoRun()!;

const CONFIG = { name: 'Close out', version: '1.0', initialState: 'done', states: [{ name: 'done', type: 'End' }] };

/** A workflow manager on the shared row store: one per "process". */
function workflowManager(): WorkflowManager {
  const manager = new WorkflowManager({ provider: 'openai-compatible' });
  manager.setSessionStore(rows);
  const internals = manager as unknown as { loadWorkflowConfig: () => Promise<unknown>; createExecutor: () => Promise<unknown> };
  vi.spyOn(internals, 'loadWorkflowConfig').mockResolvedValue(structuredClone(CONFIG));
  // The fixture's executor (a real one on the scripted endpoint). An End state asks it nothing.
  vi.spyOn(internals, 'createExecutor').mockImplementation(() => ConnectionService.createExecutor({} as never));
  return manager;
}
const todoRunFor = (manager: WorkflowManager, execution: WorkflowExecution): Promise<TodoRun> =>
  (manager as unknown as { todoRunFor(e: WorkflowExecution): Promise<TodoRun> }).todoRunFor(execution);
const live = (manager: WorkflowManager, id: string): WorkflowExecution =>
  (manager as unknown as { executions: Map<string, WorkflowExecution> }).executions.get(id)!;
/** Start the workflow from inside `caller`'s turn and wait for the run to end. */
async function launch(manager: WorkflowManager, caller: TodoRun | undefined): Promise<string> {
  const start = () => manager.startWorkflow('close-out', {}, { logToFile: false });
  const id = await (caller ? runWithTodoRun(caller, start) : start());
  await until(async () => ['completed', 'error'].includes(String((await rows.getWorkflow(id))?.status)));
  return id;
}
/** The run as a restarted server finds it: stored unfinished, nothing of it in memory. */
async function rebuilt(id: string): Promise<{ manager: WorkflowManager; execution: WorkflowExecution; notices: string[] }> {
  await rows.updateWorkflowStatus(id, { status: 'interrupted' });
  const manager = workflowManager();
  const execution = (await manager.hydrateExecutionFromRow(id))!;
  expect(execution).toBeTruthy();
  expect(execution.todoCaller).toBeUndefined();
  const notices: string[] = [];
  const emit = execution.sseInstrumentation.emitToAll.bind(execution.sseInstrumentation);
  execution.sseInstrumentation.emitToAll = ((event: { type: string; data?: { message?: string } }) => {
    if (event.type === 'notice' && event.data?.message) notices.push(event.data.message);
    return emit(event as never);
  }) as never;
  return { manager, execution, notices };
}

beforeAll(async () => {
  fx = await new TodoFixture('workflow-delegate', join(dirname(SCRATCH), 'todo-final')).start();
  rows = new SessionStore(await open({ filename: ':memory:', driver: sqlite3.Database }));
  await rows.initialize();
}, 60_000);
afterAll(async () => { await fx.stop(); }, 60_000);
afterEach(() => { expect(fx.model.unanswered).toEqual([]); });

describe('a workflow run launched from a turn, rebuilt after a restart', () => {
  test('whose caller had no assignment gets an element of its own, and writes the list', async () => {
    const PI = 'FIXTURE-CHAT-PI';
    const pi = await fx.chat(PI);
    const LIST = `session:${pi}`;
    expect(await call(chatRun(pi), 'todo_add', { receipt: 'p1', items: [{ title: 'Review the patch' }] })).toMatchObject({ ok: true, rev: 1 });
    // The caller is itself a delegate with no element of its own. It writes the
    // list, so it may hand out work in it: the run gets an assignment.
    const caller = delegateTodoRun(LIST, { id: 'persona:reviewer', label: 'Reviewer', runId: 'run-unassigned' });
    const first = workflowManager();
    const id = await launch(first, caller);

    // What makes it a delegate is on the row, written at the start, and it has a binding.
    expect((await rows.getWorkflow(id))!.todoDelegate).toBe(LIST);
    const bound = (await fx.todos.bindingOf(id))!;
    expect(bound).toMatchObject({ list: LIST });
    // While it ran: in the caller's list, on its own element, and able to work.
    const original = await runWithTodoRun(caller, () => todoRunFor(first, live(first, id)));
    expect(original.scope).toMatchObject({ defaultList: LIST, writableLists: [LIST], requireBinding: true });
    expect(original.assignment).toBe(bound.elementId);
    expect(await call(original, 'todo_add', { receipt: 'w1', items: [{ title: 'Unassigned workflow work' }] })).toMatchObject({ ok: true });

    // The server restarts. Nothing in memory names the caller.
    const { manager, execution, notices } = await rebuilt(id);
    expect(execution.todoDelegate).toBe(LIST);
    const restored = await todoRunFor(manager, execution);
    // Still a delegate of that list, not the owner of a list of its own.
    expect(restored.scope).toEqual({ defaultList: LIST, writableLists: [LIST], requireBinding: true });
    expect(restored.actor).toMatchObject({ id, runId: id });
    expect(restored.assignment).toBe(bound.elementId);
    expect(notices).toEqual([]);
    // It writes the caller's plan, and not the list a top-level run of its id would own.
    expect(await call(restored, 'todo_add', { receipt: 'w2', items: [{ title: 'Still working after the restart' }] })).toMatchObject({ ok: true });
    expect(errorsOf(await call(restored, 'todo_add', { list: `session:${id}`, receipt: 'w3', items: [{ title: 'A list of its own' }] }))).toMatch(/outside the writable scope/);
    expect(await call(restored, 'todo_update', { receipt: 'w4', changes: [{ ref: 'Review the patch', status: 'finished' }] })).toMatchObject({ ok: true });
    // It still reads what it was started to work on.
    // The chat's element, the run's assignment, the child it added and the child
    // it added again after the restart.
    expect(await call(restored, 'todo_list', {})).toMatchObject({ ok: true, list: LIST, counts: { total: 4 } });
    expect((await fx.snapshot(LIST)).elements.find((e) => e.title === 'Review the patch')).toMatchObject({ status: 'finished' });
    expect(await fx.snapshot(`session:${id}`)).toMatchObject({ rev: 0, elements: [] });
  }, 60_000);

  test('whose assignment could not be written (the store failed) writes nothing, the list having no row', async () => {
    const RHO = 'FIXTURE-CHAT-RHO';
    const rho = await fx.chat(RHO);
    const LIST = `session:${rho}`;
    const caller = chatRun(rho);
    const first = workflowManager();
    // The store is unavailable for as long as the run takes to start.
    const down = vi.spyOn(fx.todos, 'store').mockRejectedValue(new Error('SQLITE_FULL: database or disk is full'));
    let id: string;
    try { id = await launch(first, caller); } finally { down.mockRestore(); }
    expect((await rows.getWorkflow(id))!.todoDelegate).toBe(LIST);
    expect(await fx.todos.bindingOf(id)).toBeUndefined();
    expect(await fx.snapshot(LIST)).toMatchObject({ rev: 0, elements: [] });

    const { manager, execution } = await rebuilt(id);
    const restored = await todoRunFor(manager, execution);
    expect(restored.scope).toEqual({ defaultList: LIST, writableLists: [LIST], requireBinding: true });
    // No binding, and the caller's list was never written: a delegate writes a
    // list that is there, so writing it now would create it from nothing.
    expect(errorsOf(await call(restored, 'todo_add', { receipt: 'r1', items: [{ title: 'Written after the restart' }] }))).toMatch(/is not on file/);
    expect(errorsOf(await call(restored, 'todo_add', { list: `session:${id}`, receipt: 'r2', items: [{ title: 'Written after the restart' }] }))).toMatch(/outside the writable scope/);
    for (const list of [LIST, `session:${id}`]) expect((await fx.snapshot(list)).rev, list).toBe(0);
  }, 60_000);

  test('with its binding is confined to it; one nobody launched from a turn still owns its list', async () => {
    const SIGMA = 'FIXTURE-CHAT-SIGMA';
    const sigma = await fx.chat(SIGMA);
    const LIST = `session:${sigma}`;
    const first = workflowManager();
    const id = await launch(first, chatRun(sigma));
    const bound = (await fx.todos.bindingOf(id))!;
    expect(bound).toMatchObject({ list: LIST });
    expect((await rows.getWorkflow(id))!.todoDelegate).toBe(LIST);

    const { manager, execution, notices } = await rebuilt(id);
    const restored = await todoRunFor(manager, execution);
    expect(restored).toMatchObject({ scope: { defaultList: LIST, writableLists: [LIST], requireBinding: true }, assignment: bound.elementId });
    expect(notices).toEqual([]);
    expect(await call(restored, 'todo_update', { receipt: 's1', changes: [{ ref: bound.elementId, status: 'in_progress', note: 'Picked up again.' }] })).toMatchObject({ ok: true });

    // Started through the API: no caller, no mark, a list of its own before and after a restart.
    const own = await launch(first, undefined);
    expect((await rows.getWorkflow(own))!.todoDelegate).toBeNull();
    const again = await rebuilt(own);
    expect(again.execution.todoDelegate).toBeUndefined();
    const top = await todoRunFor(again.manager, again.execution);
    expect(top.scope).toEqual({ defaultList: `session:${own}`, writableLists: [`session:${own}`], requireBinding: false });
    expect(await call(top, 'todo_add', { receipt: 'o1', items: [{ title: 'Its own work' }] })).toMatchObject({ ok: true, list: `session:${own}`, rev: 1 });
  }, 60_000);

  test('the mark is written once: a later write of the row neither erases nor changes it', async () => {
    const row = { executionId: 'exec-mark', workflowPath: 'close-out', params: '{}', status: 'running' as const, startTime: new Date().toISOString() };
    await rows.upsertWorkflow({ ...row, todoDelegate: 'session:first-caller' });
    await rows.upsertWorkflow({ ...row, status: 'interrupted' });
    expect((await rows.getWorkflow('exec-mark'))!.todoDelegate).toBe('session:first-caller');
    await rows.upsertWorkflow({ ...row, todoDelegate: 'session:somebody-else' });
    expect((await rows.getWorkflow('exec-mark'))!.todoDelegate).toBe('session:first-caller');
  });
});
