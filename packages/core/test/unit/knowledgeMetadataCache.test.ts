/**
 * What is on file is read from the engine once and kept in process, so the
 * topic index and the scope summary never fetch every row whole. The base's
 * own writes keep the copy current; a reconnect or a failed write makes it
 * read again.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { engineLockPath, GrizabellaClient } from '../../src/services/knowledge/GrizabellaClient.js';
import { KNOWLEDGE_OBJECT_TYPE, KnowledgeBase } from '../../src/services/knowledge/KnowledgeBase.js';
import type { StoreObject } from '../../src/services/knowledge/types.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

let store: InMemoryKnowledgeStore;
let kb: KnowledgeBase;

const rpg = { projectId: 'rpg', taskId: 'rpg:combat' };
const claim = (over: Record<string, unknown> = {}) => ({
  type: 'library', subtype: 'ml', topic: 'ggml', title: 'A claim', content: 'Something that is true.', ...over,
});

/** What a base reading the store from scratch reports: the ground truth. */
async function fresh() {
  const again = new KnowledgeBase(store);
  return {
    topics: await again.topics({ includeAllScopes: true }),
    mine: await again.topics({ visibleTo: rpg }),
    summary: await again.scopeSummary(),
  };
}

async function current() {
  return {
    topics: await kb.topics({ includeAllScopes: true }),
    mine: await kb.topics({ visibleTo: rpg }),
    summary: await kb.scopeSummary(),
  };
}

beforeEach(() => {
  store = new InMemoryKnowledgeStore();
  kb = new KnowledgeBase(store);
});

describe('the metadata cache', () => {
  it('is read once, and every kind of write keeps the topics and the scope summary right without reading again', async () => {
    const a = await kb.add(claim());
    const b = await kb.add(claim({ title: 'Another', scope: 'project', scopeId: rpg.projectId }));
    await kb.topics();
    const reads = store.calls.findObjects;

    const c = await kb.add(claim({ topic: 'd3', subtype: 'web', scope: 'task', scopeId: rpg.taskId }));
    const a2 = await kb.update(a.id, { content: 'Corrected.' }, 'was wrong');
    const moved = await kb.update(b.id, { topic: 'cmake', type: 'tool' }, 're-filed');
    const d = await kb.add(claim({ title: 'd', scope: 'task', scopeId: rpg.taskId }));
    const e = await kb.add(claim({ title: 'e', scope: 'task', scopeId: rpg.taskId }));
    const conflict = await kb.flagConflict({ ids: [d.id, e.id], title: 'Unsettled', content: 'Both.', conflictNote: 'Nobody knows.' });
    const f = await kb.add(claim({ title: 'f', topic: 'gguf' }));
    const merged = await kb.merge({ ids: [a2.id, f.id], title: 'merged', content: 'One claim.', reason: 'same' });
    await kb.resolve({ winnerId: conflict.id, loserIds: [], reason: 'settled' });
    await kb.retire(moved.id, 'no longer true');
    await kb.deleteEntry(c.id);
    expect(await kb.get(merged.id)).not.toBeNull();

    const seen = await current();
    expect(store.calls.findObjects).toBe(reads);
    expect(seen.summary.reduce((n, s) => n + s.entries, 0)).toBe(2); // the merge and the settled conflict
    expect(seen).toEqual(await fresh()); // a second base, so a second read

    // Deleting a scope reads that scope's rows to delete them, and nothing else.
    await kb.add(claim({ title: 'g', scope: 'task', scopeId: rpg.taskId }));
    const beforePurge = store.calls.findObjects;
    await kb.purgeScopes({ taskIds: [rpg.taskId] });
    const after = await current();
    expect(store.calls.findObjects).toBe(beforePurge + 1);
    expect(after.summary.map((s) => s.scope)).toEqual(['global']);
    expect(after).toEqual(await fresh());
  });

  it('answers the prompt synchronously only once read, and never reads on its own', async () => {
    await kb.add(claim());
    expect(kb.cachedTopics()).toBeUndefined();
    expect(store.calls.findObjects ?? 0).toBe(0);
    await kb.loadMetadata();
    expect(kb.cachedTopics()).toEqual([expect.objectContaining({ topic: 'ggml', count: 1 })]);
    await kb.add(claim({ topic: 'd3' }));
    expect(kb.cachedTopics()?.map((t) => t.topic)).toEqual(['d3', 'ggml']);
    expect(store.calls.findObjects).toBe(1);
  });

  it('keeps a write that lands while it is being read', async () => {
    await kb.add(claim());
    const read = store.findObjects.bind(store);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    store.findObjects = async (...args) => {
      const rows = await read(...args);
      await gate;
      return rows;
    };
    const loading = kb.topics();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await kb.add(claim({ topic: 'd3' }));
    release();
    expect((await loading).map((t) => t.topic)).toEqual(['d3', 'ggml']);
    expect((await kb.topics()).map((t) => t.topic)).toEqual(['d3', 'ggml']);
  });

  it('reads again after the store reconnects, or after a write that may not have landed', async () => {
    let epoch = 1;
    (store as InMemoryKnowledgeStore & { connectionEpoch(): number }).connectionEpoch = () => epoch;
    await kb.add(claim());
    await kb.topics();
    expect(store.calls.findObjects).toBe(1);
    await kb.topics();
    expect(store.calls.findObjects).toBe(1);

    // Another process wrote while we were disconnected.
    await new KnowledgeBase(new InMemoryKnowledgeStoreView(store)).add(claim({ topic: 'd3' }));
    epoch = 2;
    expect(kb.cachedTopics()).toBeUndefined();
    expect((await kb.topics()).map((t) => t.topic)).toEqual(['d3', 'ggml']);
    expect(store.calls.findObjects).toBe(2);

    const upsert = store.upsertObject.bind(store);
    store.upsertObject = async () => { throw new Error('timed out'); };
    await expect(kb.add(claim({ topic: 'gguf' }))).rejects.toThrow('timed out');
    store.upsertObject = upsert;
    await kb.topics();
    expect(store.calls.findObjects).toBe(3);
  });

  it("reads the reader's own knowledge by scope, not the whole base", async () => {
    await kb.add(claim({ title: 'global' }));
    await kb.add(claim({ title: 'project', scope: 'project', scopeId: rpg.projectId }));
    await kb.add(claim({ title: 'task', scope: 'task', scopeId: rpg.taskId }));
    await kb.add(claim({ title: 'elsewhere', scope: 'project', scopeId: 'other' }));
    const filters: Array<Record<string, unknown>> = [];
    const read = store.findObjects.bind(store);
    store.findObjects = async (type, filter, limit) => { filters.push(filter); return read(type, filter, limit); };
    expect((await kb.query({ ownOnly: true, visibleTo: rpg })).map((e) => e.title).sort()).toEqual(['project', 'task']);
    expect(filters).toEqual([{ scope: 'project', scope_id: rpg.projectId }, { scope: 'task', scope_id: rpg.taskId }]);
  });
});

describe('the engine client', () => {
  const server = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/big-answer-mcp-server.mjs');
  let client: GrizabellaClient | undefined;
  let dir: string;
  let dbPath: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-engine-'));
    dbPath = path.join(dir, 'db');
  });
  afterEach(async () => {
    await client?.close();
    client = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** Stand in for the engine's tool calls; `projects` says whether it takes `properties` (0.8.1). */
  function engine(c: GrizabellaClient, projects: boolean): Array<Record<string, unknown>> {
    const calls: Array<Record<string, unknown>> = [];
    const row: StoreObject = {
      id: 'x', object_type_name: KNOWLEDGE_OBJECT_TYPE,
      properties: { type: 'library', topic: 'ggml', content: 'c'.repeat(10_000), status: 'active' },
    };
    (c as unknown as { call: (name: string, args: Record<string, unknown>) => Promise<unknown> }).call = async (name, args) => {
      calls.push(args);
      const wanted = args.properties as string[] | undefined;
      if (!wanted) return [row];
      if (!projects) throw new Error(`Grizabella ${name} failed: 1 validation error for call[find_objects]\nproperties\n  Unexpected keyword argument`);
      return [{ ...row, properties: Object.fromEntries(wanted.map((k) => [k, row.properties[k]])) }];
    };
    return calls;
  }
  const projected = [{ id: 'x', object_type_name: KNOWLEDGE_OBJECT_TYPE, properties: { type: 'library', topic: 'ggml', status: 'active' } }];

  it('asks the engine for the metadata columns only', async () => {
    client = new GrizabellaClient({ command: 'unused', dbPath: 'unused' });
    const calls = engine(client, true);
    expect(await client.listMetadata(KNOWLEDGE_OBJECT_TYPE, ['type', 'topic', 'status'])).toEqual(projected);
    expect(calls).toEqual([{ type_name: KNOWLEDGE_OBJECT_TYPE, properties: ['type', 'topic', 'status'] }]);
  });

  it('cuts whole rows down itself when the engine cannot project, and stops asking', async () => {
    client = new GrizabellaClient({ command: 'unused', dbPath: 'unused' });
    const calls = engine(client, false);
    expect(await client.listMetadata(KNOWLEDGE_OBJECT_TYPE, ['type', 'topic', 'status'])).toEqual(projected);
    expect(await client.listMetadata(KNOWLEDGE_OBJECT_TYPE, ['type', 'topic', 'status'])).toEqual(projected);
    expect(calls.filter((a) => a.properties)).toHaveLength(1);
  });

  it('counts its connections, so a cache knows when the engine was reconnected', async () => {
    client = new GrizabellaClient({ command: process.execPath, args: [server], dbPath, env: { BIG_ANSWER_BYTES: '1024' } });
    expect(client.connectionEpoch()).toBe(0);
    await client.listObjectTypes();
    await client.listObjectTypes();
    expect(client.connectionEpoch()).toBe(1);
    await client.close();
    await client.listObjectTypes();
    expect(client.connectionEpoch()).toBe(2);
  }, 60_000);

  it('stops an engine that was still starting when it was closed, instead of leaving it running unowned', async () => {
    const pidFile = path.join(dir, 'engine.pid');
    client = new GrizabellaClient({ command: process.execPath, args: [server], dbPath, env: { BIG_ANSWER_BYTES: '1024', PID_FILE: pidFile } });
    const starting = client.connect();
    await client.close();
    await expect(starting).rejects.toThrow(/closed while its engine was starting/);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(alive(pid)).toBe(false);
    expect(client.connectionEpoch()).toBe(0);
    expect(fs.existsSync(engineLockPath(dbPath))).toBe(false);
    // The client still works afterwards.
    expect(await client.listObjectTypes()).toHaveLength(1);
  }, 60_000);

  it('refuses to start a second engine on a database another live process runs one on', async () => {
    const lock = engineLockPath(dbPath);
    fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, token: 'theirs', at: new Date().toISOString() }));
    client = new GrizabellaClient({ command: process.execPath, args: [server], dbPath, env: { BIG_ANSWER_BYTES: '1024' } });
    await expect(client.listObjectTypes()).rejects.toThrow(`Another process (pid ${process.ppid}) runs the knowledge engine`);
    expect(JSON.parse(fs.readFileSync(lock, 'utf8')).token).toBe('theirs');

    // A lock left by a process that is gone is taken over, and given up on close.
    fs.writeFileSync(lock, JSON.stringify({ pid: 2_147_483_646, token: 'dead', at: new Date().toISOString() }));
    expect(await client.listObjectTypes()).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(lock, 'utf8')).pid).toBe(process.pid);
    await client.close();
    expect(fs.existsSync(lock)).toBe(false);
  }, 60_000);
});

/** The same rows through a second store object: another process writing to the engine. */
class InMemoryKnowledgeStoreView extends InMemoryKnowledgeStore {
  constructor(shared: InMemoryKnowledgeStore) {
    super();
    for (const [name, def] of shared.objectTypes) this.objectTypes.set(name, def);
    for (const [name, def] of shared.embeddings) this.embeddings.set(name, def);
    (this as { objects: Map<string, StoreObject> }).objects = shared.objects;
  }
}
