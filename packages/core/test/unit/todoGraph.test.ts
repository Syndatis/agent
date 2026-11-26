import { afterEach, beforeEach, expect, it } from 'vitest';

import { blockers, validateGraph } from '../../src/services/todo/graph.js';
import type { TodoElement } from '../../src/services/todo/types.js';

import { actor, fixture, success } from './todoTestSupport.js';

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => { f = await fixture(); });
afterEach(async () => { await f.cleanup(); });

it('rejects direct, transitive, ancestor, descendant and reparenting cycles', async () => {
    success(await f.apply([{ type: 'add', title: 'Alpha work' }, { type: 'add', title: 'Beta work' }, { type: 'add', title: 'Gamma work' }]));
    success(await f.apply([{ type: 'update', ref: 'Alpha work', addRequires: ['Beta work'] }, { type: 'update', ref: 'Beta work', addRequires: ['Gamma work'] }]));
    for (const command of [
        { type: 'update' as const, ref: 'Gamma work', addRequires: ['Alpha work'] },
        { type: 'update' as const, ref: 'Beta work', addRequires: ['Beta work'] },
        { type: 'update' as const, ref: 'Beta work', parent: 'Alpha work' },
        { type: 'update' as const, ref: 'Alpha work', parent: 'Beta work' },
    ]) expect((await f.apply([command])).ok).toBe(false);
    success(await f.apply([{ type: 'add', title: 'Parent work' }, { type: 'add', title: 'Child work', parent: { item: 0 } }]));
    for (const [ref, target] of [['Parent work', 'Child work'], ['Child work', 'Parent work']]) expect((await f.apply([{ type: 'update', ref, addRequires: [target] }])).ok).toBe(false);
});

it('detects a combined cycle between cousin branches', async () => {
    success(await f.apply([{ type: 'add', title: 'Branch alpha' }, { type: 'add', title: 'Leaf alpha', parent: { item: 0 } }, { type: 'add', title: 'Branch beta' }, { type: 'add', title: 'Leaf beta', parent: { item: 2 } }]));
    success(await f.apply([{ type: 'update', ref: 'Branch alpha', addRequires: ['Leaf beta'] }]));
    const result = await f.apply([{ type: 'update', ref: 'Branch beta', addRequires: ['Leaf alpha'] }]);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain('Cycle');
});

it('500 seeded random commands never leave a cyclic graph or partial refusal', async () => {
    success(await f.apply(Array.from({ length: 12 }, (_, i) => ({ type: 'add' as const, title: `Work item ${i}` }))));
    let seed = 8128;
    const random = () => { seed = (1664525 * seed + 1013904223) >>> 0; return seed; };
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < 500; i++) {
        const a = `Work item ${Math.floor(random() / 65536) % 12}`;
        const b = `Work item ${Math.floor(random() / 65536) % 12}`;
        const before = await f.store.read('session:test');
        const result = await f.apply([i % 2 ? { type: 'update', ref: a, parent: i % 7 ? b : null } : { type: 'update', ref: a, addRequires: [b] }]);
        const after = await f.store.read('session:test');
        expect(feasible(after.elements)).toBe(true);
        if (result.ok) accepted++;
        else { rejected++; expect(after).toEqual(before); }
    }
    expect(accepted).toBeGreaterThan(0);
    expect(rejected).toBeGreaterThan(0);
}, 30_000); // 500 store transactions: ~3 s idle, past 10 s on a loaded machine

it('checks 2000 elements and 4000 links', () => {
    const elements: TodoElement[] = Array.from({ length: 2000 }, (_, i) => ({ id: `e${i}`, title: `Work item ${i}`, parent: null, position: i, status: 'new', notes: [], requires: [], committed: false, origin: 'agent', createdBy: actor, createdAt: '', updatedAt: '', statusSince: '' }));
    let links = 0;
    for (let i = 1; i < elements.length && links < 4000; i++) for (let gap = 1; gap <= 3 && gap <= i && links < 4000; gap++) {
        elements[i].requires.push({ id: `link${links++}`, target: `e${i - gap}`, by: actor });
    }
    expect(links).toBe(4000);
    validateGraph(elements);
});

it('reopening a prerequisite blocks dependents without rewriting their status', async () => {
    success(await f.apply([{ type: 'add', title: 'Prerequisite work', status: 'finished' }, { type: 'add', title: 'Dependent work', requires: ['Prerequisite work'], status: 'in_progress' }]));
    success(await f.apply([{ type: 'update', ref: 'Prerequisite work', status: 'new' }]));
    const list = await f.store.read('session:test');
    const dependent = list.elements.find(e => e.title === 'Dependent work')!;
    expect(dependent.status).toBe('in_progress');
    expect(blockers(list.elements, dependent.id)).toHaveLength(1);
    expect(dependent.notes.at(-1)?.by.kind).toBe('system');
    expect(dependent.notes.at(-1)?.text).toContain('reopened');
});

function feasible(elements: TodoElement[]): boolean {
    const started = new Set<string>();
    const finished = new Set<string>();
    for (;;) {
        let moved = false;
        for (const e of elements) {
            if (!started.has(e.id) && (!e.parent || started.has(e.parent)) && e.requires.every(r => finished.has(r.target))) {
                started.add(e.id); moved = true;
            }
            if (started.has(e.id) && !finished.has(e.id) && elements.filter(child => child.parent === e.id).every(child => finished.has(child.id))) {
                finished.add(e.id); moved = true;
            }
        }
        if (!moved) return finished.size === elements.length;
    }
}

it('refuses depth nine and names the self-parented element', async () => {
    success(await f.apply(Array.from({ length: 8 }, (_, i) => ({ type: 'add' as const, title: `Depth work ${i}`, ...(i ? { parent: { item: i - 1 } } : {}) }))));
    const tooDeep = await f.apply([{ type: 'add', title: 'Depth work eight', parent: 'Depth work 7' }]);
    expect(JSON.stringify(tooDeep)).toContain('Depth exceeds 8');
    const self = await f.apply([{ type: 'update', ref: 'Depth work 0', parent: 'Depth work 0' }]);
    expect(self).toMatchObject({ ok: false, errors: [{ error: 'Hierarchy cycle involving \"Depth work 0\"' }] });
});
