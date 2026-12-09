/**
 * What ties the TODO store to the runs that use it. The host (the server)
 * supplies the store and every run's identity; nothing here reads them from
 * model arguments.
 *
 * - {@link setTodoHost}: the one store, the live-run set and the change sink.
 * - {@link runWithTodoRun}: who the current run is (its lists, its actor, its
 *   assignment), published for one async call tree the way the working
 *   directory and the session are.
 * - {@link createHostedTodoTools}: the three `todo_*` tools, resolving that
 *   run when called. A call with no run answers a refusal; nothing is inferred.
 * - {@link assignDelegate}: a delegate's assignment element and its binding,
 *   written in one transaction before the delegate starts.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import type { Tool } from '../../classes/LLMExecutor.js';

import { applyCommands, resolveElement } from './commands.js';
import { isClosed, validateTitle } from './model.js';
import { DELEGATE_OPERATIONS } from './ops.js';
import { renderTodoDigest, TODO_DELEGATE_PROTOCOL, TODO_PROTOCOL } from './prompt.js';
import type { TodoStore } from './store.js';
import { createTodoTools } from './tools.js';
import type { TodoActor, TodoList, TodoOperation, TodoResult, TodoScope } from './types.js';

/** A run's TODO identity: the lists it reaches, who it writes as, and its assignment element when confined. */
export interface TodoRun {
    scope: TodoScope;
    actor: TodoActor;
    assignment?: string;
}

export interface TodoHost {
    store(): Promise<TodoStore>;
    /** Ids of the runs alive right now, for the derived "stale" flag. */
    runningRunIds?(): ReadonlySet<string>;
    /** Called after every acknowledged write that changed a list. */
    changed?(list: string, rev: number): void;
}

export const TODO_TOOL_NAMES = ['todo_list', 'todo_add', 'todo_update'] as const;
/** Every operation a delegate may perform inside its assignment. */


let host: TodoHost | undefined;
const runs = new AsyncLocalStorage<TodoRun>();
const active = new Map<string, number>();

export function setTodoHost(next: TodoHost | undefined): void { host = next; }
export function getTodoHost(): TodoHost | undefined { return host; }

/** Run `fn` as `run`. A nullish run leaves whatever run is already in effect. */
export function runWithTodoRun<T>(run: TodoRun | undefined | null, fn: () => T): T {
    return run ? runs.run(run, fn) : fn();
}
export function getTodoRun(): TodoRun | undefined { return runs.getStore(); }

/** A top-level run: it owns `session:<id>` and needs no binding. */
export function topLevelTodoRun(sessionId: string, label: string): TodoRun {
    const list = sessionTodoList(sessionId);
    return { scope: { defaultList: list, writableLists: [list], requireBinding: false }, actor: { kind: 'agent', id: sessionId, label } };
}

/**
 * A delegate's run: it writes the one list it was handed — with the operations
 * its binding holds, or the standard delegate set when it has none
 * (`requireBinding`). `assignment` is the binding's element, which its own new
 * work nests under.
 */
export function delegateTodoRun(list: string, actor: { id: string; label: string; runId: string }, assignment?: string, readable?: readonly string[]): TodoRun {
    return {
        scope: { defaultList: list, writableLists: [list], ...(readable ? { readableLists: readable } : {}), requireBinding: true },
        actor: { kind: 'agent', ...actor },
        ...(assignment ? { assignment } : {}),
    };
}

export const sessionTodoList = (sessionId: string): string => `session:${sessionId}`;

/**
 * A delegate run that reads the list it was handed and writes nothing. Used
 * where the list is derived rather than known — a rebuilt run whose caller
 * list was never recorded — so a broken read cannot mint a writable list
 * nobody owns.
 */
export function readOnlyTodoRun(list: string, actor: { id: string; label: string; runId: string }, readable?: readonly string[]): TodoRun {
    return {
        scope: { defaultList: list, writableLists: [], ...(readable ? { readableLists: readable } : {}), requireBinding: true },
        actor: { kind: 'agent', ...actor },
    };
}

/** Mark a run alive until the returned function is called (persona subagents; sessions are the host's to report). */
export function trackTodoRun(runId: string): () => void {
    active.set(runId, (active.get(runId) ?? 0) + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const left = (active.get(runId) ?? 1) - 1;
        if (left > 0) active.set(runId, left); else active.delete(runId);
    };
}
export function trackedTodoRuns(): string[] { return [...active.keys()]; }

const refusal = (title: string, error: string): string => JSON.stringify({ ok: false, errors: [{ item: -1, title, error }] });

/** Tell the host about a write the store acknowledged. A replay changed nothing. */
function announce(result: unknown): void {
    const value = result as Partial<Extract<TodoResult, { ok: true }>> | undefined;
    if (value?.ok === true && value.replayed === false && typeof value.list === 'string' && typeof value.rev === 'number') {
        try { host?.changed?.(value.list, value.rev); } catch { /* a broken subscriber costs no write */ }
    }
}

/**
 * The three TODO tools for any run the host has named. One set of objects
 * serves chats, persona subagents, workflow states and the MCP bridge: the
 * run is looked up when a tool is called, so the same tool confines a
 * delegate and leaves a top-level chat free.
 */
export function createHostedTodoTools(): Tool[] {
    // The definitions need no store: only an executor touches it.
    const shapes = createTodoTools(undefined as unknown as TodoStore, { defaultList: 'session:none', writableLists: [] }, { kind: 'system', id: 'todo', label: 'TODO' });
    return shapes.map((shape, index) => ({
        ...shape,
        executor: async (params: Record<string, unknown>) => {
            const run = getTodoRun();
            if (!host || !run) return refusal('todo', 'No TODO list is bound to this run, so nothing was read or written.');
            let store: TodoStore;
            try { store = await host.store(); }
            catch (error) { return refusal(run.scope.defaultList, `The TODO store is unavailable: ${error instanceof Error ? error.message : String(error)}`); }
            const tool = createTodoTools(store, run.scope, run.actor, { runningRunIds: host.runningRunIds ? () => host!.runningRunIds!() : undefined })[index];
            const answer = await tool.executor(params);
            const text = typeof answer === 'string' ? answer : answer.content;
            // A read changes nothing, though its answer names a list and a revision too.
            if (shape.name !== 'todo_list') try { announce(JSON.parse(text)); } catch { /* not JSON: nothing to announce */ }
            return text;
        },
    }));
}

/** Apply commands as the host and announce the change: the one write path outside the tools. */
export async function applyHostTodoCommands(scope: TodoScope, actor: TodoActor, batch: Parameters<typeof applyCommands>[3]): Promise<TodoResult> {
    if (!host) return { ok: false, errors: [{ item: -1, title: batch.list ?? scope.defaultList, error: 'No TODO store is registered.' }] };
    const result = await applyCommands(await host.store(), scope, actor, batch);
    announce(result);
    return result;
}

/** A one-line title for an assignment element, from what the delegation was called. */
export function assignmentTitle(candidates: Array<string | undefined>, label: string): string {
    for (const candidate of candidates) {
        const line = (candidate ?? '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? '';
        const title = line.length > 110 ? `${line.slice(0, 109).trimEnd()}…` : line;
        try { validateTitle(title); return title; } catch { /* not a usable title: try the next */ }
    }
    return `Assignment for ${label}`;
}

export interface DelegateAssignment {
    /** The run to start the delegate under. Without `element` it has no binding and every write is refused. */
    run: TodoRun;
    element?: { id: string; title: string };
    /** Why there is no element. */
    error?: string;
}

/**
 * Write a delegate's assignment element and its binding in one transaction,
 * before the delegate starts. With `element` the binding goes to that
 * existing element (inside the caller's own assignment, when it has one);
 * otherwise an element is added under the caller's assignment, or at the top
 * of the list. The binding is immutable: a second call for the same run
 * returns the first one.
 */
export async function assignDelegate(options: {
    caller: TodoRun;
    runId: string;
    actorId: string;
    label: string;
    /** Candidate titles, best first. */
    titles: Array<string | undefined>;
    details?: string;
    /** An existing element (id or exact title) to bind instead of adding one. */
    element?: string;
}): Promise<DelegateAssignment> {
    const { caller, runId, label } = options;
    const list = caller.scope.defaultList;
    const run = (assignment?: string): TodoRun => delegateTodoRun(list, { id: options.actorId, label, runId }, assignment, caller.scope.readableLists);
    if (!host) return { run: run(), error: 'No TODO store is registered.' };
    try {
        const store = await host.store();
        const bound = await store.binding(runId);
        const current = await store.read(list);
        if (bound) {
            const element = current.elements.find((e) => e.id === bound.elementId);
            return { run: delegateTodoRun(bound.list, { id: options.actorId, label, runId }, bound.elementId, caller.scope.readableLists), ...(element ? { element: { id: element.id, title: element.title } } : {}) };
        }
        // A sub-delegate may do no more than its caller: a caller bound before an
        // operation existed passes that narrower grant on. A caller that writes
        // its list without a binding passes on the standard delegate set.
        let ops: TodoOperation[] = [...DELEGATE_OPERATIONS];
        if (caller.scope.requireBinding) {
            const own = caller.actor.runId ? await store.binding(caller.actor.runId) : undefined;
            if (own && own.list !== list) return { run: run(), error: 'The caller\'s binding is for another list; it cannot delegate here.' };
            if (own) {
                ops = DELEGATE_OPERATIONS.filter((op) => own.ops.includes(op));
                if (!ops.length) return { run: run(), error: 'The caller\'s own binding grants no operation to pass on.' };
            }
        }
        const by: TodoActor = { kind: 'system', id: 'delegation', label: `${caller.actor.label} (delegation)` };
        const scope: TodoScope = { defaultList: list, writableLists: [list], requireBinding: false };
        const describe = (result: Extract<TodoResult, { ok: false }>): string => result.errors.map((e) => e.error).join('; ');
        if (options.element) {
            let target;
            try { target = resolveElement(current.elements, options.element); }
            catch (error) {
                const elsewhere = await listHolding(store, options.element, list, [...(caller.scope.readableLists ?? []), ...caller.scope.writableLists]);
                if (elsewhere) {
                    return { run: run(), error: `"${options.element}" is in the list ${elsewhere}, not in ${list}. A delegation can carry out only an element of ${list}: leave out "todo" and it gets an element of its own there, or add the item to ${list} first.` };
                }
                return { run: run(), error: error instanceof Error ? error.message : String(error) };
            }
            // A caller writes its whole list, so it may bind any element of that
            // list — the subtree rule here went with the write rule.
            if (isClosed(target.status)) return { run: run(), error: `"${target.title}" is ${target.status}; reopen it or name an open element.` };
            const result = await applyHostTodoCommands(scope, by, { list, receipt: `delegate:${runId}`, items: [{ type: 'bind', runId, ref: target.id, ops }] });
            return result.ok ? { run: run(target.id), element: { id: target.id, title: target.title } } : { run: run(), error: describe(result) };
        }
        const base = assignmentTitle(options.titles, label);
        const taken = new Set(current.elements.map((e) => e.title.toLocaleLowerCase()));
        let error = '';
        // The bind names the new element by title, so the title must be the
        // only one of its kind in the list, not merely among its siblings.
        for (let attempt = 0; attempt < 4; attempt += 1) {
            let title = base;
            for (let n = 2; taken.has(title.toLocaleLowerCase()); n += 1) title = `${base.slice(0, 104)} (${label.slice(0, 6)} ${n})`.slice(0, 120);
            const result = await applyHostTodoCommands(scope, by, { list, receipt: `delegate:${runId}:${attempt}`, items: [
                { type: 'add', title, parent: caller.assignment ?? null, ...(options.details ? { details: options.details.slice(0, 2000) } : {}) },
                { type: 'bind', runId, ref: title, ops },
            ] });
            if (result.ok) return { run: run(result.added[0].id), element: result.added[0] };
            error = describe(result);
            if (!/Ambiguous title|Sibling title already exists/.test(error)) break;
            taken.add(title.toLocaleLowerCase());
            for (const e of (await store.read(list)).elements) taken.add(e.title.toLocaleLowerCase());
        }
        return { run: run(), error };
    } catch (error) {
        return { run: run(), error: error instanceof Error ? error.message : String(error) };
    }
}

/** Another list the caller can read that holds `reference` (an id or exact title), if any. */
async function listHolding(store: TodoStore, reference: string, own: string, lists: readonly string[]): Promise<string | undefined> {
    for (const other of new Set(lists)) {
        if (other === own) continue;
        try {
            resolveElement((await store.read(other)).elements, reference);
            return other;
        } catch { /* not there, or not readable: try the next */ }
    }
    return undefined;
}

/**
 * A delegate has ended. What it left in progress under its own name goes back
 * to planned, as a system effect whose note says who left it. The store lets
 * no other agent change the status of an element a run owns, so without this
 * a delegate that stops mid-work would leave its caller an element nobody but
 * the user could ever close. Nothing is closed for it: the caller reads the
 * note and decides. Returns the titles it released.
 */
export async function releaseDelegateWork(run: TodoRun | undefined, reason: string): Promise<string[]> {
    const runId = run?.actor.runId;
    if (!host || !run || !runId) return [];
    try {
        const list = await (await host.store()).read(run.scope.defaultList);
        const left = list.elements.filter((e) => e.status === 'in_progress' && e.owner?.runId === runId);
        if (!left.length) return [];
        const result = await applyHostTodoCommands(
            { defaultList: list.id, writableLists: [list.id], requireBinding: false },
            { kind: 'system', id: 'delegation', label: 'Delegation' },
            { list: list.id, receipt: `release:${runId}:${list.rev}`, items: left.map((e) => ({ type: 'update' as const, ref: e.id, status: 'planned' as const, note: reason })) },
        );
        return result.ok ? left.map((e) => e.title) : [];
    } catch { return []; }
}

/**
 * The digest to send with a run's next input: what its list holds now. Never
 * part of a system prompt (it changes with every write). Undefined when the
 * list is empty or cannot be read: an empty list is one line that says
 * nothing the protocol has not.
 */
export async function todoDigestFor(run: TodoRun | undefined, lists?: { read(list: string): Promise<TodoList> }): Promise<string | undefined> {
    if (!run || (!host && !lists)) return undefined;
    try {
        const list = await (lists ?? await host!.store()).read(run.scope.defaultList);
        if (!list.elements.length) return undefined;
        return renderTodoDigest(list, { assignmentId: run.assignment, runningRunIds: host?.runningRunIds?.() });
    } catch { return undefined; }
}

/** `input` with the digest after it, marked as the system's. */
export function withTodoDigest(input: string, digest: string | undefined): string {
    return digest ? `${input}\n\n<todo-digest>\n${digest}\n</todo-digest>` : input;
}

/** The fixed protocol as a system-prompt section; the short one for a delegate. */
export function todoProtocolSection(delegate = false): string {
    return `## TODO\n${delegate ? TODO_DELEGATE_PROTOCOL : TODO_PROTOCOL}`;
}

/** `prompt` with the protocol section, once. */
export function appendTodoProtocol(prompt: string, delegate = false): string {
    const section = todoProtocolSection(delegate);
    return prompt.includes(section) ? prompt : `${prompt}\n\n${section}`;
}
