import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import sqlite3 from 'sqlite3';

import { stableStringify } from '../stable-json.js';

import type { TodoActor, TodoBatch, TodoBinding, TodoChange, TodoElement, TodoList, TodoNote, TodoPrerequisite, TodoResult } from './types.js';

export interface TodoRemovalResult {
    purged: string[];
    kept: Array<{ list: string; neededBy: string[] }>;
}

export interface TodoRemovalOptions {
    /** Without this callback every binding retains its list. Called for each existing list, even with no bindings.
     * Return all surviving run/reference ids that need it; return [] only after checking none survive.
     * Runs inside the write transaction: do not call this store from the callback. A failure rolls back all removals.
     */
    neededBy?: (list: string, boundRuns: string[]) => Promise<string[]> | string[];
}

export interface TodoStore {
    read(list: string): Promise<TodoList>;
    binding(runId: string): Promise<TodoBinding | undefined>;
    changes(afterSeq?: number, list?: string): Promise<TodoChange[]>;
    /** Remove whole lists and their dependent rows atomically, retaining each list still needed by a run/reference.
     * Missing lists are skipped. This does not revoke grants: the host must stop stale writers before removal.
     */
    removeLists(lists: readonly string[], options?: TodoRemovalOptions): Promise<TodoRemovalResult>;
    close(): Promise<void>;
}
interface Transaction {
    list: TodoList;
    binding?: TodoBinding;
    bindings: TodoBinding[];
    getBinding(runId: string): Promise<TodoBinding | undefined>;
    /** Whether `reference` names an element (by id or title) in one of `lists` other than this one. */
    hasElementOutsideList(reference: string, lists: readonly string[]): Promise<boolean>;
    newId(): Promise<string>;
}
type Reducer = (transaction: Transaction) => Promise<TodoResult>;
const writers = new WeakMap<TodoStore, (list: string, actor: TodoActor, batch: TodoBatch, reduce: Reducer) => Promise<TodoResult>>();

export function transactTodo(store: TodoStore, list: string, actor: TodoActor, batch: TodoBatch, reduce: Reducer): Promise<TodoResult> {
    const write = writers.get(store);
    if (!write) throw new Error('Unknown TODO store');
    return write(list, actor, batch, reduce);
}

function emptyList(id: string): TodoList {
    const match = /^(session|task|project):(.+)$/.exec(id);
    if (!match) throw new Error('List must be session:<id>, task:<project>:<task>, or project:<id>');
    if (match[1] === 'task' && !match[2].includes(':')) throw new Error('Task list must include project and task');
    return { id, scope: match[1] as TodoList['scope'], ownerId: match[2], rev: 0, elements: [] };
}

export async function openTodoStore(path = process.env.SYNDATIS_TODO_DB ?? join(homedir(), '.synagent', 'todos.sqlite')): Promise<TodoStore> {
    await mkdir(dirname(path), { recursive: true });
    const db = await new Promise<sqlite3.Database>((resolve, reject) => {
        const connection = new sqlite3.Database(path, error => error ? reject(error) : resolve(connection));
    });
    db.configure('busyTimeout', 10000);
    const exec = (sql: string): Promise<void> => new Promise((resolve, reject) => db.exec(sql, error => error ? reject(error) : resolve()));
    const run = (sql: string, ...params: unknown[]): Promise<void> => new Promise((resolve, reject) => db.run(sql, params, error => error ? reject(error) : resolve()));
    const all = <T>(sql: string, ...params: unknown[]): Promise<T[]> => new Promise((resolve, reject) => db.all(sql, params, (error, rows: T[]) => error ? reject(error) : resolve(rows)));
    const get = async <T>(sql: string, ...params: unknown[]): Promise<T | undefined> => (await all<T>(sql, ...params))[0];
    let queue: Promise<unknown> = Promise.resolve();
    const serial = <T>(fn: () => Promise<T>): Promise<T> => {
        const result = queue.then(fn);
        queue = result.catch(() => undefined);
        return result;
    };
    const rollback = () => exec('ROLLBACK').catch(() => undefined);
    const retryBusy = async (fn: () => Promise<void>) => {
        const deadline = Date.now() + 10000;
        for (;;) {
            try { await fn(); return; }
            catch (error) {
                if ((error as { code?: string }).code !== 'SQLITE_BUSY' || Date.now() >= deadline) throw error;
                await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 40));
            }
        }
    };
    try {
        await retryBusy(() => exec('PRAGMA journal_mode=WAL'));
        await exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
        await retryBusy(() => exec('BEGIN IMMEDIATE'));
        const version = (await get<{ user_version: number }>('PRAGMA user_version'))!.user_version;
        if (version > 1) throw new Error(`Unsupported TODO schema version: ${version}`);
        await exec(`
            CREATE TABLE IF NOT EXISTS lists(id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner_id TEXT NOT NULL, rev INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS elements(id TEXT PRIMARY KEY, list_id TEXT NOT NULL REFERENCES lists(id), parent_id TEXT, title TEXT NOT NULL, status TEXT NOT NULL, position INTEGER NOT NULL, done_when TEXT, details TEXT, outcome TEXT, payload TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS elements_list ON elements(list_id);
            CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY, element_id TEXT NOT NULL REFERENCES elements(id), seq INTEGER NOT NULL, at TEXT NOT NULL, author TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(element_id, seq));
            CREATE TABLE IF NOT EXISTS prereqs(id TEXT PRIMARY KEY, list_id TEXT NOT NULL REFERENCES lists(id), from_id TEXT NOT NULL REFERENCES elements(id), to_id TEXT NOT NULL REFERENCES elements(id), author_kind TEXT NOT NULL, author TEXT NOT NULL, UNIQUE(from_id, to_id));
            CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY, list_id TEXT NOT NULL REFERENCES lists(id), receipt TEXT NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL, UNIQUE(list_id, receipt));
            CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, list_id TEXT NOT NULL REFERENCES lists(id), rev INTEGER NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, UNIQUE(list_id, rev));
            CREATE TABLE IF NOT EXISTS bindings(run_id TEXT PRIMARY KEY, list_id TEXT NOT NULL REFERENCES lists(id), element_id TEXT NOT NULL REFERENCES elements(id), ops TEXT NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL);`);
        if (version === 0) {
            await exec(`UPDATE elements SET payload=json_remove(payload, '$.id', '$.parent', '$.title', '$.status', '$.position', '$.doneWhen', '$.details', '$.outcome');
                UPDATE notes SET payload=json_remove(payload, '$.id', '$.seq', '$.at', '$.by', '$.kind', '$.text');
                PRAGMA user_version=1;`);
        }
        await exec('COMMIT');
    } catch (error) {
        await rollback();
        await new Promise<void>(resolve => db.close(() => resolve()));
        throw error;
    }
    const read = async (id: string): Promise<TodoList> => {
        const list = emptyList(id);
        const row = await get<{ rev: number }>('SELECT rev FROM lists WHERE id=?', id);
        if (!row) return list;
        list.rev = row.rev;
        list.elements = (await all<{ id: string; parent_id: string | null; title: string; status: TodoElement['status']; position: number; done_when: string | null; details: string | null; outcome: string | null; payload: string }>('SELECT * FROM elements WHERE list_id=? ORDER BY position, id', id)).map(r => ({
            ...JSON.parse(r.payload), id: r.id, parent: r.parent_id, title: r.title, status: r.status, position: r.position,
            doneWhen: r.done_when ?? undefined, details: r.details ?? undefined, outcome: r.outcome ?? undefined, notes: [], requires: [],
        }));
        const byId = new Map(list.elements.map(e => [e.id, e]));
        for (const row of await all<{ id: string; element_id: string; seq: number; at: string; author: string; kind: TodoNote['kind']; text: string; payload: string }>('SELECT n.* FROM notes n JOIN elements e ON e.id=n.element_id WHERE e.list_id=? ORDER BY n.seq', id)) {
            byId.get(row.element_id)!.notes.push({ ...JSON.parse(row.payload), id: row.id, seq: row.seq, at: row.at, by: JSON.parse(row.author), kind: row.kind, text: row.text } as TodoNote);
        }
        for (const row of await all<{ id: string; from_id: string; to_id: string; author: string }>('SELECT * FROM prereqs WHERE list_id=? ORDER BY id', id)) {
            byId.get(row.from_id)!.requires.push({ id: row.id, target: row.to_id, by: JSON.parse(row.author) } as TodoPrerequisite);
        }
        return list;
    };
    const binding = async (runId: string): Promise<TodoBinding | undefined> => {
        const row = await get<{ run_id: string; list_id: string; element_id: string; ops: string; at: string; actor: string }>('SELECT * FROM bindings WHERE run_id=?', runId);
        return row ? { runId: row.run_id, list: row.list_id, elementId: row.element_id, ops: JSON.parse(row.ops), at: row.at, by: JSON.parse(row.actor) } : undefined;
    };
    const store: TodoStore = {
        read: id => serial(async () => {
            await exec('BEGIN');
            try { const result = await read(id); await exec('COMMIT'); return result; }
            catch (error) { await rollback(); throw error; }
        }),
        binding: runId => serial(() => binding(runId)),
        changes: (afterSeq = 0, list) => serial(async () => (await all<{ seq: number; list_id: string; rev: number; at: string; kind: string; actor: string }>(
            `SELECT * FROM changes WHERE seq>?${list ? ' AND list_id=?' : ''} ORDER BY seq`, ...[afterSeq, ...(list ? [list] : [])],
        )).map(row => ({ seq: row.seq, list: row.list_id, rev: row.rev, at: row.at, kind: row.kind, by: JSON.parse(row.actor) }))),
        removeLists: (lists, options = {}) => serial(async () => {
            const result: TodoRemovalResult = { purged: [], kept: [] };
            const wanted = [...new Set(lists)];
            if (!wanted.length) return result;
            await exec('BEGIN IMMEDIATE');
            try {
                for (const list of wanted) {
                    if (!await get('SELECT id FROM lists WHERE id=?', list)) continue;
                    const bound = (await all<{ run_id: string }>('SELECT run_id FROM bindings WHERE list_id=? ORDER BY run_id', list)).map(row => row.run_id);
                    const neededBy = [...new Set(options.neededBy ? await options.neededBy(list, bound) : bound)];
                    if (neededBy.length) {
                        result.kept.push({ list, neededBy });
                        continue;
                    }
                    await run('DELETE FROM notes WHERE element_id IN (SELECT id FROM elements WHERE list_id=?)', list);
                    for (const table of ['prereqs', 'bindings', 'commands', 'changes', 'elements']) await run(`DELETE FROM ${table} WHERE list_id=?`, list);
                    await run('DELETE FROM lists WHERE id=?', list);
                    result.purged.push(list);
                }
                await exec('COMMIT');
                return result;
            } catch (error) { await rollback(); throw error; }
        }),
        close: () => serial(() => new Promise<void>((resolve, reject) => db.close(error => error ? reject(error) : resolve()))),
    };
    writers.set(store, (id, actor, batch, reduce) => serial(async () => {
        await exec('BEGIN IMMEDIATE');
        try {
            const fingerprint = createHash('sha256').update(stableStringify({ actor: {kind: actor.kind, id: actor.id, runId: actor.runId}, items: batch.items })).digest('hex');
            const receipt = await get<{ fingerprint: string; result: string }>('SELECT fingerprint, result FROM commands WHERE list_id=? AND receipt=?', id, batch.receipt);
            if (receipt) {
                if (receipt.fingerprint !== fingerprint) throw new Error('Receipt already belongs to a different command or actor; its original write was acknowledged. This retry made no changes.');
                const prior = JSON.parse(receipt.result) as Extract<TodoResult, { ok: true }>;
                const current = await get<{ rev: number }>('SELECT rev FROM lists WHERE id=?', id);
                await exec('COMMIT');
                return { ...prior, replayed: true, currentRev: current!.rev };
            }
            const list = await read(id);
            const original = new Map(list.elements.map(e => [e.id, JSON.stringify(elementRow(e))]));
            const originalLinks = new Set(list.elements.flatMap(e => e.requires.map(p => p.id)));
            const noteCounts = new Map(list.elements.map(e => [e.id, e.notes.at(-1)?.seq ?? 0]));
            const tx: Transaction = { list, binding: actor.runId ? await binding(actor.runId) : undefined, bindings: [], getBinding: binding,
                hasElementOutsideList: async (reference, lists) => {
                    const others = [...new Set(lists)].filter(list => list !== id);
                    if (!others.length) return false;
                    const among = `list_id IN (${others.map(() => '?').join(',')})`;
                    if (await get(`SELECT id FROM elements WHERE id=? AND ${among}`, reference, ...others)) return true;
                    return (await all<{ title: string }>(`SELECT title FROM elements WHERE ${among}`, ...others))
                        .some(row => row.title.toLocaleLowerCase() === reference.toLocaleLowerCase());
                }, newId: async () => {
                let id: string;
                do { id = `td_${randomUUID()}`; } while (list.elements.some(e => e.id === id) || await get('SELECT id FROM elements WHERE id=?', id));
                return id;
            } };
            const result = await reduce(tx);
            if (!result.ok) { await rollback(); return result; }
            const at = new Date().toISOString();
            await run('INSERT INTO lists VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET rev=excluded.rev', id, list.scope, list.ownerId, result.rev);
            for (const e of list.elements) {
                const row = elementRow(e);
                if (original.get(e.id) !== JSON.stringify(row)) await run(`INSERT INTO elements VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,title=excluded.title,status=excluded.status,position=excluded.position,done_when=excluded.done_when,details=excluded.details,outcome=excluded.outcome,payload=excluded.payload`,
                    row[0], id, ...row.slice(1));
                for (const note of e.notes.filter(n => n.seq > (noteCounts.get(e.id) ?? 0))) await run('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)', note.id, e.id, note.seq, note.at, JSON.stringify(note.by), note.kind, note.text, JSON.stringify({ from: note.from, to: note.to }));
            }
            const currentLinks = new Set(list.elements.flatMap(e => e.requires.map(p => p.id)));
            for (const link of originalLinks) if (!currentLinks.has(link)) await run('DELETE FROM prereqs WHERE id=?', link);
            for (const e of list.elements) for (const p of e.requires) if (!originalLinks.has(p.id)) await run('INSERT INTO prereqs VALUES(?,?,?,?,?,?)', p.id, id, e.id, p.target, p.by.kind, JSON.stringify(p.by));
            for (const b of tx.bindings) {
                if (await binding(b.runId)) throw new Error(`Run already bound: ${b.runId}`);
                await run('INSERT INTO bindings VALUES(?,?,?,?,?,?)', b.runId, b.list, b.elementId, JSON.stringify(b.ops), b.at, JSON.stringify(b.by));
            }
            await run('INSERT INTO commands VALUES(?,?,?,?,?,?,?)', randomUUID(), id, batch.receipt, at, JSON.stringify(actor), fingerprint, JSON.stringify(result));
            await run('INSERT INTO changes(list_id,rev,at,kind,actor) VALUES(?,?,?,?,?)', id, result.rev, at, 'command', JSON.stringify(actor));
            await exec('COMMIT');
            return result;
        } catch (error) { await rollback(); throw error; }
    }));
    return store;
}

function elementRow(e: TodoElement): unknown[] {
    const { id, parent, title, status, position, doneWhen, details, outcome, notes: _notes, requires: _requires, ...metadata } = e;
    return [id, parent, title, status, position, doneWhen ?? null, details ?? null, outcome ?? null, JSON.stringify(metadata)];
}
