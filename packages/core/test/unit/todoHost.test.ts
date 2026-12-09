import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';

import { applyCommands } from '../../src/services/todo/commands.js';
import {
  appendTodoProtocol, assignDelegate, assignmentTitle, createHostedTodoTools, delegateTodoRun, getTodoRun, releaseDelegateWork, runWithTodoRun,
  setTodoHost, todoDigestFor, topLevelTodoRun, trackedTodoRuns, trackTodoRun, withTodoDigest, type TodoRun,
} from '../../src/services/todo/host.js';
import { TODO_DELEGATE_PROTOCOL, TODO_PROTOCOL } from '../../src/services/todo/prompt.js';

import { fixture } from './todoTestSupport.js';

describe('TODO host', () => {
  let todo: Awaited<ReturnType<typeof fixture>>;
  const changes: Array<{ list: string; rev: number }> = [];
  const tools = Object.fromEntries(createHostedTodoTools().map((t) => [t.name, t]));
  const call = async (run: TodoRun | undefined, name: string, args: Record<string, unknown>) =>
    JSON.parse(String(await runWithTodoRun(run, () => tools[name].executor(args))));
  let n = 0;
  const receipt = () => `r-${n += 1}`;

  beforeAll(async () => {
    todo = await fixture();
    setTodoHost({ store: async () => todo.store, runningRunIds: () => new Set(trackedTodoRuns()), changed: (list, rev) => { changes.push({ list, rev }); } });
  });
  afterEach(() => { changes.length = 0; });
  afterAll(async () => { setTodoHost(undefined); await todo.cleanup(); });

  test('a call with no run named by the host is refused, and nothing is inferred', async () => {
    const answer = await call(undefined, 'todo_add', { receipt: receipt(), items: [{ title: 'Write the routes' }] });
    expect(answer.ok).toBe(false);
    expect(answer.errors[0].error).toMatch(/No TODO list is bound to this run/);
    expect(changes).toEqual([]);
  });

  test('a top-level run writes its own list and the host hears of each change once', async () => {
    const chat = topLevelTodoRun('chat-1', 'Chat');
    const added = await call(chat, 'todo_add', { receipt: 'same', items: [{ title: 'Write the routes' }] });
    expect(added).toMatchObject({ ok: true, list: 'session:chat-1', rev: 1 });
    expect(changes).toEqual([{ list: 'session:chat-1', rev: 1 }]);
    // An exact retry is acknowledged and announces nothing: it changed nothing.
    expect(await call(chat, 'todo_add', { receipt: 'same', items: [{ title: 'Write the routes' }] })).toMatchObject({ ok: true, replayed: true });
    expect(changes).toHaveLength(1);
    // Nor does a read, though its answer carries a list and a revision.
    expect(await call(chat, 'todo_list', {})).toMatchObject({ ok: true, list: 'session:chat-1', rev: 1 });
    expect(changes).toHaveLength(1);
    // Another session's list is outside its scope, whatever the model passes.
    const other = await call(chat, 'todo_add', { list: 'session:chat-2', receipt: receipt(), items: [{ title: 'Trespass on a list' }] });
    expect(other.ok).toBe(false);
    expect(other.errors[0].error).toMatch(/outside the writable scope/);
  });

  test('a delegate gets its element and binding in one transaction, and may write its whole list', async () => {
    const chat = topLevelTodoRun('chat-3', 'Chat');
    await call(chat, 'todo_add', { receipt: receipt(), items: [{ title: 'Ship the panel' }, { title: 'Write the release notes' }] });
    const before = (await todo.store.read('session:chat-3')).rev;
    const assigned = await assignDelegate({ caller: chat, runId: 'run-a', actorId: 'persona:reviewer', label: 'Reviewer', titles: ['Review the panel'], details: 'Read the diff.' });
    expect(assigned.error).toBeUndefined();
    expect(assigned.element?.title).toBe('Review the panel');
    const list = await todo.store.read('session:chat-3');
    // One revision for the element and the binding together.
    expect(list.rev).toBe(before + 1);
    expect(await todo.store.binding('run-a')).toMatchObject({ list: 'session:chat-3', elementId: assigned.element!.id });
    expect(assigned.run.scope.requireBinding).toBe(true);
    expect(assigned.run.actor).toMatchObject({ kind: 'agent', runId: 'run-a', label: 'Reviewer' });

    const own = await call(assigned.run, 'todo_update', { receipt: receipt(), changes: [{ ref: 'Review the panel', status: 'in_progress' }] });
    expect(own.ok).toBe(true);
    const child = await call(assigned.run, 'todo_add', { receipt: receipt(), items: [{ title: 'Check the hide button' }] });
    expect(child.ok).toBe(true);
    expect((await todo.store.read('session:chat-3')).elements.find((e) => e.title === 'Check the hide button')?.parent).toBe(assigned.element!.id);
    // The caller's plan is the work: an element outside its own assignment is
    // writable, whatever the assignment element holds.
    const sibling = await call(assigned.run, 'todo_update', { receipt: receipt(), changes: [{ ref: 'Write the release notes', note: 'Seen from the review.' }] });
    expect(sibling.ok).toBe(true);
    expect((await todo.store.read('session:chat-3')).elements.find((e) => e.title === 'Write the release notes')?.notes.at(-1)?.text).toBe('Seen from the review.');
    // A root element stays out of reach: its own work nests under its assignment.
    const root = await call(assigned.run, 'todo_add', { receipt: receipt(), items: [{ title: 'A root of its own', parent: null }] });
    expect(root.ok).toBe(false);
    expect(root.errors[0].error).toMatch(/cannot add a root/);
    // Reads are not confined.
    expect((await call(assigned.run, 'todo_list', {})).outline).toContain('Write the release notes');
    // Asking again for the same run returns the same binding: it is immutable.
    const again = await assignDelegate({ caller: chat, runId: 'run-a', actorId: 'persona:reviewer', label: 'Reviewer', titles: ['Something else'] });
    expect(again.element?.id).toBe(assigned.element!.id);
  });

  test('a delegate without a binding writes the one list it was handed, adding at the root', async () => {
    const unbound = delegateTodoRun('session:chat-3', { id: 'persona:coder', label: 'Coder', runId: 'run-unbound' });
    const answer = await call(unbound, 'todo_add', { receipt: receipt(), items: [{ title: 'Carried on after a restart' }] });
    expect(answer).toMatchObject({ ok: true, list: 'session:chat-3' });
    const element = (await todo.store.read('session:chat-3')).elements.find((e) => e.title === 'Carried on after a restart');
    expect(element?.parent).toBeNull();
    expect(element?.createdBy).toMatchObject({ runId: 'run-unbound' });
    // Still one list only: another session's is refused.
    expect(await call(unbound, 'todo_add', { list: 'session:chat-2', receipt: receipt(), items: [{ title: 'Trespass' }] }))
      .toMatchObject({ ok: false, errors: [expect.objectContaining({ error: expect.stringMatching(/outside the writable scope/) })] });
  });

  test('a delegate without an assignment may delegate inside its own list', async () => {
    const chat = topLevelTodoRun('chat-unassigned', 'Chat');
    await call(chat, 'todo_add', { receipt: receipt(), items: [{ title: 'Existing caller work' }] });
    const caller = delegateTodoRun(chat.scope.defaultList, { id: 'persona:coder', label: 'Coder', runId: 'no-assignment' });
    // It writes its list, so it may bind an element of that list — and only there.
    const claimed = await assignDelegate({ caller, runId: 'claim-without-assignment', actorId: 'codex', label: 'Codex', titles: ['Unconfined work'], element: 'Existing caller work' });
    expect(claimed.element?.title).toBe('Existing caller work');
    expect(await todo.store.binding('claim-without-assignment')).toMatchObject({ list: 'session:chat-unassigned' });
    // A list it does not write is still refused.
    const elsewhere = await assignDelegate({ caller: delegateTodoRun('session:other', { id: 'persona:coder', label: 'Coder', runId: 'r2' }), runId: 'wrong-list', actorId: 'codex', label: 'Codex', titles: ['x'], element: 'Existing caller work' });
    expect(elsewhere.element).toBeUndefined();
  });

  test('a newly assigned delegate can record its outcome', async () => {
    const chat = topLevelTodoRun('chat-outcome', 'Chat');
    const assigned = await assignDelegate({ caller: chat, runId: 'outcome-run', actorId: 'codex', label: 'Codex', titles: ['Check the outcome grant'] });
    expect(assigned.error).toBeUndefined();
    expect((await todo.store.binding('outcome-run'))?.ops).toContain('outcome');
    expect(await call(assigned.run, 'todo_update', { receipt: receipt(), changes: [{ ref: assigned.element!.id, outcome: 'Verified the grant.' }] })).toMatchObject({ ok: true });
    expect((await todo.store.read(chat.scope.defaultList)).elements[0].outcome).toBe('Verified the grant.');
  });

  test('a nested delegation goes under the caller\'s own assignment; a title already in the list gets a suffix', async () => {
    const chat = topLevelTodoRun('chat-4', 'Chat');
    const outer = await assignDelegate({ caller: chat, runId: 'run-outer', actorId: 'persona:orchestrator', label: 'Orchestrator', titles: ['Review the parser'] });
    const inner = await assignDelegate({ caller: outer.run, runId: 'run-inner', actorId: 'codex', label: 'Codex', titles: ['Review the parser'] });
    expect(inner.error).toBeUndefined();
    const list = await todo.store.read('session:chat-4');
    const element = list.elements.find((e) => e.id === inner.element!.id)!;
    expect(element.parent).toBe(outer.element!.id);
    expect(element.title).not.toBe('Review the parser');
    expect(element.title).toContain('Review the parser');
  });

  test('a sub-delegate is bound with no more operations than its caller', async () => {
    const chat = topLevelTodoRun('chat-narrow', 'Chat');
    await call(chat, 'todo_add', { receipt: receipt(), items: [{ title: 'Narrow assignment' }] });
    // A caller bound before `outcome` existed: its binding keeps the operations it was stored with.
    const bind = await applyCommands(todo.store, { defaultList: 'session:chat-narrow', writableLists: ['session:chat-narrow'], requireBinding: false },
      { kind: 'user', id: 'user', label: 'User' }, { receipt: receipt(), items: [{ type: 'bind', runId: 'run-narrow', ref: 'Narrow assignment', ops: ['add', 'status', 'note'] }] });
    expect(bind.ok).toBe(true);
    const element = (await todo.store.read('session:chat-narrow')).elements[0];
    const caller = delegateTodoRun('session:chat-narrow', { id: 'persona:old', label: 'Old delegate', runId: 'run-narrow' }, element.id);
    const sub = await assignDelegate({ caller, runId: 'run-narrow-sub', actorId: 'codex', label: 'Codex', titles: ['Narrow sub-assignment'] });
    expect(sub.error).toBeUndefined();
    expect((await todo.store.binding('run-narrow-sub'))?.ops).toEqual(['add', 'status', 'note']);
    const outcome = await call(sub.run, 'todo_update', { receipt: receipt(), changes: [{ ref: sub.element!.id, outcome: 'Decided for the caller.' }] });
    expect(outcome.ok).toBe(false);
  });

  test('an element named from the caller\'s task list is refused with where it is and what to do', async () => {
    const own = topLevelTodoRun('chat-wide', 'Chat');
    const chat: TodoRun = { ...own, scope: { ...own.scope, writableLists: [own.scope.defaultList, 'task:proj:t1'] } };
    await call(chat, 'todo_add', { list: 'task:proj:t1', receipt: receipt(), items: [{ title: 'Pin workflow inputs' }] });
    const refused = await assignDelegate({ caller: chat, runId: 'run-wide', actorId: 'codex', label: 'Codex', titles: [], element: 'Pin workflow inputs' });
    expect(refused.element).toBeUndefined();
    expect(refused.error).toMatch(/is in the list task:proj:t1, not in session:chat-wide.*leave out "todo"/);
  });

  test('an existing element can be the assignment, when it is open and in the caller\'s list', async () => {
    const chat = topLevelTodoRun('chat-5', 'Chat');
    await call(chat, 'todo_add', { receipt: receipt(), items: [{ title: 'Measure the cold start' }, { title: 'Closed already', status: 'new' }] });
    await call(chat, 'todo_update', { receipt: receipt(), changes: [{ ref: 'Closed already', status: 'finished' }] });
    const bound = await assignDelegate({ caller: chat, runId: 'run-existing', actorId: 'codex', label: 'Codex', titles: ['ignored'], element: 'Measure the cold start' });
    expect(bound.element?.title).toBe('Measure the cold start');
    expect((await todo.store.read('session:chat-5')).elements).toHaveLength(2);
    expect((await assignDelegate({ caller: chat, runId: 'run-closed', actorId: 'codex', label: 'Codex', titles: [], element: 'Closed already' })).error).toMatch(/finished/);
    expect((await assignDelegate({ caller: chat, runId: 'run-missing', actorId: 'codex', label: 'Codex', titles: [], element: 'No such element' })).error).toMatch(/Unknown element/);
    // A delegate writes its whole list, so it may hand out any open element of
    // it — including one outside its own assignment, once it is open again.
    await call(chat, 'todo_update', { receipt: receipt(), changes: [{ ref: 'Closed already', status: 'planned' }] });
    const handed = await assignDelegate({ caller: bound.run, runId: 'run-outside', actorId: 'codex', label: 'Codex', titles: [], element: 'Closed already' });
    expect(handed.element?.title).toBe('Closed already');
    expect(await todo.store.binding('run-outside')).toMatchObject({ list: 'session:chat-5' });
  });

  test('what an ended delegate left in progress goes back to planned, and its caller can then settle it', async () => {
    const chat = topLevelTodoRun('chat-6', 'Chat');
    const delegate = await assignDelegate({ caller: chat, runId: 'run-left', actorId: 'codex', label: 'Codex', titles: ['Profile the decoder'] });
    await call(delegate.run, 'todo_update', { receipt: receipt(), changes: [{ ref: 'Profile the decoder', status: 'in_progress' }] });
    // While the delegate owns it, its caller cannot change its status.
    const early = await call(chat, 'todo_update', { receipt: receipt(), changes: [{ ref: 'Profile the decoder', status: 'cancelled', note: 'Taking it back.' }] });
    expect(early.ok).toBe(false);
    expect(early.errors[0].error).toMatch(/owned by Codex/);
    expect(await releaseDelegateWork(delegate.run, 'Codex ended with this still in progress.')).toEqual(['Profile the decoder']);
    const element = (await todo.store.read('session:chat-6')).elements[0];
    expect(element.status).toBe('planned');
    expect(element.owner).toBeUndefined();
    expect(element.notes.at(-1)).toMatchObject({ text: 'Codex ended with this still in progress.', by: { kind: 'system' } });
    // Nothing left to release; and the caller now decides.
    expect(await releaseDelegateWork(delegate.run, 'again')).toEqual([]);
    expect(await call(chat, 'todo_update', { receipt: receipt(), changes: [{ ref: 'Profile the decoder', status: 'cancelled', note: 'The run stopped; not needed now.' }] })).toMatchObject({ ok: true });
  });

  test('titles: the first usable candidate, else a name for the assignment', () => {
    expect(assignmentTitle(['', 'Step 3', 'Review the store\nand more'], 'Codex')).toBe('Review the store');
    expect(assignmentTitle([undefined, 'B6: parser'], 'Codex')).toBe('Assignment for Codex');
    expect(assignmentTitle(['x'.repeat(300)], 'Codex').length).toBeLessThanOrEqual(120);
  });

  test('the digest goes with an input and names a delegate\'s element; an empty list has none', async () => {
    expect(await todoDigestFor(topLevelTodoRun('chat-empty', 'Chat'))).toBeUndefined();
    expect(withTodoDigest('Hello', undefined)).toBe('Hello');
    const chat = topLevelTodoRun('chat-3', 'Chat');
    const digest = await todoDigestFor(chat);
    expect(digest).toContain('TODO now (session:chat-3');
    expect(withTodoDigest('Hello', digest)).toBe(`Hello\n\n<todo-digest>\n${digest}\n</todo-digest>`);
    const run = delegateTodoRun('session:chat-3', { id: 'persona:reviewer', label: 'Reviewer', runId: 'run-a' }, (await todo.store.binding('run-a'))!.elementId);
    expect(await todoDigestFor(run)).toMatch(/^Your element: Review the panel/);
  });

  test('the protocol is a fixed section, added once; a delegate gets the short one', () => {
    const prompt = appendTodoProtocol(appendTodoProtocol('Base.'));
    expect(prompt).toBe(`Base.\n\n## TODO\n${TODO_PROTOCOL}`);
    expect(appendTodoProtocol('Base.', true)).toBe(`Base.\n\n## TODO\n${TODO_DELEGATE_PROTOCOL}`);
  });

  test('a run in progress is not stale while the host reports it alive', async () => {
    const release = trackTodoRun('run-a');
    expect(trackedTodoRuns()).toContain('run-a');
    release();
    release();
    expect(trackedTodoRuns()).not.toContain('run-a');
    expect(getTodoRun()).toBeUndefined();
  });
});
