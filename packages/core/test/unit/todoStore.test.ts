import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import sqlite3 from 'sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { applyCommands } from '../../src/services/todo/commands.js';
import { renderTodoDigest } from '../../src/services/todo/prompt.js';
import { openTodoStore } from '../../src/services/todo/store.js';
import { createTodoTools } from '../../src/services/todo/tools.js';

import { actor, fixture, root, scope, success, user } from './todoTestSupport.js';

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => { f = await fixture(); });
afterEach(async () => { vi.unstubAllEnvs(); await f.cleanup(); });

it('a receipt retry is a no-op, including notes and change records', async () => {
    const items = [{ type: 'add' as const, title: 'First work', note: 'Initial finding' }];
    const first = await f.apply(items, actor, 'receipt-one');
    success(first);
    const again = await f.apply(items, actor, 'receipt-one');
    success(again);
    expect(again).toEqual({ ...first, replayed: true, currentRev: first.rev });
    const list = await f.store.read(scope.defaultList);
    expect(list.elements).toHaveLength(1);
    expect(list.elements[0].notes).toHaveLength(1);
    expect(list.rev).toBe(1);
    expect(await f.store.changes()).toHaveLength(1);
    expect((await f.apply([{ type: 'add', title: 'Different work' }], actor, 'receipt-one')).ok).toBe(false);
});

it('writes bindings, actor attribution, notes and changes with the same transaction', async () => {
    success(await f.apply([{ type: 'add', title: 'Assigned work' }, { type: 'bind', runId: 'delegate', ref: 'Assigned work', ops: ['note'] }], user));
    expect(await f.store.binding('delegate')).toMatchObject({ list: scope.defaultList, ops: ['note'], by: user });
    const before = await f.store.read(scope.defaultList);
    const rejected = await f.apply([{ type: 'add', title: 'Another work' }, { type: 'bind', runId: 'delegate', ref: 'Another work', ops: ['note'] }], user);
    expect(rejected.ok).toBe(false);
    expect(await f.store.read(scope.defaultList)).toEqual(before);
    expect(await f.store.changes()).toMatchObject([{ list: scope.defaultList, rev: 1, by: user }]);
});

it('rolls back all rows when a later command fails', async () => {
    const result = await f.apply([{ type: 'add', title: 'Valid work' }, { type: 'add', title: 'B6' }, { type: 'add', title: 'N5 - retry' }]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map(e => e.item)).toEqual([1, 2]);
    expect((await f.store.read(scope.defaultList)).rev).toBe(0);
    expect(await f.store.changes()).toEqual([]);
});

it('three simultaneous connections preserve all acknowledged batches and note sequence', async () => {
    success(await f.apply([{ type: 'add', title: 'Shared work' }]));
    const stores = [f.store, await openTodoStore(f.path), await openTodoStore(f.path)];
    try {
        const replies = await Promise.all(Array.from({ length: 90 }, (_, i) => applyCommands(stores[i % 3], scope, { ...actor, id: `writer-${i % 3}` }, { receipt: `note-${i}`, items: [{ type: 'update', ref: 'Shared work', note: `Finding ${i}` }] })));
        replies.forEach(success);
        const list = await f.store.read(scope.defaultList);
        expect(list.rev).toBe(91);
        expect(list.elements[0].notes.map(n => n.seq)).toEqual(Array.from({ length: 90 }, (_, i) => i + 1));
        expect(new Set(list.elements[0].notes.map(n => n.text))).toEqual(new Set(Array.from({ length: 90 }, (_, i) => `Finding ${i}`)));
    } finally { await stores[1].close(); await stores[2].close(); }
});

it('three writer processes and a fresh reader preserve exactly every acknowledgement', async () => {
    const worker = join(f.directory, 'worker.mjs');
    const module = pathToFileURL(join(root, 'packages/core/src/services/todo/index.ts')).href;
    await writeFile(worker, `import {openTodoStore,applyCommands} from ${JSON.stringify(module)};
const store=await openTodoStore(process.argv[2]);
const name=process.argv[3];
const scope={defaultList:'session:test',writableLists:['session:test'],requireBinding:false};
if(name==='reader') {process.send({snapshot:{list:await store.read('session:test'), changes:await store.changes()}});await store.close();}
else {
 await new Promise(resolve=>{process.once('message',resolve);process.send({ready:true})});
 for(let i=0;i<30;i++) {
  const title=name+' work '+i;
  const result=await applyCommands(store,scope,{kind:'agent',id:name,label:name,runId:name},{receipt:name+'-'+i,items:[{type:'add',title}]});
  await new Promise((resolve,reject)=>process.send({ack:{title,result}},error=>error?reject(error):resolve()));
 }
 process.exit(0);
}`);
    const run = (name: string) => {
        const child = spawn(process.execPath, ['--import', `data:text/javascript,import { register } from 'node:module'; register(${JSON.stringify(import.meta.resolve('ts-node/esm'))}, import.meta.url);`, worker, f.path, name], {
            cwd: join(root, 'packages/core'), env: { ...process.env, TMPDIR: f.directory, TS_NODE_TRANSPILE_ONLY: 'true', TS_NODE_PROJECT: join(root, 'packages/core/tsconfig.json') }, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        });
        const messages: any[] = [];
        let stderr = '';
        let readyResolve: () => void;
        let readyReject: (error: Error) => void;
        const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
        child.stdout!.resume();
        child.on('message', (message: any) => { messages.push(message); if (message.ready) readyResolve(); });
        child.stderr!.on('data', data => { stderr += String(data); });
        const done = new Promise<any[]>((resolve, reject) => {
            child.on('error', reject);
            child.on('close', code => {
                if (code !== 0) { const error = new Error(`${name} exit ${code}: ${stderr}`); readyReject(error); reject(error); }
                else resolve(messages);
            });
        });
        void ready.catch(() => undefined);
        void done.catch(() => undefined);
        return { child, ready, done };
    };
    const workers = ['writer-one', 'writer-two', 'writer-three'].map(run);
    try {
        const ready = Promise.all(workers.map(w => w.ready));
        const complete = Promise.all(workers.map(w => w.done));
        void complete.catch(() => undefined);
        await ready;
        workers.forEach(w => w.child.send({start:true}));
        const output = await complete;
        const acknowledgements = output.flat().filter(message => message.ack).map(message => message.ack as {title: string; result: {ok: boolean; rev: number}});
        expect(acknowledgements).toHaveLength(90);
        expect(acknowledgements.every(a => a.result.ok)).toBe(true);
        expect(new Set(acknowledgements.map(a => a.result.rev)).size).toBe(90);
        const reader = run('reader');
        const persisted = (await reader.done).find(message => message.snapshot).snapshot;
        expect(persisted.list.rev).toBe(90);
        expect(persisted.changes).toHaveLength(90);
        expect(persisted.list.elements.map((e: {title: string}) => e.title).sort()).toEqual(acknowledgements.map(a => a.title).sort());
    } finally {
        workers.forEach(w => { if (w.child.exitCode === null) w.child.kill('SIGKILL'); });
        await Promise.allSettled(workers.map(w => w.done));
    }
}, 30000);


it.each(['ABORT', 'ROLLBACK'])('a %s failure preserves the cause and rolls back every row', async mode => {
    const db = await new Promise<sqlite3.Database>((resolve, reject) => {
        const connection = new sqlite3.Database(f.path, error => error ? reject(error) : resolve(connection));
    });
    const exec = (sql: string) => new Promise<void>((resolve, reject) => db.exec(sql, error => error ? reject(error) : resolve()));
    try {
        await exec(`CREATE TRIGGER fail_change BEFORE INSERT ON changes BEGIN SELECT RAISE(${mode}, 'injected: disk is full'); END`);
        const commands = [{ type: 'add' as const, title: 'Atomic work', note: 'Finding' }, { type: 'bind' as const, runId: 'atomic-run', ref: 'Atomic work', ops: ['note' as const] }];
        const failed = await f.apply(commands, user, 'atomic-receipt');
        expect(failed.ok).toBe(false);
        expect(JSON.stringify(failed)).toContain('injected: disk is full');
        expect((await f.store.read(scope.defaultList)).elements).toEqual([]);
        expect((await f.store.read(scope.defaultList)).rev).toBe(0);
        expect(await f.store.binding('atomic-run')).toBeUndefined();
        expect(await f.store.changes()).toEqual([]);
        await exec('DROP TRIGGER fail_change');
        const retried = await f.apply(commands, user, 'atomic-receipt');
        success(retried);
        expect(retried.replayed).toBe(false);
        expect(retried.rev).toBe(1);
        const reopened = await openTodoStore(f.path);
        try {
            expect(await reopened.binding('atomic-run')).toMatchObject({ops: ['note'], by: user});
            expect((await reopened.read(scope.defaultList)).elements[0].notes).toHaveLength(1);
        } finally { await reopened.close(); }
    } finally { await new Promise<void>((resolve, reject) => db.close(error => error ? reject(error) : resolve())); }
});

it('receipt identity ignores object key order and actor display-label changes', async () => {
    success(await f.apply([{ type: 'add', title: 'Retry work' }], actor, 'ordered'));
    const retry = await f.apply([{ title: 'Retry work', type: 'add' }], { ...actor, label: 'Renamed display' }, 'ordered');
    success(retry);
    expect(retry.replayed).toBe(true);
    expect((await f.store.read(scope.defaultList)).rev).toBe(1);
});

it('refuses another actor or payload but replays an old acknowledgement with the current revision', async () => {
    success(await f.apply([{ type: 'add', title: 'Tracked work' }]));
    const items = [{ type: 'update' as const, ref: 'Tracked work', status: 'in_progress' as const }];
    const first = await f.apply(items, actor, 'start');
    success(first);
    const before = await f.store.read(scope.defaultList);
    for (const other of [{ ...actor, id: 'other' }, { ...actor, runId: 'other' }, { ...actor, kind: 'system' as const }]) {
        expect(JSON.stringify(await f.apply(items, other, 'start'))).toContain('different command or actor');
        expect(await f.store.read(scope.defaultList)).toEqual(before);
    }
    expect(JSON.stringify(await f.apply([{ type: 'update', ref: 'Tracked work', note: 'Never applied' }], actor, 'start'))).toContain('different command or actor');
    success(await f.apply([{ type: 'update', ref: 'Tracked work', status: 'postponed', note: 'Wait' }]));
    const parked = await f.store.read(scope.defaultList);
    const retry = await f.apply(items, actor, 'start');
    success(retry);
    expect(retry).toEqual({ ...first, replayed: true, currentRev: parked.rev });
    expect(retry.rev).toBe(2);
    expect(await f.store.changes()).toHaveLength(3);
    expect(await f.store.read(scope.defaultList)).toEqual(parked);
    success(await f.apply(items, actor, 'new-start'));
});

it('fingerprints canonical parsed commands, including accepted aliases', async () => {
    const tools = createTodoTools(f.store, scope, actor);
    const add = tools.find(t => t.name === 'todo_add')!;
    expect(JSON.parse(await add.executor({ receipt: 'alias', items: [{ title: 'Running work', status: 'in progress' }] }) as string).ok).toBe(true);
    const retry = JSON.parse(await add.executor({ receipt: 'alias', items: [{ title: 'Running work', status: 'in_progress' }] }) as string);
    expect(retry).toMatchObject({ ok: true, replayed: true, rev: 1 });
});

async function sql(path: string) {
    const db = await new Promise<sqlite3.Database>((resolve, reject) => {
        const connection = new sqlite3.Database(path, error => error ? reject(error) : resolve(connection));
    });
    return {
        exec: (sql: string) => new Promise<void>((resolve, reject) => db.exec(sql, error => error ? reject(error) : resolve())),
        all: <T>(sql: string) => new Promise<T[]>((resolve, reject) => db.all(sql, (error, rows: T[]) => error ? reject(error) : resolve(rows))),
        close: () => new Promise<void>((resolve, reject) => db.close(error => error ? reject(error) : resolve())),
    };
}

it('uses the path override and versions the schema, refusing a newer database', async () => {
    const path = join(f.directory, 'override.sqlite');
    vi.stubEnv('SYNDATIS_TODO_DB', path);
    const overridden = await openTodoStore();
    try { success(await applyCommands(overridden, scope, user, { receipt: 'override', items: [{ type: 'add', title: 'Override work' }] })); }
    finally { await overridden.close(); }
    expect((await f.store.read(scope.defaultList)).elements).toHaveLength(0);
    const db = await sql(path);
    try {
        expect(await db.all('PRAGMA user_version')).toEqual([{ user_version: 1 }]);
        await db.exec('PRAGMA user_version=2');
        await expect(openTodoStore(path)).rejects.toThrow('Unsupported TODO schema version: 2');
        expect(await db.all('PRAGMA user_version')).toEqual([{ user_version: 2 }]);
    } finally { await db.close(); }
});

it('keeps row fields authoritative and migrates the old duplicate payloads', async () => {
    success(await f.apply([{ type: 'add', title: 'Stored work', note: 'Stored note' }]));
    const db = await sql(f.path);
    try {
        const rows = await db.all<{ payload: string }>('SELECT payload FROM elements');
        expect(JSON.parse(rows[0].payload)).not.toHaveProperty('title');
        expect(JSON.parse(rows[0].payload)).not.toHaveProperty('id');
        const notes = await db.all<{ payload: string }>('SELECT payload FROM notes');
        expect(JSON.parse(notes[0].payload)).not.toHaveProperty('text');
        await db.exec(`UPDATE elements SET title='Column work', payload=json_set(payload, '$.title', 'Stale duplicate');
            UPDATE notes SET text='Column note', payload=json_set(payload, '$.text', 'Stale duplicate'); PRAGMA user_version=0;`);
        const reopened = await openTodoStore(f.path);
        try {
            expect((await reopened.read(scope.defaultList)).elements[0]).toMatchObject({ title: 'Column work', notes: [{ text: 'Column note' }] });
            expect(JSON.parse((await db.all<{ payload: string }>('SELECT payload FROM elements'))[0].payload)).not.toHaveProperty('title');
        } finally { await reopened.close(); }
    } finally { await db.close(); }
});

it('bounds a 40-change batch at 2000 elements and writes only changed rows and links', async () => {
    success(await f.apply([{ type: 'add', title: 'Seed work' }]));
    const seed = (await f.store.read(scope.defaultList)).elements[0];
    const { id: _id, title: _title, parent: _parent, status: _status, position: _position, doneWhen: _doneWhen, details: _details, outcome: _outcome, requires: _requires, notes: _notes, ...metadata } = seed;
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const db = await sql(f.path);
    try {
        await db.exec(`BEGIN IMMEDIATE; DELETE FROM elements;
            ${Array.from({ length: 2000 }, (_, i) => `INSERT INTO elements VALUES('limit-${i}','session:test',NULL,'Limit work ${i}','new',${i},NULL,NULL,NULL,${quote(JSON.stringify(metadata))});`).join('\n')}
            ${Array.from({ length: 1997 }, (_, i) => [1, 2].map(gap => `INSERT INTO prereqs VALUES('link-${i}-${gap}','session:test','limit-${i + 3}','limit-${i + 3 - gap}','agent',${quote(JSON.stringify(actor))});`).join('\n')).join('\n')}
            CREATE TABLE writes(kind TEXT);
            CREATE TRIGGER count_element AFTER UPDATE ON elements BEGIN INSERT INTO writes VALUES('element'); END;
            CREATE TRIGGER no_link_delete BEFORE DELETE ON prereqs BEGIN SELECT RAISE(ABORT, 'unchanged link deleted'); END;
            CREATE TRIGGER no_link_insert BEFORE INSERT ON prereqs BEGIN SELECT RAISE(ABORT, 'unchanged link inserted'); END;
            COMMIT;`);
        const start = performance.now();
        success(await f.apply(Array.from({ length: 40 }, (_, i) => ({ type: 'update' as const, ref: `Limit work ${i}`, status: 'planned' as const }))));
        const batchMs = performance.now() - start;
        expect(batchMs).toBeLessThan(2000);
        expect(await db.all('SELECT count(*) AS count FROM writes')).toEqual([{ count: 40 }]);
        await db.exec('DELETE FROM writes');
        success(await f.apply([{ type: 'update', ref: 'Limit work 0', note: 'One note' }]));
        expect(await db.all('SELECT count(*) AS count FROM writes')).toEqual([{ count: 1 }]);
        const list = await f.store.read(scope.defaultList);
        const digestStart = performance.now();
        renderTodoDigest(list);
        const digestMs = performance.now() - digestStart;
        const outlineStart = performance.now();
        const outline = JSON.parse(await createTodoTools(f.store, scope, actor)[0].executor({}) as string);
        expect(outline.ok).toBe(true);
        const measurement = `TODO limit: 2000 elements, 3994 links; 40-change batch ${batchMs.toFixed(1)} ms; digest ${digestMs.toFixed(1)} ms; todo_list ${(performance.now() - outlineStart).toFixed(1)} ms`;
        const artifacts = join(root, 'packages/core/.synagent/artifacts/todo-review');
        await mkdir(artifacts, { recursive: true });
        await writeFile(join(artifacts, 'core-performance.log'), measurement + '\n');
        expect(JSON.stringify(await f.apply([{ type: 'add', title: 'Overflow work' }]))).toContain('2000 elements');
        expect((await f.store.read(scope.defaultList)).elements).toHaveLength(2000);
    } finally { await db.close(); }
}, 15000);

it('six processes can first-open and write the same absent database', async () => {
    const worker = join(f.directory, 'first-open.mjs');
    const module = pathToFileURL(join(root, 'packages/core/src/services/todo/index.ts')).href;
    await writeFile(worker, `import {openTodoStore,applyCommands} from ${JSON.stringify(module)};
process.send({ready:true});
await new Promise(resolve=>process.once('message',resolve));
try {
 const store=await openTodoStore(process.argv[2]);
 const result=await applyCommands(store,{defaultList:'session:race',writableLists:['session:race']},{kind:'user',id:process.argv[3],label:'Writer'},{receipt:process.argv[3],items:[{type:'add',title:'Work '+process.argv[3]}]});
 await store.close(); process.send({result});
} catch(error) {process.send({error:String(error)});process.exitCode=1;}
`);
    const path = join(f.directory, 'fresh.sqlite');
    const workers = Array.from({ length: 6 }, (_, i) => {
        const child = spawn(process.execPath, ['--import', `data:text/javascript,import { register } from 'node:module'; register(${JSON.stringify(import.meta.resolve('ts-node/esm'))}, import.meta.url);`, worker, path, String(i)], {
            cwd: join(root, 'packages/core'), env: { ...process.env, TMPDIR: f.directory, TS_NODE_TRANSPILE_ONLY: 'true', TS_NODE_PROJECT: join(root, 'packages/core/tsconfig.json') }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        });
        let result: any;
        let stderr = '';
        child.stderr!.on('data', data => { stderr += String(data); });
        const ready = new Promise<void>((resolve, reject) => {
            child.on('message', (message: any) => { if (message.ready) resolve(); else result = message; });
            child.on('error', reject);
            child.on('exit', code => { if (code) reject(new Error(stderr)); });
        });
        const done = new Promise<void>((resolve, reject) => {
            child.on('error', reject);
            child.on('exit', code => code === 0 && result?.result?.ok ? resolve() : reject(new Error(JSON.stringify({ code, result, stderr }))));
        });
        void ready.catch(() => undefined); void done.catch(() => undefined);
        return { child, ready, done };
    });
    try {
        await Promise.all(workers.map(w => w.ready));
        workers.forEach(w => w.child.send('start'));
        await Promise.all(workers.map(w => w.done));
        const store = await openTodoStore(path);
        try { expect((await store.read('session:race')).elements).toHaveLength(6); expect(await store.changes()).toHaveLength(6); }
        finally { await store.close(); }
    } finally {
        workers.forEach(w => { if (w.child.exitCode === null) w.child.kill(); });
        await Promise.allSettled(workers.map(w => w.done));
    }
}, 30000);

it('replays the original titles, notes and acknowledgement after another writer and a reopen', async () => {
    const items = [{ type: 'add' as const, title: 'Original work', note: 'Written once' }];
    const first = await f.apply(items, actor, 'lost-reply');
    success(first);
    success(await f.apply([{ type: 'update', ref: first.added[0].id, title: 'Renamed work', note: 'Other writer' }], user));
    const before = await f.store.read(scope.defaultList);
    const changes = await f.store.changes();
    const reopened = await openTodoStore(f.path);
    try {
        const retry = await applyCommands(reopened, scope, actor, { receipt: 'lost-reply', items });
        expect(retry).toEqual({ ...first, replayed: true, currentRev: before.rev });
        expect(await reopened.read(scope.defaultList)).toEqual(before);
        expect(await reopened.changes()).toEqual(changes);
        for (const by of [{ ...actor, id: 'other' }, { ...actor, runId: 'other' }]) {
            const refused = await applyCommands(reopened, scope, by, { receipt: 'lost-reply', items });
            expect(refused.ok).toBe(false);
            expect(JSON.stringify(refused)).toContain('original write was acknowledged');
        }
    } finally { await reopened.close(); }
});

async function fillRemovalList(list: string, runId?: string): Promise<void> {
    success(await applyCommands(f.store, scope, user, { list, receipt: 'removal-plan', items: [
        { type: 'add', title: 'Parent work', note: 'Keep this history' },
        { type: 'add', title: 'First child', parent: { item: 0 } },
        { type: 'add', title: 'Dependent child', parent: { item: 0 }, requires: ['First child'] },
        ...(runId ? [{ type: 'bind' as const, runId, ref: 'Parent work', ops: ['note' as const] }] : []),
    ] }));
}

it('removes whole lists, including receipts and bindings, and leaves other lists intact', async () => {
    await fillRemovalList(scope.defaultList, 'finished-run');
    await fillRemovalList('project:test', 'surviving-run');
    const kept = await f.store.read('project:test');
    const keptChanges = await f.store.changes(0, 'project:test');
    const result = await f.store.removeLists([scope.defaultList, scope.defaultList, 'session:absent'], { neededBy: () => [] });
    expect(result).toEqual({ purged: [scope.defaultList], kept: [] });
    expect(await f.store.removeLists([scope.defaultList])).toEqual({ purged: [], kept: [] });
    expect(await f.store.read(scope.defaultList)).toMatchObject({ rev: 0, elements: [] });
    expect(await f.store.binding('finished-run')).toBeUndefined();
    expect(await f.store.read('project:test')).toEqual(kept);
    expect(await f.store.changes()).toEqual(keptChanges);
    const db = await sql(f.path);
    try {
        for (const table of ['lists', 'elements', 'notes', 'prereqs', 'commands', 'changes', 'bindings']) {
            expect(await db.all(`SELECT count(*) AS n FROM ${table}`)).toEqual([{ n: table === 'elements' ? 3 : 1 }]);
        }
        expect(await db.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally { await db.close(); }
    success(await f.apply([{ type: 'add', title: 'New incarnation' }], user, 'removal-plan'));
});

it('retains every bound list by default and lets the host retain unbound references', async () => {
    await fillRemovalList(scope.defaultList, 'paused-run');
    await fillRemovalList('project:test');
    const before = await f.store.read(scope.defaultList);
    const changes = await f.store.changes();
    expect(await f.store.removeLists([scope.defaultList])).toEqual({ purged: [], kept: [{ list: scope.defaultList, neededBy: ['paused-run'] }] });
    const callback = vi.fn((_list: string, bound: string[]) => bound.length ? bound : ['workflow-reference']);
    expect(await f.store.removeLists([scope.defaultList, 'project:test'], { neededBy: callback })).toEqual({ purged: [], kept: [
        { list: scope.defaultList, neededBy: ['paused-run'] }, { list: 'project:test', neededBy: ['workflow-reference'] },
    ] });
    expect(callback.mock.calls).toEqual([[scope.defaultList, ['paused-run']], ['project:test', []]]);
    expect(await f.store.read(scope.defaultList)).toEqual(before);
    expect(await f.store.changes()).toEqual(changes);
    expect(await f.store.binding('paused-run')).toMatchObject({ list: scope.defaultList });
});

it.each(['reference check', 'SQL delete'])('rolls back all list removals when a later %s fails', async failure => {
    await fillRemovalList(scope.defaultList, 'finished-run');
    await fillRemovalList('project:test', 'other-run');
    const before = await Promise.all([f.store.read(scope.defaultList), f.store.read('project:test')]);
    const changes = await f.store.changes();
    const db = await sql(f.path);
    try {
        if (failure === 'SQL delete') await db.exec("CREATE TRIGGER refuse_removal BEFORE DELETE ON lists WHEN OLD.id='project:test' BEGIN SELECT RAISE(ABORT, 'cannot remove'); END");
        await expect(f.store.removeLists([scope.defaultList, 'project:test'], { neededBy: list => {
            if (failure === 'reference check' && list === 'project:test') throw new Error('cannot remove');
            return [];
        } })).rejects.toThrow('cannot remove');
        expect(await Promise.all([f.store.read(scope.defaultList), f.store.read('project:test')])).toEqual(before);
        expect(await f.store.changes()).toEqual(changes);
        expect(await f.store.binding('finished-run')).toBeDefined();
        expect(await f.store.binding('other-run')).toBeDefined();
        expect(await db.all('SELECT count(*) AS n FROM commands')).toEqual([{ n: 2 }]);
        expect(await db.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally { await db.close(); }
});

it('serializes a removal check with a second connections live write and preserves a needed list', async () => {
    await fillRemovalList(scope.defaultList, 'running');
    const other = await openTodoStore(f.path);
    let entered!: () => void;
    const checking = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const removal = f.store.removeLists([scope.defaultList], { neededBy: async (_list, bound) => { entered(); await held; return bound; } });
    try {
        await checking;
        const write = applyCommands(other, scope, { ...actor, runId: 'running' }, { receipt: 'during-removal', items: [{ type: 'update', ref: 'Parent work', note: 'Acknowledged live write' }] });
        release();
        expect(await removal).toEqual({ purged: [], kept: [{ list: scope.defaultList, neededBy: ['running'] }] });
        success(await write);
        expect((await f.store.read(scope.defaultList)).elements.find(e => e.title === 'Parent work')?.notes.at(-1)?.text).toBe('Acknowledged live write');
        expect((await f.store.read(scope.defaultList)).rev).toBe(2);
    } finally { release(); await removal; await other.close(); }
});
