import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { ancestors, blockers, createGraphIndex, inSubtree, validateGraph } from './graph.js';
import { hasWorkHistory, isClosed, sameActor, transition, validateTitle } from './model.js';
import { DELEGATE_OPERATIONS } from './ops.js';
import { transactTodo, type TodoStore } from './store.js';
import { TODO_STATUSES, type TodoActor, type TodoBatch, type TodoCommand, type TodoElement, type TodoFailure, type TodoNote, type TodoOperation, type TodoResult, type TodoScope } from './types.js';

const ref = z.string().trim().min(1);
const note = z.string().trim().min(1).max(2000);
const position = z.number().int().min(0).max(2000);
const status = z.enum([...TODO_STATUSES, 'analyzed', 'scoped/analyzed', 'in progress']).transform(value => value === 'analyzed' || value === 'scoped/analyzed' ? 'scoped' : value === 'in progress' ? 'in_progress' : value);
const fields = { status: status.optional(), note: note.optional(), title: z.string().trim().max(120), details: z.string().max(2000).optional(), doneWhen: z.string().max(500).optional(), position: position.optional() };
export const todoCommandSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('add'), ...fields, parent: z.union([ref, z.null(), z.object({ item: z.number().int().min(0) }).strict()]).optional(), requires: z.array(ref).max(20).optional() }).strict(),
    z.object({ type: z.literal('update'), ...fields, title: fields.title.optional(), ref, outcome: note.optional(), parent: ref.nullable().optional(), addRequires: z.array(ref).max(20).optional(), removeRequires: z.array(ref).max(20).optional() }).strict(),
    z.object({ type: z.literal('bind'), runId: ref, ref, ops: z.array(z.enum(['add', 'update', 'status', 'note', 'outcome', 'move', 'prerequisite'])).min(1) }).strict(),
]);
const system: TodoActor = { kind: 'system', id: 'todo', label: 'TODO service' };

class UnknownElementError extends Error {
    constructor(readonly reference: string) {
        super(`Unknown element "${reference}" in this list; read todo_list again`);
    }
}

export function resolveElement(elements: TodoElement[], reference: string): TodoElement {
    const exact = elements.find(e => e.id === reference);
    if (exact) return exact;
    const matches = elements.filter(e => e.title.toLocaleLowerCase() === reference.toLocaleLowerCase());
    if (!matches.length) throw new UnknownElementError(reference);
    if (matches.length !== 1) throw new Error(`Ambiguous title "${reference}"; use one of ${matches.map(e => e.id).join(', ')}`);
    return matches[0];
}

function append(element: TodoElement, by: TodoActor, kind: TodoNote['kind'], text: string, from?: TodoElement['status']): void {
    const at = new Date().toISOString();
    element.notes.push({ id: randomUUID(), seq: (element.notes.at(-1)?.seq ?? 0) + 1, at, by, kind, text, ...(from ? { from, to: element.status } : {}) });
    element.updatedAt = at;
}

export async function applyCommands(store: TodoStore, scope: TodoScope, actor: TodoActor, batch: TodoBatch): Promise<TodoResult> {
    const errors: TodoFailure[] = [];
    const fail = (item: number, title: string, error: unknown) => errors.push({ item, title, error: error instanceof Error ? error.message : String(error) });
    const listId = batch?.list ?? scope.defaultList;
    if (!scope.writableLists.includes(listId)) return { ok: false, errors: [{ item: -1, title: listId, error: 'List is outside the writable scope' }] };
    if (!batch || typeof batch.receipt !== 'string' || !batch.receipt.trim() || batch.receipt.length > 200 || !Array.isArray(batch.items) || !batch.items.length || batch.items.length > 90) {
        return { ok: false, errors: [{ item: -1, title: listId, error: 'A receipt and a nonempty command batch are required (at most 50 adds and 40 updates)' }] };
    }
    const commands: (TodoCommand | undefined)[] = [];
    batch.items.forEach((item, i) => {
        const parsed = todoCommandSchema.safeParse(item);
        if (parsed.success) commands.push(parsed.data);
        else { commands.push(undefined); fail(i, item && typeof item === 'object' ? ('title' in item ? String(item.title) : 'ref' in item ? String(item.ref) : String(i)) : String(i), parsed.error.issues.map(e => `${e.path.join('.')}: ${e.message}`).join('; ')); }
    });
    if (commands.filter(c => c?.type === 'add').length > 50 || commands.filter(c => c?.type === 'update').length > 40) fail(-1, listId, 'Batch exceeds 50 adds or 40 updates');
    if (errors.some(e => e.item === -1)) return { ok: false, errors };
    try {
        return await transactTodo(store, listId, actor, { ...batch, items: commands.map((c, i) => c ?? batch.items[i]) }, async tx => {
            const { list, binding } = tx;
            if (binding && binding.list !== listId) {
                return { ok: false, errors: [{ item: -1, title: listId, error: 'No assignment binding for this run and list' }] };
            }
            // A delegate (`requireBinding`) writes the one list it was handed,
            // bound to an element or not: with a binding its binding's
            // operations govern, without one the standard delegate set. Any
            // other run keeps the rule it had.
            const delegate = scope.requireBinding === true;
            if (!binding && !delegate && scope.requireBinding === undefined && actor.runId) {
                return { ok: false, errors: [{ item: -1, title: listId, error: 'No assignment binding for this run and list' }] };
            }
            const confined = Boolean(binding) || delegate;
            // A delegate writes a list that is there. A purged (or never
            // created) list has no row at revision 0, and writing it would
            // bring it back under a run that has no caller plan left.
            if (delegate && !binding && list.rev === 0) {
                return { ok: false, errors: [{ item: -1, title: listId, error: `${listId} is not on file; a delegate writes a list its caller has` }] };
            }
            const granted: readonly TodoOperation[] | undefined = binding
                ? binding.ops
                : delegate ? DELEGATE_OPERATIONS : scope.operations?.[listId];
            let graph = createGraphIndex(list.elements);
            const added: {id: string; title: string}[] = [];
            const positions = new Map<number, string>();
            const changed = new Set<string>();
            const warnings: string[] = [];
            const authorize = (e: TodoElement, ops: TodoOperation[]) => {
                // A delegate writes the whole list it was handed, whatever
                // element the work sits on: its caller's plan is the work. What
                // it cannot do is go beyond the operations it holds, reach
                // another list, or move its own assignment.
                if (!confined) {
                    if (!granted || sameActor(e.createdBy, actor)) return;
                    const refused = ops.filter(op => !granted.includes(op));
                    if (refused.length) throw new Error(`Unauthorized operation on "${e.title}": ${refused.join(', ')}. ${e.createdBy.label} added it; in this list you may only ${granted.join(' and ')} on work you did not add`);
                    return;
                }
                if (!granted) throw new Error('No TODO list is bound to this run');
                if (ops.some(op => !granted.includes(op))) throw new Error(`Unauthorized operation on "${e.title}": ${ops.join(', ')}`);
            };
            const mayChange = (e: TodoElement, ops: TodoOperation[]) => {
                try { authorize(e, ops); return true; } catch { return false; }
            };
            const effect = (e: TodoElement, status: TodoElement['status'], cause: TodoElement) => {
                authorize(e, ['status']);
                const from = e.status;
                e.status = status;
                e.statusSince = new Date().toISOString();
                if (status !== 'in_progress') delete e.owner;
                append(e, system, 'system', `"${cause.title}" changed to ${cause.status}`, from);
                changed.add(e.id);
            };
            for (const [i, c] of commands.entries()) {
                if (!c) continue;
                const before = list.elements.map(e => ({ ...e, notes: [...e.notes], requires: [...e.requires] }));
                try {
                    if (c.type === 'bind') {
                        if (binding || actor.kind === 'agent') throw new Error('Only an unconfined user or system actor may bind a run');
                        const e = resolveElement(list.elements, c.ref);
                        if (tx.bindings.some(b => b.runId === c.runId) || await tx.getBinding(c.runId)) throw new Error(`Run already bound: ${c.runId}`);
                        tx.bindings.push({ runId: c.runId, list: listId, elementId: e.id, ops: c.ops, by: actor, at: new Date().toISOString() });
                        continue;
                    }
                    let e: TodoElement;
                    let reorder = c.type === 'add' || c.position !== undefined;
                    if (c.type === 'add') {
                        if (granted && !granted.includes('add')) throw new Error('Unauthorized operation on this list: add');
                        validateTitle(c.title);
                        let parent: string | null = binding?.elementId ?? null;
                        if (typeof c.parent === 'object' && c.parent !== null) {
                            const previous = positions.get(c.parent.item);
                            if (!previous || c.parent.item >= i) throw new Error('Parent item must name an earlier successful add (zero-based position)');
                            parent = previous;
                        } else if (c.parent !== undefined) parent = c.parent === null ? null : resolveElement(list.elements, c.parent).id;
                        if (binding && !parent) throw new Error("A delegate's new element goes under its assignment: cannot add a root");
                        if (parent) authorize(resolveElement(list.elements, parent), ['add']);
                        const at = new Date().toISOString();
                        e = { id: await tx.newId(), title: c.title, parent, position: c.position ?? list.elements.filter(e => e.parent === parent).length, status: 'new', details: c.details, doneWhen: c.doneWhen, requires: [], notes: [], committed: false, origin: actor.kind, createdBy: actor, createdAt: at, updatedAt: at, statusSince: at };
                        list.elements.push(e);
                        graph = createGraphIndex(list.elements);
                        if (list.elements.length > 2000) throw new Error('List exceeds 2000 elements');
                    } else {
                        e = resolveElement(list.elements, c.ref);
                        const ops: TodoOperation[] = [];
                        if (c.status !== undefined) ops.push('status');
                        if (c.note !== undefined) ops.push('note');
                        if (c.outcome !== undefined) ops.push('outcome');
                        if (c.parent !== undefined || c.position !== undefined) ops.push('move');
                        if (c.addRequires?.length || c.removeRequires?.length) ops.push('prerequisite');
                        if (c.title !== undefined || c.details !== undefined || c.doneWhen !== undefined) ops.push('update');
                        if (!ops.length) throw new Error('Update must change a field or append a note');
                        authorize(e, ops);
                        if (binding && e.id === binding.elementId && (c.parent !== undefined || c.position !== undefined)) throw new Error('Cannot move the assignment');
                        if (c.parent !== undefined) {
                            const parent = c.parent === null ? null : resolveElement(list.elements, c.parent).id;
                            if (binding && e.id === binding.elementId) throw new Error('Cannot move the assignment');
                            if (parent === e.id) throw new Error(`Hierarchy cycle involving "${e.title}"`);
                            reorder ||= e.parent !== parent;
                            e.parent = parent;
                            if (reorder && c.position === undefined) e.position = list.elements.filter(other => other.parent === parent).length;
                        }
                        if (c.position !== undefined) e.position = c.position;
                        for (const key of ['title', 'details', 'doneWhen', 'outcome'] as const) if (c[key] !== undefined && c[key] !== e[key]) {
                            if (key === 'title') validateTitle(c[key]);
                            append(e, actor, 'note', `${key} was: ${e[key] ?? '(empty)'}; now: ${c[key]}`);
                            e[key] = c[key];
                        }
                        for (const r of c.removeRequires ?? []) {
                            const target = resolveElement(list.elements, r);
                            const link = e.requires.find(p => p.target === target.id);
                            if (!link) throw new Error(`No prerequisite "${target.title}" on "${e.title}"`);
                            if (actor.kind !== 'user' && (link.by.kind !== 'agent' || !sameActor(link.by, actor))) throw new Error('Only the user may waive a user link; agents may edit only their own links');
                            if (!c.note?.trim()) throw new Error('Removing a prerequisite requires a reason');
                            e.requires = e.requires.filter(p => p.id !== link.id);
                        }
                    }
                    if (reorder) {
                        const siblings = list.elements.filter(other => other.id !== e.id && other.parent === e.parent).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
                        siblings.splice(Math.min(e.position, siblings.length), 0, e);
                        siblings.forEach((sibling, index) => { if (sibling.position !== index) { sibling.position = index; changed.add(sibling.id); } });
                    }
                    if (list.elements.some(other => other.id !== e.id && other.parent === e.parent && other.title.toLocaleLowerCase() === e.title.toLocaleLowerCase())) throw new Error(`Sibling title already exists: "${e.title}"`);
                    const newLinks = c.type === 'add' ? c.requires ?? [] : c.addRequires ?? [];
                    if (newLinks.length) authorize(e, ['prerequisite']);
                    for (const r of newLinks) {
                        const target = resolveElement(list.elements, r);
                        if (!e.requires.some(p => p.target === target.id)) e.requires.push({ id: randomUUID(), target: target.id, by: actor });
                    }
                    if (e.requires.length > 20) throw new Error('At most 20 prerequisites per element');
                    if (c.type === 'add' || c.parent !== undefined || newLinks.length || c.removeRequires?.length) {
                        validateGraph(list.elements);
                        graph = createGraphIndex(list.elements);
                    }
                    const from = e.status;
                    const message = c.note ?? (c.type === 'update' ? c.outcome : undefined);
                    if (c.note !== undefined) authorize(e, ['note']);
                    if (c.status !== undefined) {
                        authorize(e, ['status']);
                        const result = transition(e, c.status, actor, message);
                        warnings.push(...result.warnings);
                        if (from !== result.status && (result.status === 'in_progress' || result.status === 'finished')) {
                            if (blockers(list.elements, e.id, graph).length) throw new Error(`"${e.title}" is blocked by ${blockers(list.elements, e.id, graph).map(id => resolveElement(list.elements, id).title).join(', ')}`);
                        }
                        if (!isClosed(result.status) && ancestors(list.elements, e.id, graph).some(p => isClosed(p.status))) throw new Error(`Cannot start or reopen "${e.title}" under a closed ancestor`);
                        if (result.status === 'finished' && list.elements.some(child => child.parent === e.id && !isClosed(child.status))) throw new Error(`Cannot finish "${e.title}" over open children`);
                        e.status = result.status;
                        if (e.status === 'planned' || e.status === 'in_progress' || e.status === 'finished') e.committed = true;
                        if (e.status === 'in_progress') e.owner ??= actor;
                        else delete e.owner;
                        if (from !== e.status) {
                            e.statusSince = new Date().toISOString();
                            append(e, actor, 'status', message ?? '', from);
                        } else if (message) append(e, actor, 'note', message);
                    } else if (message) append(e, actor, 'note', message);
                    if (!isClosed(e.status) && ancestors(list.elements, e.id, graph).some(p => isClosed(p.status))) throw new Error(`Open element "${e.title}" would be under a closed ancestor`);
                    if (from !== e.status) {
                        const descendants = list.elements.filter(child => child.id !== e.id && inSubtree(list.elements, child.id, e.id, graph));
                        if (e.status === 'in_progress') for (const parent of ancestors(list.elements, e.id, graph)) {
                            if (parent.status === 'postponed') break;
                            // An ancestor the actor may not change (another session's work, or
                            // outside a delegate's subtree) keeps its status.
                            if (['new', 'scoped', 'planned'].includes(parent.status) && mayChange(parent, ['status'])) effect(parent, 'in_progress', e);
                        }
                        if (e.status === 'rejected' || e.status === 'cancelled') for (const child of descendants.filter(child => !isClosed(child.status))) effect(child, hasWorkHistory(child) ? 'cancelled' : 'rejected', e);
                        if (e.status === 'postponed') for (const child of descendants.filter(child => child.status === 'in_progress')) effect(child, 'planned', e);
                        if (from === 'finished' && e.status !== 'finished') for (const dependent of list.elements.filter(other => other.requires.some(link => link.target === e.id))) {
                            append(dependent, system, 'system', `Prerequisite "${e.title}" changed from finished to ${e.status}${isClosed(e.status) ? '' : ' (reopened)'}`);
                            changed.add(dependent.id);
                        }
                    }
                    e.updatedAt = new Date().toISOString();
                    changed.add(e.id);
                    if (c.type === 'add') { added.push({ id: e.id, title: e.title }); positions.set(i, e.id); }
                } catch (error) {
                    list.elements = before;
                    graph = createGraphIndex(list.elements);
                    // Only lists the caller may read are searched, so the answer tells it nothing about anyone else's.
                    if (error instanceof UnknownElementError && await tx.hasElementOutsideList(error.reference, scope.readableLists ?? scope.writableLists)) {
                        error = new Error(`Element "${error.reference}" belongs to another list. Elements must belong to the selected list; cross-list prerequisites and moves are not supported.`);
                    }
                    fail(i, c.type === 'add' ? c.title : c.ref, error);
                }
            }
            if (errors.length) return { ok: false, errors: errors.sort((a, b) => a.item - b.item) };
            return { ok: true, list: listId, rev: list.rev + 1, replayed: false, added, changed: [...changed].map(id => ({ id, title: resolveElement(list.elements, id).title })), warnings };
        });
    } catch (error) {
        fail(-1, listId, error);
        return { ok: false, errors };
    }
}
