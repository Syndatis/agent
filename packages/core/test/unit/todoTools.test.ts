import { afterEach, beforeEach, expect, it } from 'vitest';

import { applyCommands } from '../../src/services/todo/commands.js';
import { derive } from '../../src/services/todo/model.js';
import { renderTodoDigest, TODO_DELEGATE_PROTOCOL, TODO_PROTOCOL } from '../../src/services/todo/prompt.js';
import { createTodoTools } from '../../src/services/todo/tools.js';
import type { TodoActor, TodoOperation } from '../../src/services/todo/types.js';

import { actor, fixture, scope, success, user } from './todoTestSupport.js';

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => { f = await fixture(); });
afterEach(async () => { await f.cleanup(); });
const call = async (name: string, args: Record<string, unknown>, by = actor, confined = false) => {
    const tool = createTodoTools(f.store, { ...scope, requireBinding: confined }, by).find(t => t.name === name)!;
    return JSON.parse(await tool.executor(args) as string);
};

it('exposes only the three dormant Tool objects with explicit lists and receipts', async () => {
    const tools = createTodoTools(f.store, scope, actor);
    expect(tools.map(t => t.name)).toEqual(['todo_list', 'todo_add', 'todo_update']);
    expect(tools.every(t => t.parameters.some(p => p.name === 'list'))).toBe(true);
    expect(tools.slice(1).every(t => t.parameters.some(p => p.name === 'receipt' && p.required))).toBe(true);
    const result = await call('todo_add', { receipt: 'flat', items: [{ title: 'Parent work' }, { title: 'Child work', parent: { item: 0 } }, { title: 'Sibling work', parent: 'Parent work' }] });
    expect(result.ok).toBe(true);
    expect(result.added).toHaveLength(3);
    expect(result.added.every((e: {id: string}) => /^td_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(e.id))).toBe(true);
    const childId = result.added[1].id;
    expect((await call('todo_update', { receipt: 'move', changes: [{ ref: childId, parent: null, position: 0 }] })).ok).toBe(true);
    expect((await f.store.read(scope.defaultList)).elements.find(e => e.id === childId)?.parent).toBeNull();
    expect((await call('todo_add', { list: 'project:test', receipt: 'project', items: [{ title: 'Project work' }] })).ok).toBe(true);
    expect((await f.store.read(scope.defaultList)).elements).toHaveLength(3);
    expect((await call('todo_add', { list: 'project:elsewhere', receipt: 'wrong', items: [{ title: 'Wrong work' }] })).ok).toBe(false);
});

it('names every failing item and writes none', async () => {
    const result = await call('todo_add', { receipt: 'invalid', items: [{ title: 'Valid work' }, { title: 'B6: parser' }, { title: 'N5 - retry' }, { title: 'Step 3' }] });
    expect(result.ok).toBe(false);
    expect(result.errors.map((e: {item: number}) => e.item)).toEqual([1, 2, 3]);
    expect((await f.store.read(scope.defaultList)).elements).toEqual([]);
    const schema = await call('todo_add', { receipt: 'schema', items: [{ title: 'Good work', status: 'blocked' }, { title: 'Other work', children: [] }] });
    expect(schema.errors.map((e: {item: number}) => e.item)).toEqual([0, 1]);
});

it('gives a delegate its whole list, bounded by the operations its binding holds', async () => {
    success(await f.apply([{ type: 'add', title: 'Root work' }, { type: 'add', title: 'Assignment work', parent: { item: 0 } }, { type: 'add', title: 'Sibling work', parent: { item: 0 } }, { type: 'bind', runId: 'delegate', ref: 'Assignment work', ops: ['add', 'note', 'status', 'move', 'prerequisite', 'update'] }], user));
    const delegate: TodoActor = { kind: 'agent', id: 'worker', label: 'Worker', runId: 'delegate' };
    expect((await call('todo_list', {}, delegate, true)).outline).toContain('Sibling work');
    // Its caller's plan is the work: elements outside its own assignment are
    // writable with the operations it holds.
    expect((await call('todo_update', { receipt: 'sibling-note', changes: [{ ref: 'Sibling work', note: 'Finding' }] }, delegate, true)).ok).toBe(true);
    // Its own assignment cannot be moved out of the list.
    expect((await call('todo_update', { receipt: 'move-assignment', changes: [{ ref: 'Assignment work', parent: null }] }, delegate, true)).ok).toBe(false);
    expect((await call('todo_add', { receipt: 'delegate-child', items: [{ title: 'Own child' }] }, delegate, true)).ok).toBe(true);
    const own = (await f.store.read(scope.defaultList)).elements.find(e => e.title === 'Own child')!;
    // Moving an element it added anywhere in the list is fine now; another list is not.
    expect((await call('todo_update', { receipt: 'reparent', changes: [{ ref: own.id, parent: 'Sibling work' }] }, delegate, true)).ok).toBe(true);
    // A delegate run with no binding gets the standard delegate set, so a note
    // is allowed; the binding's own ops bound it again once it has one.
    expect((await call('todo_update', { receipt: 'missing-binding', changes: [{ ref: own.id, note: 'Finding' }] }, { ...delegate, runId: 'unknown' }, true)).ok).toBe(true);
    expect((await call('todo_add', { list: 'project:test', receipt: 'other-list', items: [{ title: 'Other work' }] }, delegate)).ok).toBe(false);
    expect((await f.apply([{ type: 'bind', runId: 'new-run', ref: own.id, ops: ['note'] }], delegate)).ok).toBe(false);
    success(await f.apply([{ type: 'bind', runId: 'notes-only', ref: own.id, ops: ['note'] }], user));
    const notesOnly = { ...delegate, runId: 'notes-only' };
    expect((await call('todo_update', { receipt: 'no-status', changes: [{ ref: own.id, status: 'in_progress' }] }, notesOnly)).ok).toBe(false);
    expect((await call('todo_update', { receipt: 'own-note', changes: [{ ref: own.id, note: 'Verified finding' }] }, notesOnly)).ok).toBe(true);
});

it('rolls ancestor activity up without commitment and never resumes holds or finishes parents', async () => {
    success(await f.apply([{ type: 'add', title: 'Outer work' }, { type: 'add', title: 'Held work', parent: { item: 0 }, status: 'postponed', note: 'Waiting' }, { type: 'add', title: 'Child work', parent: { item: 1 } }]));
    success(await f.apply([{ type: 'update', ref: 'Child work', status: 'in_progress' }]));
    let list = await f.store.read(scope.defaultList);
    expect(list.elements.find(e => e.title === 'Outer work')).toMatchObject({ status: 'new', committed: false });
    expect(list.elements.find(e => e.title === 'Held work')).toMatchObject({ status: 'postponed', committed: false });
    expect(derive(list.elements, list.elements.find(e => e.title === 'Child work')!).onHold).toBe(true);
    success(await f.apply([{ type: 'update', ref: 'Child work', status: 'finished', note: 'Outcome' }]));
    list = await f.store.read(scope.defaultList);
    expect(list.elements.find(e => e.title === 'Held work')?.status).toBe('postponed');
    expect(derive(list.elements, list.elements.find(e => e.title === 'Held work')!).allChildrenClosed).toBe(true);
});

it('refuses blocked starts, closed-ancestor starts and parent finish over open children', async () => {
    success(await f.apply([{ type: 'add', title: 'Prerequisite work' }, { type: 'add', title: 'Parent work', requires: ['Prerequisite work'] }, { type: 'add', title: 'Child work', parent: { item: 1 } }]));
    expect((await f.apply([{ type: 'update', ref: 'Child work', status: 'in_progress' }])).ok).toBe(false);
    success(await f.apply([{ type: 'update', ref: 'Prerequisite work', status: 'finished' }]));
    expect((await f.apply([{ type: 'update', ref: 'Parent work', status: 'finished' }])).ok).toBe(false);
    success(await f.apply([{ type: 'update', ref: 'Parent work', status: 'rejected', note: 'Not needed' }]));
    const before = await f.store.read(scope.defaultList);
    expect((await f.apply([{ type: 'update', ref: 'Child work', status: 'in_progress' }])).ok).toBe(false);
    expect(await f.store.read(scope.defaultList)).toEqual(before);
    expect(before.elements.find(e => e.title === 'Parent work')?.status).toBe('rejected');
});

it('parks running descendants and cascades dropped work by each child commitment', async () => {
    success(await f.apply([{ type: 'add', title: 'Parent work' }, { type: 'add', title: 'Running child', parent: { item: 0 }, status: 'in_progress' }, { type: 'add', title: 'New child', parent: { item: 0 } }]));
    success(await f.apply([{ type: 'update', ref: 'Parent work', status: 'postponed', note: 'Wait' }]));
    expect((await f.store.read(scope.defaultList)).elements.find(e => e.title === 'Running child')?.status).toBe('planned');
    success(await f.apply([{ type: 'update', ref: 'Parent work', status: 'rejected', note: 'Drop this approach' }]));
    const list = await f.store.read(scope.defaultList);
    expect(list.elements.find(e => e.title === 'Parent work')?.status).toBe('cancelled');
    expect(list.elements.find(e => e.title === 'Running child')?.status).toBe('cancelled');
    expect(list.elements.find(e => e.title === 'New child')?.status).toBe('rejected');
});

it('protects user and other-agent prerequisites and refuses cross-list links', async () => {
    success(await f.apply([{ type: 'add', title: 'Prerequisite work' }, { type: 'add', title: 'Dependent work', requires: ['Prerequisite work'] }], user));
    const removal = [{ type: 'update' as const, ref: 'Dependent work', removeRequires: ['Prerequisite work'], note: 'No longer needed' }];
    expect((await f.apply(removal)).ok).toBe(false);
    success(await f.apply(removal, user));
    success(await f.apply([{ type: 'update', ref: 'Dependent work', addRequires: ['Prerequisite work'] }]));
    expect((await f.apply(removal, { ...actor, runId: 'other-run' })).ok).toBe(false);
    expect((await f.apply([{ ...removal[0], note: undefined }])).ok).toBe(false);
    success(await f.apply(removal));
    success(await applyCommands(f.store, scope, actor, { list: 'project:test', receipt: 'cross', items: [{ type: 'add', title: 'Other list work' }] }));
    const target = (await f.store.read('project:test')).elements[0].id;
    expect((await f.apply([{ type: 'update', ref: 'Dependent work', addRequires: [target] }])).ok).toBe(false);
});

it('allows reopening and writes a system note to the direct dependent outside the assignment', async () => {
    success(await f.apply([{ type: 'add', title: 'Assigned prerequisite', status: 'finished' }, { type: 'add', title: 'Sibling dependent', requires: ['Assigned prerequisite'] }, { type: 'bind', runId: 'delegate', ref: 'Assigned prerequisite', ops: ['status', 'note'] }], user));
    const result = await call('todo_update', { receipt: 'reopen', changes: [{ ref: 'Assigned prerequisite', status: 'new' }] }, { ...actor, runId: 'delegate' });
    expect(result.ok).toBe(true);
    const list = await f.store.read(scope.defaultList);
    expect(list.elements.find(e => e.title === 'Assigned prerequisite')?.status).toBe('new');
    expect(list.elements.find(e => e.title === 'Sibling dependent')).toMatchObject({ status: 'new', notes: [expect.objectContaining({ by: expect.objectContaining({ kind: 'system' }) })] });
});

it('appends attributed notes in order and replays a tool write without duplicating them', async () => {
    success(await f.apply([{ type: 'add', title: 'Tracked work' }]));
    const args = { receipt: 'note-retry', changes: [{ ref: 'Tracked work', status: 'in_progress', note: 'Started checking' }] };
    expect((await call('todo_update', args)).ok).toBe(true);
    expect((await call('todo_update', args)).replayed).toBe(true);
    success(await f.apply([{ type: 'update', ref: 'Tracked work', note: 'User finding' }], user));
    const result = await call('todo_update', { receipt: 'owned', changes: [{ ref: 'Tracked work', status: 'in_progress' }] }, { ...actor, runId: 'second-run' });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain('owned by');
    const e = (await f.store.read(scope.defaultList)).elements[0];
    expect(e.notes.map(n => [n.seq, n.by.kind])).toEqual([[1, 'agent'], [2, 'user']]);
});

it('pages outlines, folds closed subtrees and caps digest and protocol text', async () => {
    for (let batch = 0; batch < 6; batch++) success(await f.apply(Array.from({ length: 50 }, (_, i) => ({ type: 'add' as const, title: `Work item ${batch * 50 + i}` }))));
    const list = await f.store.read(scope.defaultList);
    expect(renderTodoDigest(list).length).toBeLessThanOrEqual(1200);
    expect(TODO_PROTOCOL.length).toBeLessThanOrEqual(1300);
    expect(TODO_DELEGATE_PROTOCOL).toContain('you may change any element of this list');
    expect(TODO_DELEGATE_PROTOCOL).toContain('go under your assignment');
    const page = await call('todo_list', { lineCap: 2 });
    expect(page.outline.split('\n')).toHaveLength(2);
    expect(page.nextOffset).toBe(2);
    expect((await call('todo_list', { offset: 2, lineCap: 2 })).outline).not.toBe(page.outline);
    success(await f.apply([{ type: 'add', title: 'Closed parent' }, { type: 'add', title: 'Closed child', parent: { item: 0 }, status: 'finished' }, { type: 'update', ref: 'Closed parent', status: 'finished' }]));
    expect((await call('todo_list', {})).outline).not.toContain('Closed child');
    expect((await call('todo_list', { root: 'Closed parent' })).outline).toContain('Closed child');
    expect((await call('todo_list', { root: 'Closed parent', foldClosed: false })).outline).toContain('Closed child');
});

it('an add grant cannot smuggle status, note or prerequisite writes', async () => {
    success(await f.apply([{ type: 'add', title: 'Assignment work' }, { type: 'add', title: 'Prerequisite work' }, { type: 'bind', runId: 'add-only', ref: 'Assignment work', ops: ['add'] }], user));
    const delegate = { ...actor, runId: 'add-only' };
    for (const item of [{ title: 'Status child', status: 'in_progress' }, { title: 'Note child', note: 'Finding' }, { title: 'Linked child', requires: ['Prerequisite work'] }]) {
        expect((await call('todo_add', { receipt: item.title, items: [item] }, delegate, true)).ok).toBe(false);
    }
    expect((await f.store.read(scope.defaultList)).elements).toHaveLength(2);
    expect((await call('todo_add', { receipt: 'plain', items: [{ title: 'Plain child' }] }, delegate, true)).ok).toBe(true);
});

it('position inserts and moves retain ids and deterministic sibling order', async () => {
    success(await f.apply([{ type: 'add', title: 'First work' }, { type: 'add', title: 'Last work' }, { type: 'add', title: 'Middle work', position: 1 }]));
    const list = await f.store.read(scope.defaultList);
    expect(list.elements.map(e => [e.title, e.position])).toEqual([['First work', 0], ['Middle work', 1], ['Last work', 2]]);
    const id = list.elements[2].id;
    success(await f.apply([{ type: 'update', ref: id, position: 0 }]));
    expect((await f.store.read(scope.defaultList)).elements.map(e => e.title)).toEqual(['Last work', 'First work', 'Middle work']);
});

it('accepts the design status aliases and stores only canonical statuses', async () => {
    expect((await call('todo_add', { receipt: 'aliases', items: [{ title: 'Analyzed work', status: 'analyzed' }, { title: 'Scoped work', status: 'scoped/analyzed' }, { title: 'Running work', status: 'in progress' }] })).ok).toBe(true);
    expect((await f.store.read(scope.defaultList)).elements.map(e => e.status)).toEqual(['scoped', 'scoped', 'in_progress']);
});

it('refuses position-only assignment moves and root adds, and allows a child under a sibling', async () => {
    success(await f.apply([{ type: 'add', title: 'Root work' }, { type: 'add', title: 'Sibling alpha', parent: { item: 0 } }, { type: 'add', title: 'Assignment work', parent: { item: 0 } }, { type: 'add', title: 'Sibling beta', parent: { item: 0 } }, { type: 'bind', runId: 'confined', ref: 'Assignment work', ops: ['add', 'move', 'note', 'status'] }], user));
    const delegate = { ...actor, runId: 'confined' };
    const before = await f.store.read(scope.defaultList);
    for (const command of [
        { type: 'update' as const, ref: 'Assignment work', position: 0 },
        { type: 'add' as const, title: 'Escaped root', parent: null },
    ]) {
        const result = await f.apply([command], delegate);
        expect(result.ok).toBe(false);
        expect(await f.store.read(scope.defaultList)).toEqual(before);
    }
    // A child under a sibling element is the caller's plan too: allowed.
    success(await f.apply([{ type: 'add', title: 'Sibling child', parent: 'Sibling beta' }], delegate));
    success(await f.apply([{ type: 'add', title: 'Own first child' }, { type: 'add', title: 'Own second child', parent: 'Assignment work', position: 0 }], delegate));
    const after = await f.store.read(scope.defaultList);
    expect(after.elements.filter(e => before.elements.some(old => old.id === e.id))).toEqual(before.elements);
    expect(after.elements.filter(e => e.parent === before.elements.find(e => e.title === 'Assignment work')!.id).map(e => e.title)).toEqual(['Own second child', 'Own first child']);
});

it('requires a binding by default for a run, and a host grant for list reads', async () => {
    success(await f.apply([{ type: 'add', title: 'Private work' }]));
    const strict = { defaultList: scope.defaultList, writableLists: [scope.defaultList] };
    const result = await applyCommands(f.store, strict, actor, { receipt: 'unbound', items: [{ type: 'update', ref: 'Private work', status: 'finished' }] });
    expect(JSON.stringify(result)).toContain('No assignment binding');
    success(await applyCommands(f.store, strict, user, { receipt: 'user', items: [{ type: 'update', ref: 'Private work', note: 'User can edit' }] }));
    success(await applyCommands(f.store, { defaultList: 'project:other', writableLists: ['project:other'] }, user, { receipt: 'private', items: [{ type: 'add', title: 'Other project secret' }] }));
    const list = createTodoTools(f.store, strict, actor)[0];
    const refused = JSON.parse(await list.executor({ list: 'project:other' }) as string);
    expect(refused).toMatchObject({ ok: false, errors: [{ item: -1, error: 'List is outside the readable scope' }] });
    expect(JSON.stringify(refused)).not.toContain('Other project secret');
    const allowed = createTodoTools(f.store, { ...strict, readableLists: ['project:other'] }, actor)[0];
    expect(JSON.parse(await allowed.executor({ list: 'project:other' }) as string).outline).toContain('Other project secret');
});

it('enforces sibling title uniqueness on add, rename and move, retaining the original tree', async () => {
    success(await f.apply([{ type: 'add', title: 'Parent alpha' }, { type: 'add', title: 'Same work', parent: { item: 0 } }, { type: 'add', title: 'Other work', parent: { item: 0 } }, { type: 'add', title: 'Parent beta' }, { type: 'add', title: 'Same work', parent: { item: 3 } }]));
    const before = await f.store.read(scope.defaultList);
    const betaChild = before.elements.find(e => e.title === 'Same work' && e.parent === before.elements.find(e => e.title === 'Parent beta')!.id)!;
    for (const command of [
        { type: 'add' as const, title: 'SAME WORK', parent: 'Parent alpha' },
        { type: 'update' as const, ref: 'Other work', title: 'Same work' },
        { type: 'update' as const, ref: betaChild.id, parent: 'Parent alpha' },
    ]) {
        expect(JSON.stringify(await f.apply([command]))).toContain('Sibling title already exists');
        expect(await f.store.read(scope.defaultList)).toEqual(before);
    }
});

it('records nested finished work top-down but refuses open adds and moves below closed work', async () => {
    success(await f.apply([{ type: 'add', title: 'Outer done', status: 'finished' }, { type: 'add', title: 'Inner done', parent: { item: 0 }, status: 'finished' }, { type: 'add', title: 'Open work' }]));
    const before = await f.store.read(scope.defaultList);
    for (const command of [{ type: 'add' as const, title: 'New child', parent: 'Outer done' }, { type: 'update' as const, ref: 'Open work', parent: 'Outer done' }]) {
        expect((await f.apply([command])).ok).toBe(false);
        expect(await f.store.read(scope.defaultList)).toEqual(before);
    }
});

it('keeps field and outcome edit history with the actual actor', async () => {
    success(await f.apply([{ type: 'add', title: 'Original work', details: 'Old details', doneWhen: 'Old condition' }]));
    success(await f.apply([{ type: 'update', ref: 'Original work', title: 'Renamed work', details: 'New details', doneWhen: 'New condition', outcome: 'First outcome', note: 'Closing' }]));
    success(await f.apply([{ type: 'update', ref: 'Renamed work', outcome: 'Corrected outcome', note: 'Correction' }], user));
    const e = (await f.store.read(scope.defaultList)).elements[0];
    expect(e).toMatchObject({ title: 'Renamed work', details: 'New details', doneWhen: 'New condition', outcome: 'Corrected outcome' });
    for (const text of ['title was: Original work', 'details was: Old details', 'doneWhen was: Old condition']) expect(e.notes.find(n => n.text.startsWith(text))?.by).toEqual(actor);
    expect(e.notes.find(n => n.text.includes('outcome was: First outcome; now: Corrected outcome'))?.by).toEqual(user);
    expect(e.notes.at(-1)?.text).toBe('Correction');
});

it('allows a blocked owner to restate its status with a note, but refuses a blocked finish', async () => {
    success(await f.apply([{ type: 'add', title: 'Prerequisite work', status: 'finished' }, { type: 'add', title: 'Dependent work', requires: ['Prerequisite work'], status: 'in_progress' }]));
    success(await f.apply([{ type: 'update', ref: 'Prerequisite work', status: 'new' }]));
    success(await f.apply([{ type: 'update', ref: 'Dependent work', status: 'in_progress', note: 'Still going' }]));
    expect(JSON.stringify(await f.apply([{ type: 'update', ref: 'Dependent work', status: 'finished' }]))).toContain('blocked by');
    const outline = await call('todo_list', { root: 'Dependent work', notes: 'latest' });
    expect(outline.outline).toContain('blocked: waits for Prerequisite work');
    expect(outline.outline).toContain('Planner: Still going');
    expect(outline.counts.blocked).toBe(1);
});

it('notifies only the direct dependent when a finished prerequisite is cancelled', async () => {
    success(await f.apply([{ type: 'add', title: 'Prerequisite work', status: 'finished' }, { type: 'add', title: 'Dependent work', requires: ['Prerequisite work'] }, { type: 'add', title: 'Dependent child', parent: { item: 1 } }]));
    success(await f.apply([{ type: 'update', ref: 'Prerequisite work', status: 'cancelled', note: 'Discarded outcome' }]));
    const list = await f.store.read(scope.defaultList);
    expect(list.elements.find(e => e.title === 'Dependent work')?.notes.at(-1)?.text).toBe('Prerequisite "Prerequisite work" changed from finished to cancelled');
    expect(list.elements.find(e => e.title === 'Dependent child')?.notes).toHaveLength(0);
});

it('prevents ownership bypass through a two-command restart and permits the user to intervene', async () => {
    success(await f.apply([{ type: 'add', title: 'Running work', status: 'in_progress' }]));
    const other = { ...actor, runId: 'other' };
    const before = await f.store.read(scope.defaultList);
    const result = await f.apply([{ type: 'update', ref: 'Running work', status: 'planned', note: 'Take over' }, { type: 'update', ref: 'Running work', status: 'in_progress' }], other);
    expect(JSON.stringify(result)).toContain('owned by');
    expect(await f.store.read(scope.defaultList)).toEqual(before);
    success(await f.apply([{ type: 'update', ref: 'Running work', status: 'postponed', note: 'User stopped work' }], user));
});

it('restating the parent preserves position and a rolled-up parent never self-reverts', async () => {
    success(await f.apply([{ type: 'add', title: 'Parent work' }, { type: 'add', title: 'First child', parent: { item: 0 } }, { type: 'add', title: 'Second child', parent: { item: 0 } }]));
    success(await f.apply([{ type: 'update', ref: 'First child', parent: 'Parent work' }]));
    expect((await f.store.read(scope.defaultList)).elements.find(e => e.title === 'First child')?.position).toBe(0);
    success(await f.apply([{ type: 'update', ref: 'First child', status: 'in_progress' }, { type: 'update', ref: 'First child', status: 'new', note: 'Back out' }]));
    expect((await f.store.read(scope.defaultList)).elements.find(e => e.title === 'Parent work')).toMatchObject({ status: 'in_progress', committed: false });
});

it('prints closed work only as closed, and keeps running work, blockers and questions ahead of backlog', async () => {
    success(await f.apply(Array.from({ length: 40 }, (_, i) => ({ type: 'add' as const, title: `Backlog work ${i}` }))));
    success(await f.apply([{ type: 'add', title: 'Active work', status: 'in_progress' }, { type: 'add', title: 'Prerequisite work', status: 'rejected', note: 'Not needed' }, { type: 'add', title: 'Blocked work', requires: ['Prerequisite work'] }, { type: 'add', title: 'Held work', status: 'postponed', note: 'Which format should we use?' }, { type: 'add', title: 'Done child', parent: { item: 3 }, status: 'finished' }, { type: 'add', title: 'Rejected dependent', requires: ['Prerequisite work'], status: 'rejected', note: 'Dropped' }]));
    const list = await f.store.read(scope.defaultList);
    const digest = renderTodoDigest(list);
    expect(digest).toContain('Working on: Active work');
    expect(digest).toContain('Blocked: Blocked work');
    expect(digest).toContain('Which format should we use?');
    expect(digest).not.toContain('On hold: Held work › Done child');
    expect(digest).not.toContain('Blocked: Rejected dependent');
    expect(digest).toContain('Closed work: 3.');
    expect(digest.length).toBeLessThanOrEqual(1200);
    for (const line of digest.split('\n').filter(line => line.includes('[td_'))) {
        expect(line).toMatch(/\[td_[0-9a-f-]{36}\]/);
        expect(list.elements.some(e => line.includes(`${e.title} [${e.id}]`))).toBe(true);
    }
    const outline = await call('todo_list', { notes: 'none', foldClosed: false });
    expect(outline.counts.blocked).toBe(1);
    expect(outline.outline.split('\n').find((line: string) => line.includes('Done child'))).not.toContain('on hold');
    expect(outline.outline.split('\n').find((line: string) => line.includes('Rejected dependent'))).not.toContain('blocked:');
    const assignment = list.elements.find(e => e.title === 'Active work')!;
    expect(renderTodoDigest(list, { assignmentId: assignment.id })).toContain(`Your element: Active work [${assignment.id}]`);
});

it('bounds note lines and uses the same refusal shape for malformed headers', async () => {
    success(await f.apply([{ type: 'add', title: 'Long note work', note: 'Long note '.repeat(200).trim() }]));
    const page = await call('todo_list', { lineCap: 2 });
    expect(page.outline.length).toBeLessThan(500);
    expect(page.nextOffset).toBe(2);
    const invalid = await call('todo_add', { items: [] });
    expect(invalid.ok).toBe(false);
    expect(invalid.errors).toHaveLength(2);
    for (const error of invalid.errors) expect(error).toMatchObject({ item: -1, title: scope.defaultList, error: expect.any(String) });
});

it('enforces batch and prerequisite caps', async () => {
    expect(JSON.stringify(await f.apply(Array.from({ length: 51 }, (_, i) => ({ type: 'add' as const, title: `Over batch ${i}` }))))).toContain('50 adds');
    success(await f.apply(Array.from({ length: 22 }, (_, i) => ({ type: 'add' as const, title: `Limit work ${i}` }))));
    expect(JSON.stringify(await f.apply(Array.from({ length: 41 }, () => ({ type: 'update' as const, ref: 'Limit work 0', note: 'Too many updates' }))))).toContain('40 updates');
    success(await f.apply([{ type: 'update', ref: 'Limit work 0', addRequires: Array.from({ length: 20 }, (_, i) => `Limit work ${i + 1}`) }]));
    const before = await f.store.read(scope.defaultList);
    expect(JSON.stringify(await f.apply([{ type: 'update', ref: 'Limit work 0', addRequires: ['Limit work 21'] }]))).toContain('20 prerequisites');
    expect(await f.store.read(scope.defaultList)).toEqual(before);
});

it('returns final titles for every changed element, including roll-up and renamed items', async () => {
    const added = await call('todo_add', { receipt: 'titles', items: [{ title: 'Parent work' }, { title: 'Child work', parent: { item: 0 } }] });
    const [parent, child] = added.added;
    const result = await call('todo_update', { receipt: 'start-renamed', changes: [{ ref: child.id, status: 'in_progress' }, { ref: child.id, title: 'Renamed child' }] });
    expect(result.changed).toEqual([{ id: parent.id, title: parent.title }, { id: child.id, title: 'Renamed child' }]);
    success(await f.apply([{ type: 'update', ref: child.id, note: 'Later finding' }]));
    const retry = await call('todo_update', { receipt: 'start-renamed', changes: [{ ref: child.id, status: 'in_progress' }, { ref: child.id, title: 'Renamed child' }] });
    expect(retry).toEqual({ ...result, replayed: true, currentRev: 3 });
});

it.each(['id', 'title'])('explains cross-list prerequisites and moves named by %s without writing either list', async form => {
    const foreign = await call('todo_add', { list: 'project:test', receipt: 'foreign', items: [{ title: 'Foreign prerequisite' }] });
    const ref = form === 'id' ? foreign.added[0].id : 'foreign prerequisite';
    await call('todo_add', { receipt: 'local', items: [{ title: 'Local work' }] });
    const before = await Promise.all([f.store.read(scope.defaultList), f.store.read('project:test')]);
    const changes = await f.store.changes();
    const attempts: Array<[string, Record<string, unknown>]> = [
        ['todo_add', { items: [{ title: 'New work', parent: ref }] }],
        ['todo_add', { items: [{ title: 'New work', requires: [ref] }] }],
        ['todo_update', { changes: [{ ref: 'Local work', parent: ref }] }],
        ['todo_update', { changes: [{ ref: 'Local work', addRequires: [ref] }] }],
        ['todo_update', { changes: [{ ref: 'Local work', removeRequires: [ref], note: 'Remove dependency' }] }],
        ['todo_update', { changes: [{ ref, parent: 'Local work' }] }],
        ['todo_update', { changes: [{ ref, note: 'Wrong destination list' }] }],
    ];
    for (const [i, [tool, args]] of attempts.entries()) {
        const result = await call(tool, { ...args, receipt: `cross-list-${i}` });
        expect(result.ok).toBe(false);
        expect(result.errors[0].error).toContain('belongs to another list');
        expect(result.errors[0].error).toContain('cross-list prerequisites and moves are not supported');
        expect(result.errors[0].error).not.toContain('read todo_list again');
        expect(await Promise.all([f.store.read(scope.defaultList), f.store.read('project:test')])).toEqual(before);
        expect(await f.store.changes()).toEqual(changes);
    }
    const unknown = await call('todo_update', { receipt: 'unknown', changes: [{ ref: 'Local work', parent: 'Absent everywhere' }] });
    expect(unknown.errors[0].error).toContain('Unknown element');
    expect(unknown.errors[0].error).not.toContain('another list');
});

it('does not say that a list the caller cannot read holds an element of that name', async () => {
    const stranger = { defaultList: 'session:stranger', writableLists: ['session:stranger'], requireBinding: false };
    success(await applyCommands(f.store, stranger, { kind: 'agent', id: 'stranger', label: 'Stranger' }, { receipt: 'secret', items: [{ type: 'add', title: 'Secret project plan' }] }));
    await call('todo_add', { receipt: 'local', items: [{ title: 'Local work' }] });
    const probe = await call('todo_update', { receipt: 'probe', changes: [{ ref: 'Local work', addRequires: ['Secret project plan'] }] });
    expect(probe.ok).toBe(false);
    expect(probe.errors[0].error).toContain('Unknown element');
    expect(probe.errors[0].error).not.toContain('another list');
});

it('limits an unbound run, per list, to the granted operations on elements it did not add', async () => {
    const other: TodoActor = { kind: 'agent', id: 'chat-b', label: 'Chat B' };
    const mine: TodoActor = { kind: 'agent', id: 'chat-a', label: 'Chat A' };
    const shared = { defaultList: 'session:chat-a', writableLists: ['session:chat-a', 'project:test'], requireBinding: false, operations: { 'project:test': ['add', 'note'] as const } };
    const write = (by: TodoActor, items: Parameters<typeof applyCommands>[3]['items'], list = 'project:test') => applyCommands(f.store, shared, by, { list, receipt: crypto.randomUUID(), items });
    success(await write(other, [{ type: 'add', title: 'Release the panel' }, { type: 'add', title: 'Announce the release', requires: ['Release the panel'] }]));
    const before = JSON.stringify(await f.store.read('project:test'));

    // Status, position, parent, prerequisites and fields of another session's element: refused, nothing written.
    for (const change of [
        { status: 'cancelled' as const, note: 'Not needed for my investigation.' }, { status: 'in_progress' as const }, { position: 1 }, { parent: 'Announce the release' },
        { addRequires: ['Announce the release'] }, { title: 'Release something else' }, { doneWhen: 'Never' }, { details: 'Changed details' }, { outcome: 'Someone else decided' },
    ]) {
        const refused = await write(mine, [{ type: 'update', ref: 'Release the panel', ...change }]);
        expect(refused.ok, JSON.stringify(change)).toBe(false);
        if (!refused.ok) expect(refused.errors[0].error).toMatch(/Unauthorized operation on "Release the panel": .*Chat B added it; in this list you may only add and note/);
    }
    const unlink = await write(mine, [{ type: 'update', ref: 'Announce the release', removeRequires: ['Release the panel'], note: 'Unblock it.' }]);
    expect(unlink.ok).toBe(false);
    expect(JSON.stringify(await f.store.read('project:test'))).toBe(before);

    // An add, beside it and beneath it, and a note on it: allowed.
    success(await write(mine, [{ type: 'add', title: 'Draft the notes' }, { type: 'add', title: 'Check the installer', parent: 'Release the panel' }]));
    success(await write(mine, [{ type: 'update', ref: 'Release the panel', note: 'The installer check is mine.' }]));
    // What it added itself is its own: status, position, prerequisites, fields.
    success(await write(mine, [
        { type: 'update', ref: 'Check the installer', status: 'in_progress', addRequires: [] },
        { type: 'update', ref: 'Draft the notes', position: 0, addRequires: ['Release the panel'], title: 'Draft the release notes' },
    ]));
    const list = await f.store.read('project:test');
    // Starting work under another session's element does not roll its status up: that status is still Chat B's.
    expect(list.elements.find(e => e.title === 'Release the panel')).toMatchObject({ status: 'new', createdBy: { id: 'chat-b' } });
    expect(list.elements.find(e => e.title === 'Release the panel')!.notes.map(n => [n.by.label, n.kind])).toEqual([['Chat A', 'note']]);
    // Dropping its own element does not reach through to work somebody else put under it.
    success(await write(other, [{ type: 'add', title: 'Sign the installer', parent: 'Check the installer' }]));
    const cascade = await write(mine, [{ type: 'update', ref: 'Check the installer', status: 'cancelled', note: 'Dropped.' }]);
    expect(cascade.ok).toBe(false);
    if (!cascade.ok) expect(cascade.errors[0].error).toMatch(/Unauthorized operation on "Sign the installer": status/);

    // The list it owns, and a list with no grant named, are as before.
    success(await write(other, [{ type: 'add', title: 'Private to B' }], 'session:chat-a'));
    success(await write(mine, [{ type: 'update', ref: 'Private to B', status: 'rejected', note: 'Mine to drop: this is my list.' }], 'session:chat-a'));
    // A bound delegate is confined by its binding, not by this.
    const base = await f.apply([{ type: 'add', title: 'Assignment' }], user);
    success(base);
    success(await f.apply([{ type: 'bind', runId: 'run-d', ref: 'Assignment', ops: ['add', 'status', 'note'] }], user));
    const delegate: TodoActor = { kind: 'agent', id: 'd', label: 'Delegate', runId: 'run-d' };
    success(await applyCommands(f.store, { ...scope, operations: { 'session:test': ['note'] } }, delegate, { receipt: 'd1', items: [{ type: 'update', ref: 'Assignment', status: 'in_progress' }] }));
});

it('a delegate starting work rolls its ancestors up, outside its assignment too', async () => {
    success(await f.apply([{ type: 'add', title: 'Caller plan' }, { type: 'add', title: 'Delegated part', parent: { item: 0 } }], user));
    success(await f.apply([{ type: 'bind', runId: 'run-roll', ref: 'Delegated part', ops: ['add', 'status', 'note'] }], user));
    const delegate: TodoActor = { kind: 'agent', id: 'roll', label: 'Delegate', runId: 'run-roll' };
    success(await applyCommands(f.store, scope, delegate, { receipt: 'roll-1', items: [{ type: 'add', title: 'First step', status: 'in_progress' }] }));
    const list = await f.store.read(scope.defaultList);
    expect(list.elements.find(e => e.title === 'Delegated part')?.status).toBe('in_progress');
    // The caller's plan is the work: the element it started work under moves too.
    expect(list.elements.find(e => e.title === 'Caller plan')?.status).toBe('in_progress');
});

it('checks add grants at the list boundary, including roots and children of its own elements', async () => {
    success(await f.apply([{ type: 'add', title: 'My existing work' }]));
    success(await applyCommands(f.store, scope, actor, { list: 'project:test', receipt: 'seed-project', items: [{ type: 'add', title: 'Project work' }] }));
    const restricted = { ...scope, operations: { 'session:test': ['note'] as const, 'project:test': ['add'] as const } };
    const before = await f.store.read(scope.defaultList);
    for (const parent of [null, 'My existing work']) {
        const refused = await applyCommands(f.store, restricted, actor, { receipt: crypto.randomUUID(), items: [{ type: 'add', title: 'Forbidden work', parent }] });
        expect(refused).toMatchObject({ ok: false, errors: [{ error: 'Unauthorized operation on this list: add' }] });
    }
    expect(await f.store.read(scope.defaultList)).toEqual(before);
    success(await applyCommands(f.store, restricted, actor, { list: 'project:test', receipt: 'allowed-project', items: [{ type: 'add', title: 'Allowed project work' }] }));
});

it.each(['list', 'binding'] as const)('keeps outcome separate from note in a %s grant', async (kind) => {
    success(await f.apply([{ type: 'add', title: 'Another session work' }], user));
    const write = async (ops: TodoOperation[], changes: Parameters<typeof applyCommands>[3]['items']) => {
        const runId = `outcome-${crypto.randomUUID()}`;
        if (kind === 'binding') success(await f.apply([{ type: 'bind', runId, ref: 'Another session work', ops }], user));
        return applyCommands(f.store, { ...scope, operations: { [scope.defaultList]: ops } },
            kind === 'binding' ? { ...actor, runId } : actor, { receipt: crypto.randomUUID(), items: changes });
    };
    success(await write(['note'], [{ type: 'update', ref: 'Another session work', note: 'A finding.' }]));
    for (const extra of [{}, { note: 'Also a note.' }]) {
        const before = await f.store.read(scope.defaultList);
        const refused = await write(['note'], [{ type: 'update', ref: 'Another session work', outcome: 'Not my decision.', ...extra }]);
        expect(refused.ok).toBe(false);
        if (!refused.ok) expect(refused.errors[0].error).toContain('outcome');
        const after = await f.store.read(scope.defaultList);
        expect(after.elements).toEqual(before.elements);
    }
    success(await write(['outcome'], [{ type: 'update', ref: 'Another session work', outcome: 'An authorized outcome.' }]));
    expect((await f.store.read(scope.defaultList)).elements[0].outcome).toBe('An authorized outcome.');
    const refusedNote = await write(['outcome'], [{ type: 'update', ref: 'Another session work', note: 'Not an outcome.' }]);
    expect(refusedNote.ok).toBe(false);
});

