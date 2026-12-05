/**
 * What outlives what in the TODO, end to end on the server.
 *
 * A list is removed with its session, task or project, except while a run
 * that can still come back is bound into it; a run whose list was removed
 * cannot write it back; a delegate restored after a restart is still a
 * delegate. Asserted here:
 *
 *  - a live run bound into a project's list survives that project's
 *    deletion, and a project created under the same name starts on a list of
 *    its own;
 *  - a workflow run launched from a chat's turn gets a binding of its own,
 *    keeps the chat's list across the chat's deletion, a restart and a
 *    resume, and lets it go when it has finished (todoWorkflowDelegate.test.ts
 *    takes one through the real start, row and rebuild, with no binding);
 *  - a coding delegate restored without its binding writes nothing;
 *  - a delegate whose binding was stored before `outcome` became an operation
 *    of its own keeps the operations it was stored with: its outcome is
 *    refused, it (or, for a workflow run, the user) is told why, and the rest
 *    of its assignment works;
 *  - a turn in flight when its session is deleted is stopped, and neither it
 *    nor a stale delegate nor a retried write brings the list back.
 *
 * See todoFixture.ts for what is real here and what stands in. Everything is
 * written under `.synagent/scratch/todo-d/`.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { getWorkspaceRegistry } from '@syndatis-agent/core/services';
import {
  applyHostTodoCommands, assignDelegate, createHostedTodoTools, DELEGATE_OPERATIONS, delegateTodoRun, runWithTodoRun, trackTodoRun,
  type TodoRun,
} from '@syndatis-agent/core/services/todo/index';

import { explainOutcomeRefusal, OUTCOME_NOT_GRANTED, sessionTodoRun } from '../../src/services/TodoService.js';
import { WorkflowManager, type WorkflowExecution } from '../../src/services/WorkflowManager.js';
import type { ChatSession } from '../../src/sessions/ChatSession.js';
import type { CodingSession } from '../../src/sessions/CodingSession.js';

import { SCRATCH, TodoFixture, until } from './todoFixture.js';

let fx: TodoFixture;
const hosted = Object.fromEntries(createHostedTodoTools().map((tool) => [tool.name, tool]));
const errorsOf = (result: any): string => (result?.errors ?? []).map((e: { error: string }) => e.error).join(' | ');
/** One `todo_*` call as `run` would make it. */
const call = async (run: TodoRun, tool: 'todo_list' | 'todo_add' | 'todo_update', args: Record<string, unknown>): Promise<any> =>
  JSON.parse(String(await runWithTodoRun(run, () => hosted[tool].executor(args))));
const chatRun = (id: string): TodoRun => (fx.manager.getSession(id) as ChatSession).todoRun()!;
/** What `assignDelegate` stored as a binding's operations before `outcome` was one of them: `note` covered an outcome then. */
const OPERATIONS_BEFORE = ['add', 'update', 'status', 'note', 'move', 'prerequisite'] as const;
/** A binding as a delegation wrote one before that change. */
const bindAsBefore = (list: string, runId: string, ref: string): Promise<any> =>
  applyHostTodoCommands({ defaultList: list, writableLists: [list], requireBinding: false }, { kind: 'system', id: 'delegation', label: 'Chat (delegation)' },
    { list, receipt: `delegate:${runId}`, items: [{ type: 'bind', runId, ref, ops: [...OPERATIONS_BEFORE] }] });

beforeAll(async () => {
  fx = await new TodoFixture('lifetime', join(dirname(SCRATCH), 'todo-d')).start();
}, 60_000);
afterAll(async () => { await fx.stop(); }, 60_000);
afterEach(() => { expect(fx.model.unanswered).toEqual([]); });

describe('deleting a project whose list a live run is bound into', () => {
  test('the run and its list survive; the name gets a list of its own; the explicit purge waits for the run', async () => {
    const OLD = 'project:kept-work';
    const registry = getWorkspaceRegistry();
    expect(registry.createProject({ name: 'Kept work' }).id).toBe('kept-work');
    const filed = await fx.chat('FIXTURE-CHAT-KEPT', { projectId: 'kept-work' });
    expect(await call(chatRun(filed), 'todo_add', { list: OLD, receipt: 'k1', items: [{ title: 'Hold the line' }, { title: 'Count the cost' }] })).toMatchObject({ ok: true, list: OLD, rev: 1 });
    const held = (await fx.snapshot(OLD)).elements.find((e) => e.title === 'Hold the line')!;
    // A run that is alive and bound to an element of the project's list.
    const release = trackTodoRun('run-live');
    expect(await applyHostTodoCommands({ defaultList: OLD, writableLists: [OLD], requireBinding: false }, { kind: 'system', id: 'test', label: 'Test' },
      { list: OLD, receipt: 'bind-live', items: [{ type: 'bind', runId: 'run-live', ref: held.id, ops: DELEGATE_OPERATIONS }] })).toMatchObject({ ok: true });
    const live = delegateTodoRun(OLD, { id: 'run-live', label: 'Live run', runId: 'run-live' }, held.id);
    // A run minted for the filed session before the deletion: it reads the project's list, and adds and notes there.
    const stale = chatRun(filed);
    expect(stale.scope.readableLists).toContain(OLD);
    expect(stale.scope.writableLists).toContain(OLD);
    expect(stale.scope.operations?.[OLD]).toEqual(['add', 'note']);
    const before = await fx.snapshot(OLD);

    const res = await fx.delete('/api/projects/kept-work?force=1');
    expect(res.status).toBe(200);
    // Not reported as deleted: kept, with the run that needs it.
    expect(res.body.todosDeleted).toBe(0);
    expect(res.body.todosKept).toEqual([{ list: OLD, at: expect.any(String), neededBy: ['run-live'] }]);
    expect(registry.getProject('kept-work')).toBeUndefined();
    // Whole: every element, the revision and the binding.
    expect(await fx.snapshot(OLD)).toEqual(before);
    expect(await fx.todos.bindingOf('run-live')).toMatchObject({ list: OLD, elementId: held.id });
    expect(fx.todos.detachedLists()).toEqual([{ list: OLD, at: expect.any(String), neededBy: ['run-live'] }]);
    // The run still works in that list — its own element and its caller's plan.
    expect(await call(live, 'todo_update', { receipt: 'live-1', changes: [{ ref: held.id, status: 'in_progress', note: 'Still here after the project went.' }] })).toMatchObject({ ok: true, rev: before.rev + 1 });
    expect(await call(live, 'todo_update', { receipt: 'live-2', changes: [{ ref: 'Count the cost', note: 'Seen from the delegated work.' }] })).toMatchObject({ ok: true });
    // The grant of the run minted before the deletion is gone: the list is outside its scope now.
    expect(stale.scope.readableLists).not.toContain(OLD);
    expect(stale.scope.writableLists).toEqual([`session:${filed}`]);
    expect(errorsOf(await call(stale, 'todo_list', { list: OLD }))).toMatch(/outside the readable scope/);
    // The list is still on file, kept for the live run, and the stale grant adds nothing to it.
    expect(errorsOf(await call(stale, 'todo_add', { list: OLD, receipt: 'k2', items: [{ title: 'Added through a stale grant' }] }))).toMatch(/outside the writable scope/);
    expect(errorsOf(await call(stale, 'todo_update', { list: OLD, receipt: 'k3', changes: [{ ref: 'Count the cost', note: 'Noted through a stale grant.' }] }))).toMatch(/outside the writable scope/);
    // Two writes of the live run landed (its own element's status, then the note
    // on the caller's plan); the stale grant changed nothing.
    expect((await fx.snapshot(OLD)).rev).toBe(before.rev + 2);

    // A project created under the same name: same id, a list of its own, nothing inherited.
    expect(registry.createProject({ name: 'Kept work' }).id).toBe('kept-work');
    const NEXT = `${OLD}~2`;
    expect(fx.todos.addressFor(OLD)).toBe(NEXT);
    const fresh = await fx.chat('FIXTURE-CHAT-KEPT-AGAIN', { projectId: 'kept-work' });
    const scopes = (await fx.get(`/api/todos/scopes?sessionId=${fresh}`)).body.scopes;
    expect(scopes.at(-1)).toEqual({ scope: 'project', list: NEXT, name: 'Kept work', rev: 0, open: 0, total: 0 });
    expect(chatRun(fresh).scope.readableLists).toEqual([`session:${fresh}`, 'task:kept-work:default', NEXT]);
    expect(chatRun(fresh).scope.operations).toEqual({ 'task:kept-work:default': ['add', 'note'], [NEXT]: ['add', 'note'] });
    expect(errorsOf(await call(chatRun(fresh), 'todo_list', { list: OLD }))).toMatch(/outside the readable scope/);
    expect(errorsOf(await call(chatRun(fresh), 'todo_add', { list: OLD, receipt: 'k4', items: [{ title: 'Into the old project\'s list' }] }))).toMatch(/outside the writable scope/);
    expect((await fx.get(`/api/todos/list?list=${encodeURIComponent(NEXT)}`)).body).toMatchObject({ list: NEXT, scope: 'project', rev: 0, elements: [] });
    expect(await call(chatRun(fresh), 'todo_add', { list: NEXT, receipt: 'k1', items: [{ title: 'Start again' }] })).toMatchObject({ ok: true, list: NEXT, rev: 1, replayed: false });

    // All of it is on file: a restart changes nothing.
    await fx.restart();
    expect(fx.todos.addressFor(OLD)).toBe(NEXT);
    expect(fx.todos.detachedLists().map((d) => d.list)).toEqual([OLD]);
    expect((await fx.snapshot(OLD)).elements.map((e) => e.title)).toEqual(['Hold the line', 'Count the cost']);
    expect((await fx.snapshot(NEXT)).elements.map((e) => e.title)).toEqual(['Start again']);
    // The explicit purge passes the reference check only once the run is gone.
    expect(await fx.todos.retireDetached()).toEqual([]);
    expect((await fx.snapshot(OLD)).rev).toBe(before.rev + 2);
    release();
    expect(await fx.todos.retireDetached()).toEqual([OLD]);
    expect(await fx.snapshot(OLD)).toMatchObject({ rev: 0, elements: [] });
    expect(await fx.todos.bindingOf('run-live')).toBeUndefined();
    expect(fx.todos.detachedLists()).toEqual([]);
    // The living project keeps its address; only its own deletion frees the name.
    expect(fx.todos.addressFor(OLD)).toBe(NEXT);
    const gone = await fx.delete('/api/projects/kept-work?force=1');
    expect(gone.body).toMatchObject({ todosDeleted: 1 });
    expect(gone.body.todosKept).toBeUndefined();
    expect(fx.todos.addressFor(OLD)).toBe(OLD);
    expect(await fx.snapshot(NEXT)).toMatchObject({ rev: 0, elements: [] });
  }, 60_000);
});

describe('a workflow run launched from a chat', () => {
  const rows = new Map<string, { status: string }>();
  /** A workflow manager on a stand-in execution store, answering the session manager's question about stored runs. */
  const manager = (): WorkflowManager => {
    const workflows = new WorkflowManager({ provider: 'openai-compatible' });
    workflows.setSessionStore({ getWorkflow: async (id: string) => rows.get(id) ?? null } as never);
    (fx.manager as unknown as { workflowManager: { unfinishedExecutions: unknown } }).workflowManager.unfinishedExecutions =
      (ids: string[]) => workflows.unfinishedExecutions(ids);
    return workflows;
  };
  /** A run as it is in memory: with its caller while the process that started it lives, with the stored mark alone once rebuilt (`todoDelegate`). */
  const execution = (id: string, todoCaller?: TodoRun, todoDelegate = todoCaller?.scope.defaultList): WorkflowExecution => ({
    executionId: id, workflowPath: '/workflows/research-council.json', workflowConfig: { name: 'Research council' },
    sseInstrumentation: { emitToAll: vi.fn() }, status: 'running', ...(todoCaller ? { todoCaller } : {}), ...(todoDelegate ? { todoDelegate } : {}),
  } as unknown as WorkflowExecution);
  const todoRunFor = (workflows: WorkflowManager, exec: WorkflowExecution): Promise<TodoRun> =>
    (workflows as unknown as { todoRunFor(e: WorkflowExecution): Promise<TodoRun> }).todoRunFor(exec);

  test('has a binding of its own; it keeps the chat\'s list across the chat\'s deletion, a restart and a resume', async () => {
    let workflows = manager();
    const ZETA = 'FIXTURE-CHAT-ZETA';
    const zeta = await fx.chat(ZETA);
    fx.model.say(ZETA, [{ name: 'todo_add', args: { receipt: 'z1', items: [{ title: 'Survey the field' }] } }], 'Planned.');
    await fx.send(zeta, 'Plan the survey.');
    const LIST = `session:${zeta}`;
    const caller = chatRun(zeta);

    // Launched from inside the chat's turn: an assignment element and a binding, written before it starts.
    const run = await runWithTodoRun(caller, () => todoRunFor(workflows, execution('exec-zeta', caller)));
    expect(run.scope).toMatchObject({ defaultList: LIST, writableLists: [LIST], requireBinding: true });
    expect(run.actor).toMatchObject({ id: 'exec-zeta', runId: 'exec-zeta', label: 'Workflow Research council' });
    const assignment = (await fx.snapshot(LIST)).elements.find((e) => e.id === run.assignment)!;
    expect(assignment).toMatchObject({ title: 'Run the Research council workflow', parent: null });
    expect(await fx.todos.bindingOf('exec-zeta')).toMatchObject({ list: LIST, elementId: assignment.id });
    // It writes as itself: its own element, and the rest of the chat's plan.
    expect(await call(run, 'todo_update', { receipt: 'w1', changes: [{ ref: assignment.id, status: 'in_progress', note: 'Council convened.' }] })).toMatchObject({ ok: true });
    expect((await call(run, 'todo_update', { receipt: 'w2', changes: [{ ref: 'Survey the field', status: 'finished' }] })).ok).toBe(true);
    expect(errorsOf(await call(run, 'todo_add', { receipt: 'w3', items: [{ title: 'A root of its own', parent: null }] }))).toMatch(/cannot add a root/);

    // The run is interrupted and stored (paused work), and the chat is deleted.
    rows.set('exec-zeta', { status: 'interrupted' });
    const before = await fx.snapshot(LIST);
    expect(await fx.manager.deleteSession(zeta)).toBe(true);
    expect(await fx.snapshot(LIST)).toEqual(before);
    expect(fx.todos.detachedLists()).toMatchObject([{ list: LIST, neededBy: ['exec-zeta'] }]);
    // The list is closed to the deleted chat's own run, and open to the run it was kept for.
    expect(errorsOf(await call(caller, 'todo_add', { receipt: 'z2', items: [{ title: 'Written by a deleted chat' }] }))).toMatch(/was removed with its session/);
    expect(await call(run, 'todo_update', { receipt: 'w4', changes: [{ ref: assignment.id, note: 'Still convened.' }] })).toMatchObject({ ok: true });

    // A restart: nothing in memory, no caller to inherit from. The resumed run finds its binding.
    await fx.restart();
    workflows = manager();
    const resumedExecution = execution('exec-zeta', undefined, LIST);
    const resumed = await todoRunFor(workflows, resumedExecution);
    // Its binding was written with `outcome` among its operations: nothing to tell anybody.
    expect(resumedExecution.sseInstrumentation.emitToAll).not.toHaveBeenCalled();
    expect(resumed.scope).toMatchObject({ defaultList: LIST, writableLists: [LIST], requireBinding: true });
    expect(resumed.assignment).toBe(assignment.id);
    expect(await call(resumed, 'todo_update', { receipt: 'w5', changes: [{ ref: assignment.id, status: 'finished', outcome: 'The council agreed.' }] })).toMatchObject({ ok: true });
    // Another element of the chat's plan: writable, and noted as this run.
    expect(await call(resumed, 'todo_update', { receipt: 'w6', changes: [{ ref: 'Survey the field', note: 'Covered by the council.' }] })).toMatchObject({ ok: true });
    expect((await fx.snapshot(LIST)).elements.find((e) => e.id === assignment.id)).toMatchObject({ status: 'finished', outcome: 'The council agreed.' });
    // Still needed while it is stored unfinished; let go once it has finished.
    expect(await fx.todos.retireDetached()).toEqual([]);
    rows.set('exec-zeta', { status: 'completed' });
    expect(await fx.todos.retireDetached()).toEqual([LIST]);
    expect(await fx.snapshot(LIST)).toMatchObject({ rev: 0, elements: [] });
  }, 60_000);

  test('resumed with a binding stored before `outcome` was an operation of its own, its outcome is refused and the user is told why', async () => {
    const OMICRON = 'FIXTURE-CHAT-OMICRON';
    const omicron = await fx.chat(OMICRON);
    const LIST = `session:${omicron}`;
    expect(await call(chatRun(omicron), 'todo_add', { receipt: 'o1', items: [{ title: 'Run the Research council workflow' }] })).toMatchObject({ ok: true });
    expect(await bindAsBefore(LIST, 'exec-omicron', 'Run the Research council workflow')).toMatchObject({ ok: true });
    rows.set('exec-omicron', { status: 'interrupted' });

    await fx.restart();
    const resumedExecution = execution('exec-omicron', undefined, LIST);
    const resumed = await todoRunFor(manager(), resumedExecution);
    expect(resumed).toMatchObject({ scope: { defaultList: LIST, writableLists: [LIST], requireBinding: true }, actor: { runId: 'exec-omicron' } });
    // The run's own tool calls never pass through the server, so the notice goes to the run's transcript.
    expect(resumedExecution.sseInstrumentation.emitToAll).toHaveBeenCalledTimes(1);
    expect(resumedExecution.sseInstrumentation.emitToAll).toHaveBeenCalledWith({ type: 'notice', data: { level: 'warning',
      message: expect.stringMatching(/made before `outcome` became a permission of its own.*an outcome this run sets is refused\. Its status changes and notes work as before\./) } });
    expect(await call(resumed, 'todo_update', { receipt: 'w1', changes: [{ ref: resumed.assignment, status: 'in_progress' }] })).toMatchObject({ ok: true });
    // Core's own wording, which is all a workflow state reads.
    expect(errorsOf(await call(resumed, 'todo_update', { receipt: 'w2', changes: [{ ref: resumed.assignment, status: 'finished', outcome: 'The council agreed.' }] })))
      .toBe('Unauthorized operation on "Run the Research council workflow": status, outcome');
    expect(await call(resumed, 'todo_update', { receipt: 'w3', changes: [{ ref: resumed.assignment, status: 'finished', note: 'The council agreed.' }] })).toMatchObject({ ok: true });
    const element = (await fx.snapshot(LIST)).elements[0];
    expect(element).toMatchObject({ status: 'finished' });
    expect(element.outcome).toBeUndefined();
    expect((await fx.todos.bindingOf('exec-omicron'))!.ops).toEqual([...OPERATIONS_BEFORE]);
    rows.set('exec-omicron', { status: 'completed' });
  }, 60_000);

  test('a finished run does not keep its chat\'s list; a run nobody launched from a turn owns its own', async () => {
    const workflows = manager();
    const ETA = 'FIXTURE-CHAT-ETA';
    const eta = await fx.chat(ETA);
    const caller = chatRun(eta);
    const run = await runWithTodoRun(caller, () => todoRunFor(workflows, execution('exec-eta', caller)));
    expect(run.assignment).toBeTruthy();
    rows.set('exec-eta', { status: 'completed' });
    expect(await fx.manager.deleteSession(eta)).toBe(true);
    expect(await fx.snapshot(`session:${eta}`)).toMatchObject({ rev: 0, elements: [] });
    expect(fx.todos.detachedLists()).toEqual([]);
    // Its binding went with the list. Started again it is still the chat's delegate (the mark is stored with the run),
    // with nothing to write: not the chat's list, which is gone, and no list of its own.
    const rebuilt = execution('exec-eta', undefined, `session:${eta}`);
    const again = await todoRunFor(workflows, rebuilt);
    expect(again.scope).toEqual({ defaultList: `session:${eta}`, writableLists: [`session:${eta}`], requireBinding: true });
    expect(again.assignment).toBeUndefined();
    // No notice: the run still writes the list it was started for.
    expect((await call(again, 'todo_add', { receipt: 'e1', items: [{ title: 'After the chat went' }] })).ok).toBe(false);
    expect((await call(again, 'todo_add', { list: 'session:exec-eta', receipt: 'e2', items: [{ title: 'A list of its own' }] })).ok).toBe(false);
    for (const list of [`session:${eta}`, 'session:exec-eta']) expect((await fx.snapshot(list)).rev, list).toBe(0);

    // Started through the API or workspace_launch: no caller, a list of its own.
    const own = await todoRunFor(workflows, execution('exec-own'));
    expect(own.scope).toEqual({ defaultList: 'session:exec-own', writableLists: ['session:exec-own'], requireBinding: false });
    expect(own.actor.runId).toBeUndefined();
    // Which runs can still come back: stored as running, paused or interrupted.
    rows.set('exec-a', { status: 'running' }).set('exec-b', { status: 'paused' }).set('exec-c', { status: 'error' });
    expect(await workflows.unfinishedExecutions(['exec-a', 'exec-b', 'exec-c', 'exec-eta', 'exec-nowhere'])).toEqual(['exec-a', 'exec-b']);
  }, 60_000);
});

describe('a coding delegate restored after a restart', () => {
  test('is still a delegate: with its binding it writes that list, and a purged list does not come back', async () => {
    const THETA = 'FIXTURE-CHAT-THETA';
    const theta = await fx.chat(THETA);
    const LIST = `session:${theta}`;
    fx.claude = async (_run, _lease, client) => {
      await client.call('todo_update', { receipt: 'p-start', changes: [{ ref: 'Port the parser', status: 'in_progress' }] });
      return 'Started the port.';
    };
    fx.model.say(THETA,
      [{ name: 'todo_add', args: { receipt: 't1', items: [{ title: 'Port the parser' }] } }],
      [{ name: 'run_coding_agent', args: { provider: 'claude-code', instruction: 'Port the parser and report.', access: 'read-only', todo: 'Port the parser' } }],
      'Ported.');
    await fx.send(theta, 'Port it.');
    const delegate = fx.claudeRuns.at(-1)!.run.sessionId!;
    const port = (await fx.snapshot(LIST)).elements.find((e) => e.title === 'Port the parser')!;
    // What makes it a delegate is stored with the session, not kept in memory.
    expect((await fx.history.getHistory(delegate)).agentConfig).toMatchObject({ todoDelegate: true, parentSessionId: theta });

    await fx.restart();
    const restored = await fx.manager.getOrResumeSession(delegate) as CodingSession;
    expect((await restored.todoRun())).toMatchObject({ scope: { defaultList: LIST, writableLists: [LIST], requireBinding: true }, assignment: port.id });

    // A binding it cannot read: confined, with nothing to write.
    const unreadable = vi.spyOn(fx.todos, 'bindingOf').mockRejectedValueOnce(new Error('disk I/O error'));
    try {
      const run = (await restored.todoRun())!;
      expect(run.scope).toMatchObject({ defaultList: LIST, writableLists: [LIST], requireBinding: true });
      expect(run.assignment).toBeUndefined();
    } finally { unreadable.mockRestore(); }

    // Its binding is gone (the list was removed under it), and the server restarts again.
    expect(await (await fx.todos.store()).removeLists([LIST], { neededBy: () => [] })).toMatchObject({ purged: [LIST] });
    await fx.restart();
    const again = await fx.manager.getOrResumeSession(delegate) as CodingSession;
    const run = (await again.todoRun())!;
    expect(run.scope).toEqual({ defaultList: LIST, writableLists: [LIST], readableLists: [LIST, 'task:general:default', 'project:general'], requireBinding: true });
    expect(run.assignment).toBeUndefined();
    // Through its own CLI: no list takes a write from it, its caller's, its own or a wider one.
    const attempts: Record<string, any> = {};
    fx.claude = async (_run, _lease, client) => {
      attempts.caller = await client.call('todo_add', { receipt: 'r1', items: [{ title: 'Back in the caller\'s list' }] });
      attempts.own = await client.call('todo_add', { list: `session:${delegate}`, receipt: 'r2', items: [{ title: 'A list of its own' }] });
      attempts.project = await client.call('todo_add', { list: 'project:general', receipt: 'r3', items: [{ title: 'The project\'s list' }] });
      attempts.read = await client.call('todo_list', {});
      return 'Nothing to write to.';
    };
    await fx.send(delegate, 'Carry on with the port.');
    // The caller's list was removed under it: a delegate writes a list that is
    // there, and writing a purged one would bring it back.
    expect(errorsOf(attempts.caller.json)).toMatch(/is not on file|was removed with its session/);
    expect(errorsOf(attempts.own.json)).toMatch(/outside the writable scope/);
    expect(errorsOf(attempts.project.json)).toMatch(/outside the writable scope/);
    expect(attempts.read.json).toMatchObject({ ok: true, list: LIST, counts: { total: 0 } });
    for (const list of [LIST, `session:${delegate}`, 'project:general']) expect((await fx.snapshot(list)).rev, list).toBe(0);
  }, 60_000);

  test('a session a chat merely launched, and one started on its own, own their lists', async () => {
    const launched = await fx.manager.createCodingSession({ provider: 'claude-code', projectDirectory: fx.work, parentSessionId: 'some-coordinator' });
    const own = await fx.manager.createCodingSession({ provider: 'claude-code', projectDirectory: fx.work });
    for (const id of [launched, own]) {
      // A top-level coding session is a top-level session: its own list, and General's two to add to and note on.
      const lists = [`session:${id}`, 'task:general:default', 'project:general'];
      expect((await (fx.manager.getSession(id) as CodingSession).todoRun())!.scope).toEqual({
        defaultList: `session:${id}`, writableLists: lists, readableLists: lists, requireBinding: false,
        operations: { 'task:general:default': ['add', 'note'], 'project:general': ['add', 'note'] },
      });
    }
  }, 60_000);
});

describe('a delegate bound before `outcome` became an operation of its own', () => {
  test('a coding delegate keeps the operations it was stored with: its outcome is refused and it is told why; one assigned now records its outcome', async () => {
    const NU = 'FIXTURE-CHAT-NU';
    const nu = await fx.chat(NU);
    const LIST = `session:${nu}`;
    expect(await call(chatRun(nu), 'todo_add', { receipt: 'n1', items: [{ title: 'Port the lexer' }, { title: 'Port the printer' }] })).toMatchObject({ ok: true });
    const delegate = () => fx.manager.createCodingSession({ provider: 'claude-code', projectDirectory: fx.work, parentSessionId: nu, todoDelegate: true });
    // One delegation from before the change, one made now.
    const older = await delegate();
    expect(await bindAsBefore(LIST, older, 'Port the lexer')).toMatchObject({ ok: true });
    const newer = await delegate();
    expect((await assignDelegate({ caller: chatRun(nu), runId: newer, actorId: newer, label: 'Claude Code', titles: [], element: 'Port the printer' })).error).toBeUndefined();
    expect((await fx.todos.bindingOf(newer))!.ops).toContain('outcome');

    // The server restarts on the new code; nothing rewrites a stored binding.
    await fx.restart();
    expect((await fx.todos.bindingOf(older))!.ops).toEqual([...OPERATIONS_BEFORE]);

    const seen: Record<string, Record<string, { isError: boolean; json: any }>> = {};
    fx.claude = async (run, _lease, client) => {
      const mine = run.sessionId === older ? 'Port the lexer' : 'Port the printer';
      const update = (receipt: string, change: Record<string, unknown>) => client.call('todo_update', { receipt, changes: [{ ref: mine, ...change }] });
      const calls: Record<string, { isError: boolean; json: any }> = {};
      calls.start = await update('o-start', { status: 'in_progress' });
      // How the delegate protocol closes an element: status and outcome in one change.
      calls.close = await update('o-close', { status: 'finished', outcome: 'Ported and tested.' });
      calls.alone = await update('o-alone', { outcome: 'Ported and tested.' });
      calls.snapshot = { isError: false, json: (await fx.snapshot(LIST)).elements.find((e) => e.title === mine) };
      // What the refusal tells it to do instead.
      calls.note = await update('o-note', { status: 'finished', note: 'Ported and tested.' });
      // One receipt per run: both now write, so the same receipt would be a retry of the other's batch.
      calls.outside = await client.call('todo_update', { receipt: `o-outside-${run.sessionId}`, changes: [{ ref: mine === 'Port the lexer' ? 'Port the printer' : 'Port the lexer', note: 'Seen from the other port.' }] });
      seen[run.sessionId!] = calls;
      return 'Done.';
    };
    await fx.send(older, 'Finish the port.');
    await fx.send(newer, 'Finish the port.');

    // Before the change: everything but the outcome works, and the refusal says which part was refused, why, and what to do.
    const old = seen[older];
    expect(old.start).toMatchObject({ isError: false, json: { ok: true } });
    expect(old.close.isError).toBe(true);
    expect(errorsOf(old.close.json)).toBe(`Unauthorized operation on "Port the lexer": status, outcome. ${OUTCOME_NOT_GRANTED}`);
    expect(errorsOf(old.alone.json)).toBe(`Unauthorized operation on "Port the lexer": outcome. ${OUTCOME_NOT_GRANTED}`);
    expect(OUTCOME_NOT_GRANTED).toMatch(/^Nothing was written\. This assignment was made before `outcome` became a permission of its own.*Send the change again without `outcome`: put the result in `note`/);
    // Nothing of a refused change was written: still in progress, no outcome.
    expect(old.snapshot.json).toMatchObject({ status: 'in_progress' });
    expect(old.snapshot.json.outcome).toBeUndefined();
    expect(old.note).toMatchObject({ isError: false, json: { ok: true } });
    // A write outside its own element is allowed now, and is not about an outcome.
    expect(old.outside).toMatchObject({ isError: false, json: { ok: true } });
    const lexer = (await fx.snapshot(LIST)).elements.find((e) => e.title === 'Port the lexer')!;
    expect(lexer).toMatchObject({ status: 'finished' });
    expect(lexer.outcome).toBeUndefined();
    // The closing note is there; the other run's note on this element came after it.
    expect(lexer.notes.find((n) => n.kind === 'status' && n.to === 'finished')).toMatchObject({ text: 'Ported and tested.', by: { runId: older } });
    // The stored binding was not widened by any of it.
    expect((await fx.todos.bindingOf(older))!.ops).toEqual([...OPERATIONS_BEFORE]);

    // Assigned now: the same closing change is taken.
    const now = seen[newer];
    expect(now.close).toMatchObject({ isError: false, json: { ok: true } });
    expect((await fx.snapshot(LIST)).elements.find((e) => e.title === 'Port the printer')).toMatchObject({ status: 'finished', outcome: 'Ported and tested.' });
    // A write outside its own element is allowed for a fresh assignment too.
    expect(now.outside).toMatchObject({ isError: false, json: { ok: true } });
  }, 60_000);

  test('only a delegate\'s refused outcome under such a binding is explained', async () => {
    const XI = 'FIXTURE-CHAT-XI';
    const xi = await fx.chat(XI);
    const LIST = `session:${xi}`;
    expect(await call(chatRun(xi), 'todo_add', { receipt: 'x1', items: [{ title: 'Old work' }, { title: 'New work' }] })).toMatchObject({ ok: true });
    expect(await bindAsBefore(LIST, 'run-old', 'Old work')).toMatchObject({ ok: true });
    const old = delegateTodoRun(LIST, { id: 'run-old', label: 'Old run', runId: 'run-old' });
    const assigned = await assignDelegate({ caller: chatRun(xi), runId: 'run-new', actorId: 'run-new', label: 'New run', titles: [], element: 'New work' });
    const refusal = (error: string): string => JSON.stringify({ ok: false, errors: [{ item: 0, title: 'Old work', error }] });
    const outcome = refusal('Unauthorized operation on "Old work": status, outcome');

    expect(errorsOf(JSON.parse(await explainOutcomeRefusal(old, outcome)))).toBe(`Unauthorized operation on "Old work": status, outcome. ${OUTCOME_NOT_GRANTED}`);
    // A run whose binding has `outcome`, a top-level run, and no run at all: the answer is theirs as it came.
    for (const run of [assigned.run, chatRun(xi), undefined]) expect(await explainOutcomeRefusal(run, outcome)).toBe(outcome);
    // Under the old binding: a refusal of other operations, a refusal core worded for a shared list, an acknowledgement, and text that is not JSON.
    for (const answer of [
      refusal('Unauthorized operation on "Old work": status, note'),
      refusal('Unauthorized operation on "Old work": outcome. Chat added it; in this list you may only add and note on work you did not add'),
      refusal('Unauthorized operation on "New work": note'),
      JSON.stringify({ ok: true, list: LIST, rev: 3, replayed: false, added: [], changed: [{ id: 'x', title: 'Unauthorized operation on "Old work": outcome' }], warnings: [] }),
      'Unauthorized operation on "Old work": outcome',
    ]) expect(await explainOutcomeRefusal(old, answer)).toBe(answer);
    // A title that itself ends like a refusal does not confuse it.
    const odd = refusal('Unauthorized operation on "Decide": outcome": status, note');
    expect(await explainOutcomeRefusal(old, odd)).toBe(odd);
  }, 60_000);
});

describe('a session deleted while it works', () => {
  test('its turn is stopped and waited for, and does not write the list back', async () => {
    const IOTA = 'FIXTURE-CHAT-IOTA';
    const iota = await fx.chat(IOTA);
    const LIST = `session:${iota}`;
    let deletion: Promise<boolean> | undefined;
    fx.model.say(IOTA,
      [{ name: 'todo_add', args: { receipt: 'i1', items: [{ title: 'Written before the delete' }] } }],
      // The delete arrives while the model is answering; its answer is one more write.
      () => { deletion = fx.manager.deleteSession(iota); return [{ name: 'todo_add', args: { receipt: 'i2', items: [{ title: 'Written after the delete began' }] } }]; },
      'Stopped.', 'Stopped.');
    let turnEnded = false;
    const turn = fx.send(iota, 'Go.').then(() => { turnEnded = true; }, () => { turnEnded = true; });
    await until(() => deletion !== undefined);
    expect(await deletion).toBe(true);
    // The deletion returned only after the turn had unwound.
    expect(turnEnded).toBe(true);
    await turn;
    expect(fx.manager.getSession(iota)).toBeFalsy();
    expect(await fx.snapshot(LIST)).toMatchObject({ rev: 0, elements: [] });
    expect(fx.todos.detachedLists()).toEqual([]);
  }, 60_000);

  test('a retried write, a stale delegate and a delegation from it are refused, and the list stays gone', async () => {
    const KAPPA = 'FIXTURE-CHAT-KAPPA';
    const kappa = await fx.chat(KAPPA);
    const LIST = `session:${kappa}`;
    const run = chatRun(kappa);
    const first = { receipt: 'k1', items: [{ title: 'Dig the trench' }] };
    const acknowledged = await call(run, 'todo_add', first);
    expect(acknowledged).toMatchObject({ ok: true, rev: 1, replayed: false });
    // A delegate that has finished: bound, but not running and not a stored session.
    const assigned = await assignDelegate({ caller: run, runId: 'run-gone', actorId: 'persona:digger', label: 'Digger', titles: ['Shore the trench'] });
    const delegate = assigned.run;
    expect(assigned.element).toBeTruthy();
    expect(await call(run, 'todo_add', first)).toMatchObject({ ok: true, rev: 1, replayed: true, added: acknowledged.added });

    expect(await fx.manager.deleteSession(kappa)).toBe(true);
    expect(await fx.snapshot(LIST)).toMatchObject({ rev: 0, elements: [] });
    // The retry of a write that was acknowledged: its receipt went with the list, and it is not run again.
    const retry = await call(run, 'todo_add', first);
    expect(retry.ok).toBe(false);
    expect(errorsOf(retry)).toMatch(/was removed with its session; nothing was read or written/);
    // The delegate's own writes, and a delegation it makes (a host write in its name), likewise.
    expect(errorsOf(await call(delegate, 'todo_update', { receipt: 'g1', changes: [{ ref: 'Shore the trench', note: 'Late.' }] }))).toMatch(/was removed with its session/);
    const sub = await runWithTodoRun(delegate, () => assignDelegate({ caller: delegate, runId: 'run-sub', actorId: 'persona:helper', label: 'Helper', titles: ['Carry the planks'] }));
    expect(sub.element).toBeUndefined();
    expect(sub.error).toMatch(/was removed with its session/);
    expect(await fx.todos.bindingOf('run-sub')).toBeUndefined();
    expect(await call(run, 'todo_list', {})).toMatchObject({ ok: false });
    expect(await fx.snapshot(LIST)).toMatchObject({ rev: 0, elements: [] });
  }, 60_000);

  test('a write racing the deletion never outlives it', async () => {
    // Each round: a write and the deletion of its session start together, the
    // write a varying number of event-loop turns ahead of or behind the delete.
    for (let round = 0; round < 24; round += 1) {
      const id = `race-${round}`;
      const LIST = `session:${id}`;
      const run = sessionTodoRun(id, 'Chat');
      expect(await call(run, 'todo_add', { receipt: 'seed', items: [{ title: 'Before' }] })).toMatchObject({ ok: true });
      const lead = round % 6;
      const hops = async (n: number) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };
      const write = (async () => { if (lead >= 3) await hops(lead - 3); return call(run, 'todo_add', { receipt: 'late', items: [{ title: 'During' }] }); })();
      const removal = (async () => { if (lead < 3) await hops(lead); fx.todos.revokeSession(id); return fx.todos.sessionDeleted(id); })();
      const [written, removed] = await Promise.all([write, removal]);
      expect(removed, id).toMatchObject({ list: LIST, removed: true, neededBy: [] });
      // Acknowledged before the removal, or refused: either way nothing is left behind.
      if (!written.ok) expect(errorsOf(written), id).toMatch(/was removed with its session/);
      expect(await fx.snapshot(LIST), id).toMatchObject({ rev: 0, elements: [] });
      expect((await call(run, 'todo_add', { receipt: 'after', items: [{ title: 'After' }] })).ok, id).toBe(false);
      expect((await fx.snapshot(LIST)).rev, id).toBe(0);
    }
  }, 60_000);
});

describe('the task list a directory kept before the TODO', () => {
  test('is pointed at from the session\'s snapshot while its file is there, and never read into a list', async () => {
    const LAMBDA = 'FIXTURE-CHAT-LAMBDA';
    const lambda = await fx.chat(LAMBDA);
    expect((await fx.get(`/api/todos?sessionId=${lambda}`)).body.legacyTasks).toBeUndefined();

    const file = join(fx.work, '.synagent', 'tasks.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, nextId: 4, tasks: [{ id: 1, title: 'Old one', status: 'done' }, { id: 2, title: 'Old two', status: 'done' }, { id: 3, title: 'Old three', status: 'pending' }] }));
    try {
      const snapshot = (await fx.get(`/api/todos?sessionId=${lambda}`)).body;
      expect(snapshot.legacyTasks).toEqual({ path: file, entries: 3 });
      // A pointer only: nothing of the file is in the list, and a list read by address carries no pointer.
      expect(snapshot).toMatchObject({ list: `session:${lambda}`, rev: 0, elements: [] });
      expect((await fx.get(`/api/todos/list?list=session:${lambda}`)).body.legacyTasks).toBeUndefined();
      expect((await fx.get(`/api/todos/scopes?sessionId=${lambda}`)).body.legacyTasks).toBeUndefined();
      // A session that is stored and not loaded is found by its stored directory.
      await fx.restart();
      expect(fx.manager.getSession(lambda)).toBeFalsy();
      expect((await fx.get(`/api/todos?sessionId=${lambda}`)).body.legacyTasks).toEqual({ path: file, entries: 3 });
      // A file that does not parse is still pointed at, without a count.
      writeFileSync(file, '{ not json');
      expect((await fx.get(`/api/todos?sessionId=${lambda}`)).body.legacyTasks).toEqual({ path: file });
      // A session the server has no record of has no directory to look in.
      expect((await fx.get('/api/todos?sessionId=nobody')).body.legacyTasks).toBeUndefined();
    } finally { rmSync(file, { force: true }); }
    expect((await fx.get(`/api/todos?sessionId=${lambda}`)).body.legacyTasks).toBeUndefined();
  }, 60_000);
});

