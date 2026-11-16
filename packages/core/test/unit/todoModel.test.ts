import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { derive, isClosed, transition, validateTitle } from '../../src/services/todo/model.js';
import { TODO_STATUSES, type TodoActor, type TodoElement, type TodoStatus } from '../../src/services/todo/types.js';

import { fixture, success } from './todoTestSupport.js';

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => { f = await fixture(); });
afterEach(async () => { await f.cleanup(); });

const actor: TodoActor = { kind: 'agent', id: 'worker', label: 'Worker', runId: 'run-one' };
function element(status: TodoStatus): TodoElement {
    return { id: 'td_test', title: 'Build parser', status, parent: null, position: 0, notes: [], requires: [], committed: ['planned', 'in_progress', 'cancelled', 'finished'].includes(status), origin: 'agent', createdBy: actor, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', statusSince: '2026-01-01T00:00:00Z' };
}

// D17 rows and columns: new, scoped, planned, in_progress, postponed, rejected, cancelled, finished.
const expectedStatuses = [
    ['new', 'scoped', 'planned', 'in_progress', 'postponed', 'rejected', 'cancelled', 'finished'],
    ['new', 'scoped', 'planned', 'in_progress', 'postponed', 'rejected', 'cancelled', 'finished'],
    ['new', 'scoped', 'planned', 'in_progress', 'postponed', 'cancelled', 'cancelled', 'finished'],
    ['new', 'scoped', 'planned', 'in_progress', 'postponed', 'cancelled', 'cancelled', 'finished'],
    ['new', 'scoped', 'planned', 'in_progress', 'postponed', 'rejected', 'cancelled', 'finished'],
    ['new', 'scoped', 'planned', 'in_progress', 'postponed', 'rejected', 'cancelled', 'finished'],
    ['new', 'scoped', 'planned', 'in_progress', 'postponed', 'cancelled', 'cancelled', 'finished'],
    ['new', 'scoped', 'planned', 'in_progress', 'postponed', 'cancelled', 'cancelled', 'finished'],
];
const reasons = ['00001110', '00001110', '00001110', '11101110', '00000110', '00001010', '00001100', '00001110'];
const commitments = ['00110001', '00110001', '11111111', '11111111', '00110001', '00110001', '11111111', '11111111'];
const reopenWarnings = ['00000000', '00000000', '00000000', '00000000', '00000000', '11111000', '11111000', '11111000'];

describe('D17 literal transition matrix through applyCommands', () => {
    for (const [row, from] of TODO_STATUSES.entries()) it(`all destinations from ${from}`, async () => {
        for (const [column, to] of TODO_STATUSES.entries()) {
            const title = `Work from ${from} to ${to}`;
            success(await f.apply([{ type: 'add', title, doneWhen: 'Checks pass' }], actor));
            if (from === 'cancelled') success(await f.apply([{ type: 'update', ref: title, status: 'planned' }], actor));
            if (from !== 'new') success(await f.apply([{ type: 'update', ref: title, status: from, note: 'Set up source state' }], actor));
            if (reasons[row][column] === '1') {
                const before = await f.store.read('session:test');
                const refused = await f.apply([{ type: 'update', ref: title, status: to }], actor);
                expect(refused.ok, `${from} → ${to} without reason`).toBe(false);
                expect(JSON.stringify(refused)).toContain('reason');
                expect(await f.store.read('session:test')).toEqual(before);
            }
            const result = await f.apply([{ type: 'update', ref: title, status: to, note: 'Reason and outcome' }], actor);
            success(result);
            const stored = (await f.store.read('session:test')).elements.find(e => e.title === title)!;
            expect(stored.status, `${from} → ${to}`).toBe(expectedStatuses[row][column]);
            expect(stored.committed).toBe(commitments[row][column] === '1');
            expect(stored.owner).toEqual(column === 3 ? actor : undefined);
            expect(result.warnings.some(w => w.includes('Reopening'))).toBe(reopenWarnings[row][column] === '1');
            expect(result.warnings.some(w => w.includes('postponed to finished'))).toBe(row === 4 && column === 7);
        }
    });
});

it('requires a reason for parking, dropping, and backing out of running work', () => {
    for (const to of ['postponed', 'rejected', 'cancelled'] as const) expect(() => transition(element('new'), to, actor)).toThrow('reason');
    for (const to of ['new', 'scoped', 'planned'] as const) expect(() => transition(element('in_progress'), to, actor)).toThrow('reason');
});
it('does not grant a second run ownership', () => {
    const e = { ...element('in_progress'), owner: actor };
    expect(() => transition(e, 'in_progress', { ...actor, runId: 'run-two' })).toThrow('owned by Worker');
    expect(() => transition(e, 'in_progress', actor)).not.toThrow();
});
it.each(['B6', 'B6: parser', 'N5 - retry', 'Step 3', 'Step 3: parser', 'Step 3 - retry', 'Step3', 'Phase 2', 'Task 12', 'Item 7', 'Part 3', 'Stage 2', '123', '1. Parser', '2) Tests', '[B6] parser', '(B6) parser', 'B6, parser', 'B6 / parser', 'B1000', 'ENG-4521'])('refuses code title %s', title => expect(() => validateTitle(title)).toThrow('Name the work'));
it.each(['S3 bucket migration', 'Q4 quantization', 'P0 regression', 'x86 build', 'S3-compatible storage backend', 'x86-64 build', 'IPv6-only listener', 'GPT-4.1 fallback', 'v2.0 migration', 'H264-encoder crash', 'Py3.12 support', 'M1-specific crash', 'Q4-2026 roadmap'])('accepts technical title %s', title => expect(() => validateTitle(title)).not.toThrow());
it('derives hold, all children closed, blocked and stale without storing a status', () => {
    const parent = { ...element('postponed'), id: 'parent' };
    const child = { ...element('in_progress'), parent: parent.id, owner: actor };
    const prerequisite = { ...element('rejected'), id: 'prerequisite' };
    child.requires = [{ id: 'link', target: prerequisite.id, by: actor }];
    const state = derive([parent, child, prerequisite], child, Date.parse('2026-01-02T00:00:00Z'), new Set());
    expect(state).toEqual({ blocked: true, blockers: ['prerequisite'], onHold: true, allChildrenClosed: false, stale: true });
    expect(derive([{ ...child, parent: null }], { ...child, parent: null }, Date.now(), new Set(['run-one'])).stale).toBe(false);
    child.status = 'finished';
    expect(derive([parent, child], parent).allChildrenClosed).toBe(true);
    expect(isClosed(parent.status)).toBe(false);
});

it('does not claim stale when the host has not supplied run state', () => {
    const e = element('in_progress');
    expect(derive([e], e).stale).toBe(false);
});

it('warns for missing done-when through the store', async () => {
    const result = await f.apply([{ type: 'add', title: 'Scoped work', status: 'scoped' }, { type: 'add', title: 'Planned work', status: 'planned' }]);
    success(result);
    expect(result.warnings).toEqual(['"Scoped work": scoped without done-when', '"Planned work": planned without done-when']);
});

it('honours cancellation reasons and records finished and rolled-up work as cancelled', async () => {
    success(await f.apply([{ type: 'add', title: 'Quick work', status: 'finished' }, { type: 'add', title: 'Parent work' }, { type: 'add', title: 'Child work', parent: { item: 1 }, status: 'in_progress' }, { type: 'add', title: 'Unstarted work' }]));
    let list = await f.store.read('session:test');
    const parent = list.elements.find(e => e.title === 'Parent work')!;
    expect(parent.committed).toBe(false);
    expect(derive(list.elements, parent, Date.now() + 3 * 3600000, new Set(['run-planner'])).stale).toBe(false);
    const result = await f.apply(['Quick work', 'Parent work', 'Unstarted work'].map(ref => ({ type: 'update', ref, status: 'cancelled', note: 'User cancelled this work' })));
    success(result);
    list = await f.store.read('session:test');
    expect(list.elements.map(e => e.status)).toEqual(['cancelled', 'cancelled', 'cancelled', 'cancelled']);
    expect(result.warnings.join(' ')).not.toContain('never planned or started');
});

it('enforces title length independently of the tool schema', () => {
    expect(() => validateTitle('ab')).toThrow('3 to 120');
    expect(() => validateTitle('a'.repeat(121))).toThrow('3 to 120');
    expect(() => validateTitle('a'.repeat(120))).not.toThrow();
});
