import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CONFLICTS_WITH_RELATION,
  KNOWLEDGE_EMBEDDING,
  KNOWLEDGE_OBJECT_TYPE,
  KnowledgeBase,
  SUPERSEDES_RELATION,
} from '../../src/services/knowledge/KnowledgeBase.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

let store: InMemoryKnowledgeStore;
let kb: KnowledgeBase;

beforeEach(() => {
  store = new InMemoryKnowledgeStore();
  kb = new KnowledgeBase(store, { embeddingModel: 'test-model' });
});

const ggmlLayout = {
  type: 'Library', subtype: 'ML', topic: ' GGML ',
  title: 'GGML tensor layout',
  content: 'A ggml_tensor stores its shape in ne[] (ne[0] innermost) and byte strides in nb[].',
  evidence: 'ggml/include/ggml.h struct ggml_tensor',
  confidence: 'verified' as const,
  tags: ['Tensors', 'layout '],
};

describe('schema', () => {
  it('is created once per store and reused afterwards', async () => {
    await kb.add(ggmlLayout);
    await kb.add({ ...ggmlLayout, title: 'second' });
    expect(store.calls.createObjectType).toBe(1);
    expect(store.objectTypes.has(KNOWLEDGE_OBJECT_TYPE)).toBe(true);
    expect([...store.relationTypes.keys()].sort()).toEqual([CONFLICTS_WITH_RELATION, SUPERSEDES_RELATION]);
    expect(store.embeddings.get(KNOWLEDGE_EMBEDDING)?.embedding_model).toBe('test-model');

    // A second base over the same store finds the schema and does not recreate it.
    const again = new KnowledgeBase(store);
    await again.topics();
    expect(store.calls.createObjectType).toBe(1);
    expect(store.calls.createRelationType).toBe(2);
    expect(store.calls.createEmbeddingDefinition).toBe(1);
  });

  it('finishes a first start that stopped after the object type', async () => {
    const createRelationType = store.createRelationType.bind(store);
    store.createRelationType = async () => { throw new Error('Request timed out'); };
    await expect(kb.add(ggmlLayout)).rejects.toThrow('timed out');
    expect(store.objectTypes.has(KNOWLEDGE_OBJECT_TYPE)).toBe(true);
    expect(store.relationTypes.size).toBe(0);
    expect(store.embeddings.size).toBe(0);

    // The next start creates the relation types it lacks; the first search
    // finds the embedding definition missing, creates it and asks again.
    store.createRelationType = createRelationType;
    const again = new KnowledgeBase(store, { embeddingModel: 'test-model' });
    const entry = await again.add(ggmlLayout);
    expect([...store.relationTypes.keys()].sort()).toEqual([CONFLICTS_WITH_RELATION, SUPERSEDES_RELATION]);
    const hits = await again.query({ text: 'ggml tensor layout' });
    expect(hits.map((h) => h.id)).toEqual([entry.id]);
    expect(hits[0].relevance).toBeDefined();
    expect(store.embeddings.get(KNOWLEDGE_EMBEDDING)?.embedding_model).toBe('test-model');
    expect(again.usesKeywordSearch()).toBe(false);
  });
});

describe('semantic search recovery', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a timed-out search falls back for that question only', async () => {
    await kb.add(ggmlLayout);
    const findSimilar = store.findSimilar.bind(store);
    store.findSimilar = async () => { throw new Error('MCP error -32001: Request timed out'); };
    expect(await kb.query({ text: 'ggml tensor' })).toHaveLength(1);
    expect(kb.usesKeywordSearch()).toBe(false);
    store.findSimilar = findSimilar;
    expect((await kb.query({ text: 'ggml tensor' }))[0].relevance).toBeDefined();
  });

  it('a broken search is tried again after a few minutes, without a reconnect', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await kb.add(ggmlLayout);
    store.similarityBroken = true;
    await kb.query({ text: 'ggml tensor' });
    expect(kb.usesKeywordSearch()).toBe(true);
    store.similarityBroken = false;
    vi.setSystemTime(Date.now() + 60_000);
    await kb.query({ text: 'ggml tensor' });
    expect(kb.usesKeywordSearch()).toBe(true);
    vi.setSystemTime(Date.now() + 5 * 60_000);
    expect((await kb.query({ text: 'ggml tensor' }))[0].relevance).toBeDefined();
    expect(kb.usesKeywordSearch()).toBe(false);
  });

  it('a failure stays on record until a search works, and asking after it tries one when due', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await kb.add(ggmlLayout);
    expect(kb.searchHealth()).toBeNull();
    store.similarityBroken = true;
    const since = Date.now();
    await kb.query({ text: 'ggml tensor' });
    const attempts = store.calls.findSimilar;
    expect(kb.searchHealth()).toMatchObject({ since });
    expect(store.calls.findSimilar).toBe(attempts);

    // Due, and still broken: the same failure, not a new one.
    vi.setSystemTime(since + 6 * 60_000);
    expect(kb.searchHealth()).toMatchObject({ since });
    await kb.probeSearch();
    expect(store.calls.findSimilar).toBe(attempts! + 1);
    expect(kb.searchHealth()).toMatchObject({ since });
    expect(kb.usesKeywordSearch()).toBe(true);

    // Repaired: nobody queries, the next look clears it.
    store.similarityBroken = false;
    vi.setSystemTime(since + 12 * 60_000);
    kb.searchHealth();
    await kb.probeSearch();
    expect(kb.searchHealth()).toBeNull();
    expect(kb.usesKeywordSearch()).toBe(false);
  });

  it('timeouts count as a failure only once they have gone on for a while', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await kb.add(ggmlLayout);
    store.findSimilar = async () => { throw new Error('MCP error -32001: Request timed out'); };
    const since = Date.now();
    await kb.query({ text: 'ggml tensor' });
    expect(kb.searchHealth()).toBeNull();
    await kb.probeSearch();
    vi.setSystemTime(since + 6 * 60_000);
    await kb.query({ text: 'ggml tensor' });
    expect(kb.searchHealth()).toEqual({ since, message: 'MCP error -32001: Request timed out' });
    await kb.probeSearch();
  });

  it('the keyword fallback reads only the scopes the reader can see, live rows only', async () => {
    await kb.add(ggmlLayout);
    await kb.add({ ...ggmlLayout, title: 'elsewhere', scope: 'project', scopeId: 'other' });
    store.similarityBroken = true;
    const filters: Array<Record<string, unknown>> = [];
    const read = store.findObjects.bind(store);
    store.findObjects = async (type, filter, limit) => { filters.push({ ...filter, limit }); return read(type, filter, limit); };
    const hits = await kb.query({ text: 'ggml tensor', visibleTo: { projectId: 'mine', taskId: 'mine:default' } });
    expect(hits.map((h) => h.title)).toEqual(['GGML tensor layout']);
    expect(filters).toEqual([
      { scope: 'global', status: 'active', limit: 1000 },
      { scope: 'global', status: 'conflict', limit: 1000 },
      { scope: 'project', scope_id: 'mine', status: 'active', limit: 1000 },
      { scope: 'project', scope_id: 'mine', status: 'conflict', limit: 1000 },
      { scope: 'task', scope_id: 'mine:default', status: 'active', limit: 1000 },
      { scope: 'task', scope_id: 'mine:default', status: 'conflict', limit: 1000 },
    ]);
  });

  it('retries search and duplicate checks after the engine reconnects', async () => {
    let epoch = 1;
    Object.assign(store, { connectionEpoch: () => epoch });
    await kb.add(ggmlLayout);
    store.similarityBroken = true;
    expect(await kb.query({ text: 'ggml tensor' })).toHaveLength(1);
    expect(kb.usesKeywordSearch()).toBe(true);
    const attempts = store.calls.findSimilar;
    store.similarityBroken = false;
    await kb.query({ text: 'ggml tensor' });
    expect(store.calls.findSimilar).toBe(attempts);
    epoch += 1;
    const duplicate = await kb.addChecked(ggmlLayout);
    expect(duplicate.added).toBe(false);
    expect(kb.usesKeywordSearch()).toBe(false);
    expect((await kb.query({ text: 'ggml tensor' }))[0].relevance).toBeDefined();
  });
});

describe('filing and looking up', () => {
  it('normalises the metadata keys and tags, and matches them case-insensitively', async () => {
    const entry = await kb.add(ggmlLayout);
    expect([entry.type, entry.subtype, entry.topic]).toEqual(['library', 'ml', 'ggml']);
    expect(entry.tags).toEqual(['tensors', 'layout']);
    expect(entry.status).toBe('active');
    expect(entry.version).toBe(1);

    expect(await kb.query({ type: 'LIBRARY', subtype: 'ml', topic: 'Ggml' })).toHaveLength(1);
    expect(await kb.query({ topic: 'ggml' })).toHaveLength(1);
    expect(await kb.query({ topic: 'd3' })).toHaveLength(0);
  });

  it('refuses an entry without its filing keys or its claim', async () => {
    await expect(kb.add({ ...ggmlLayout, topic: '  ' })).rejects.toThrow('`topic` is required');
    await expect(kb.add({ ...ggmlLayout, content: '' })).rejects.toThrow('`content` is required');
  });

  it('answers a free-text question by meaning, within the metadata scope', async () => {
    await kb.add(ggmlLayout);
    await kb.add({
      type: 'library', subtype: 'ml', topic: 'ggml',
      title: 'GGML graph allocator',
      content: 'ggml_gallocr assigns buffers to graph tensors by simulating the allocation in topological order.',
    });
    await kb.add({
      type: 'library', subtype: 'web', topic: 'd3',
      title: 'd3 linear scales',
      content: 'd3.scaleLinear maps a numeric domain onto a range by linear interpolation.',
    });

    const hits = await kb.query({ text: 'how does the graph allocator assign buffers to tensors', limit: 1 });
    expect(hits.map((h) => h.title)).toEqual(['GGML graph allocator']);

    const scoped = await kb.query({ type: 'library', subtype: 'web', text: 'graph allocator buffers' });
    expect(scoped.every((h) => h.subtype === 'web')).toBe(true);
  });

  it('falls back to word overlap when the store cannot search by meaning', async () => {
    await kb.add(ggmlLayout);
    await kb.add({ type: 'library', subtype: 'ml', topic: 'ggml', title: 'GGML graph allocator', content: 'ggml_gallocr assigns buffers in topological order.' });
    store.similarityBroken = true;
    const hits = await kb.query({ text: 'graph allocator buffers' });
    expect(hits.map((h) => h.title)).toEqual(['GGML graph allocator']);
    // Once known broken, the store is not asked again.
    const before = store.calls.findSimilar;
    await kb.query({ text: 'strides' });
    expect(store.calls.findSimilar).toBe(before);
  });

  it('keeps records out of an untyped question unless asked to include them, and the log and guidelines always', async () => {
    const text = 'ggml allocator buffer reuse';
    await kb.add({ type: 'library', topic: 'ggml', title: 'ggml allocator', content: 'buffer reuse across graphs' });
    await kb.add({ type: 'record', topic: 'ggml', title: 'ggml allocator sweep 2026-10-30', content: 'buffer reuse saved 12%' });
    await kb.add({ type: 'activity-log', subtype: 'p', topic: 't', title: 'ggml allocator session', content: 'buffer reuse work' });
    await kb.add({ type: 'guideline', topic: 'ggml', title: 'ggml allocator rule', content: 'buffer reuse first' });
    expect((await kb.query({ text })).map((e) => e.type)).toEqual(['library']);
    expect((await kb.query({ text, includeRecords: true })).map((e) => e.type).sort()).toEqual(['library', 'record']);
    expect((await kb.query({ text, type: 'record' })).map((e) => e.type)).toEqual(['record']);
  });

  it('names the type of each entry close to an agent\'s write, and a record that close never refuses it', async () => {
    const claim = { type: 'library', topic: 'ggml', title: 'alpha bravo charlie', content: 'delta echo foxtrot golf hotel india juliet' };
    const record = await kb.add({ ...claim, type: 'record' });
    const near = { ...claim, content: `${claim.content} kilo` };
    const added = await kb.addChecked(near);
    expect(added).toMatchObject({
      added: true,
      related: [{ id: record.id, title: claim.title, path: 'record/ggml', type: 'record', relevance: 0.95 }],
      hints: [expect.stringMatching(/^A record on file .* a record is one run's result\./)],
    });
    // Now a claim is on file that close: refused, and the refusal says what kind of entry it is.
    const refused = await kb.addChecked(near);
    expect(refused).toMatchObject({ added: false, duplicateOf: { path: 'library/ggml', type: 'library' } });
  });

  it('lists what is on file as a topic index', async () => {
    await kb.add(ggmlLayout);
    await kb.add({ ...ggmlLayout, title: 'another ggml fact' });
    await kb.add({ type: 'library', subtype: 'web', topic: 'd3', title: 'd3', content: 'scales' });
    expect(await kb.topics()).toEqual([
      expect.objectContaining({ type: 'library', subtype: 'ml', topic: 'ggml', count: 2, conflicts: 0 }),
      expect.objectContaining({ type: 'library', subtype: 'web', topic: 'd3', count: 1 }),
    ]);
    expect(await kb.topics({ subtype: 'web' })).toHaveLength(1);
  });
});

describe('versions', () => {
  it('replaces an entry with a new version and keeps the old one as history', async () => {
    const v1 = await kb.add(ggmlLayout);
    const v2 = await kb.update(v1.id, { content: 'Corrected: nb[0] is the element size, not a stride in elements.' }, 'nb[0] was described wrongly');

    expect(v2.id).not.toBe(v1.id);
    expect(v2.version).toBe(2);
    expect(v2.status).toBe('active');
    expect(v2.title).toBe(v1.title); // unchanged fields carry over

    const old = await kb.get(v1.id);
    expect(old?.status).toBe('superseded');
    expect(old?.supersededBy).toBe(v2.id);
    expect(await kb.relationsOf(v1.id)).toMatchObject({ supersededBy: [v2.id] });
    expect(await kb.relationsOf(v2.id)).toMatchObject({ supersedes: [v1.id] });

    // Only the current version comes back, unless history is asked for.
    expect((await kb.query({ topic: 'ggml' })).map((e) => e.id)).toEqual([v2.id]);
    expect(await kb.query({ topic: 'ggml', includeSuperseded: true })).toHaveLength(2);
  });

  it('will not update a version that is already history', async () => {
    const v1 = await kb.add(ggmlLayout);
    await kb.update(v1.id, { content: 'v2' }, 'fix');
    await expect(kb.update(v1.id, { content: 'v3' }, 'fix again')).rejects.toThrow(/superseded/);
  });

  it('retires an entry with a reason and no replacement', async () => {
    const e = await kb.add(ggmlLayout);
    const retired = await kb.retire(e.id, 'the API was removed');
    expect(retired.status).toBe('superseded');
    expect(retired.note).toBe('Retired: the API was removed');
    expect(await kb.query({ topic: 'ggml' })).toHaveLength(0);
  });
});

describe('consolidation', () => {
  it('finds topics with several current entries and look-alikes filed elsewhere', async () => {
    const a = await kb.add(ggmlLayout);
    const b = await kb.add({ ...ggmlLayout, title: 'GGML tensor strides', content: 'ggml_tensor keeps strides in nb[] and shape in ne[], innermost first.' });
    const c = await kb.add({ ...ggmlLayout, topic: 'llama.cpp', title: 'Tensor layout in llama.cpp', content: 'llama.cpp tensors are ggml_tensor: shape in ne[] innermost first, byte strides in nb[].' });
    const d = await kb.add({ type: 'library', subtype: 'web', topic: 'd3', title: 'd3', content: 'd3.scaleLinear interpolates a domain onto a range.' });

    const found = await kb.findConflictCandidates();
    expect(found.examined).toBe(4);
    expect(found.groups).toHaveLength(1);
    expect(found.groups[0].entries.map((e) => e.id).sort()).toEqual([a.id, b.id].sort());
    // The llama.cpp entry says the same thing under another topic; d3 reads nothing alike.
    const pairs = found.nearDuplicates.map((p) => [p.a.id, p.b.id]);
    expect(pairs.some((p) => p.includes(c.id))).toBe(true);
    expect(pairs.some((p) => p.includes(d.id))).toBe(false);
  });

  it('still reports the metadata groups when the store cannot embed', async () => {
    await kb.add(ggmlLayout);
    await kb.add({ ...ggmlLayout, title: 'two' });
    store.similarityBroken = true;
    const found = await kb.findConflictCandidates();
    expect(found.groups).toHaveLength(1);
    expect(found.nearDuplicates).toEqual([]);
  });

  it('resolves a contradiction: the winner stays, the loser is superseded by it', async () => {
    const right = await kb.add(ggmlLayout);
    const wrong = await kb.add({ ...ggmlLayout, title: 'wrong', content: 'ne[0] is the outermost dimension.' });
    const winner = await kb.resolve({ winnerId: right.id, loserIds: [wrong.id], reason: 'ggml.h comment says ne[0] is innermost' });
    expect(winner.id).toBe(right.id);
    expect((await kb.get(wrong.id))?.supersededBy).toBe(right.id);
    expect((await kb.query({ topic: 'ggml' })).map((e) => e.id)).toEqual([right.id]);
  });

  it('merges duplicates into one entry that supersedes them all', async () => {
    const a = await kb.add({ ...ggmlLayout, confidence: 'likely', evidence: 'read the header' });
    const b = await kb.add({ ...ggmlLayout, title: 'GGML tensor strides', confidence: 'verified', evidence: 'ran a test', tags: ['strides'] });
    const merged = await kb.merge({ ids: [a.id, b.id], title: 'GGML tensor layout and strides', content: 'Both facts, once.', reason: 'same claim twice' });
    expect(merged.status).toBe('active');
    expect(merged.version).toBe(2);
    expect(merged.confidence).toBe('verified');
    expect(merged.evidence).toContain('read the header');
    expect(merged.evidence).toContain('ran a test');
    expect(merged.tags.sort()).toEqual(['layout', 'strides', 'tensors']);
    expect((await kb.query({ topic: 'ggml' })).map((e) => e.id)).toEqual([merged.id]);
    expect((await kb.relationsOf(merged.id)).supersedes.sort()).toEqual([a.id, b.id].sort());
  });

  it('records an unsettled contradiction as one flagged entry the user is asked about', async () => {
    const a = await kb.add(ggmlLayout);
    const b = await kb.add({ ...ggmlLayout, title: 'contra', content: 'ne[0] is the outermost dimension.' });
    const flagged = await kb.flagConflict({
      ids: [a.id, b.id],
      title: 'Which end of ne[] is innermost?',
      content: 'Position A: ne[0] innermost (header comment). Position B: ne[0] outermost (a blog post).',
      conflictNote: 'Check ggml.h and a memory dump of a 2-D tensor.',
    });
    expect(flagged.status).toBe('conflict');
    expect(flagged.conflictNote).toBe('Check ggml.h and a memory dump of a 2-D tensor.');
    expect(flagged.confidence).toBe('unverified');

    // Queries surface it — as the ONE entry for the topic — and it is on the user's list.
    const current = await kb.query({ topic: 'ggml' });
    expect(current.map((e) => e.id)).toEqual([flagged.id]);
    expect((await kb.pendingConflicts()).map((e) => e.id)).toEqual([flagged.id]);
    expect((await kb.relationsOf(flagged.id)).conflictsWith.sort()).toEqual([a.id, b.id].sort());
    expect((await kb.topics())[0]).toMatchObject({ count: 1, conflicts: 1 });

    // Settling it: an update produces an active version and clears the flag.
    const settled = await kb.update(flagged.id, { content: 'ne[0] is innermost; verified with a dump.', confidence: 'verified' }, 'dumped a tensor');
    expect(settled.status).toBe('active');
    expect(settled.conflictNote).toBeUndefined();
    expect(await kb.pendingConflicts()).toEqual([]);
  });

  it('a resolve can also settle a conflict entry in favour of one of its positions', async () => {
    const a = await kb.add(ggmlLayout);
    const b = await kb.add({ ...ggmlLayout, title: 'contra', content: 'the other way round' });
    const flagged = await kb.flagConflict({ ids: [a.id, b.id], title: 't', content: 'c', conflictNote: 'n' });
    const settled = await kb.resolve({ winnerId: flagged.id, loserIds: [], reason: 'position A confirmed' });
    expect(settled.status).toBe('active');
    expect(settled.note).toBe('Resolved: position A confirmed');
    expect(await kb.pendingConflicts()).toEqual([]);
  });

  it('needs at least two distinct entries to merge or flag', async () => {
    const a = await kb.add(ggmlLayout);
    await expect(kb.merge({ ids: [a.id, a.id], title: 't', content: 'c', reason: 'r' })).rejects.toThrow(/two distinct/);
  });

  it('never lets a narrower winner supersede a claim other readers rely on', async () => {
    const global = await kb.add(ggmlLayout);
    const mine = await kb.add({ ...ggmlLayout, title: 'mine', scope: 'project', scopeId: 'proj-a' });
    await expect(kb.resolve({ winnerId: mine.id, loserIds: [global.id], reason: 'r' }))
      .rejects.toThrow(/read where .* is not/);
    expect((await kb.get(global.id))?.status).toBe('active');
    // Everyone else still has the claim.
    expect((await kb.query({ topic: 'ggml', visibleTo: { projectId: 'proj-b' } })).map((e) => e.id)).toEqual([global.id]);

    // The other way round is fine, and so is a project winning over one of its own tasks.
    const task = await kb.add({ ...ggmlLayout, title: 'task', scope: 'task', scopeId: 'proj-a:combat' });
    await kb.resolve({ winnerId: mine.id, loserIds: [task.id], reason: 'r' });
    expect((await kb.get(task.id))?.supersededBy).toBe(mine.id);
    await kb.resolve({ winnerId: global.id, loserIds: [mine.id], reason: 'r' });
    expect((await kb.get(mine.id))?.supersededBy).toBe(global.id);
  });

  it('refuses a superseded winner or loser, and writes nothing when it refuses', async () => {
    const v1 = await kb.add(ggmlLayout);
    const v2 = await kb.update(v1.id, { title: 'revised' }, 'clearer');
    const other = await kb.add({ ...ggmlLayout, title: 'other', topic: 'gguf' });
    await expect(kb.resolve({ winnerId: v1.id, loserIds: [], reason: 'r' })).rejects.toThrow(/already superseded by/);
    expect((await kb.query({ topic: 'ggml' })).map((e) => e.id)).toEqual([v2.id]);

    await expect(kb.resolve({ winnerId: v2.id, loserIds: [other.id, v1.id], reason: 'r' })).rejects.toThrow(/already superseded/);
    // The first loser was checked, not written: it is still live.
    expect((await kb.get(other.id))?.status).toBe('active');
    expect((await kb.get(v1.id))?.supersededBy).toBe(v2.id);
    expect((await kb.relationsOf(v2.id)).supersedes).toEqual([v1.id]);
  });
});

describe('bounded provenance history', () => {
  async function chain(length = 3) {
    const entries = [await kb.add(ggmlLayout)];
    for (let i = 1; i < length; i++) entries.push(await kb.update(entries.at(-1)!.id, { title: `revision ${i}` }, `reason ${i}`));
    return entries;
  }

  function storedEdges(history: Awaited<ReturnType<KnowledgeBase['history']>>) {
    for (const edge of [...history.edges, ...history.cycles]) {
      expect(store.relations).toContainEqual(expect.objectContaining({
        id: edge.id, source_object_instance_id: edge.from, target_object_instance_id: edge.to,
        relation_type_name: edge.relation, properties: edge.properties,
      }));
      expect(history.nodes.some((n) => n.id === edge.from)).toBe(true);
      expect(history.nodes.some((n) => n.id === edge.to)).toBe(true);
    }
    expect(history.note).toBe('provenance, not valid-time history');
    expect(history.nodes.every((n) => !('content' in n) && !('createdAt' in n))).toBe(true);
  }

  async function link(from: string, to: string, relation = SUPERSEDES_RELATION) {
    await store.addRelation({ id: `edge-${store.relations.length}`, relation_type_name: relation,
      source_object_instance_id: from, target_object_instance_id: to, properties: { reason: 'stored reason', legacy: true } });
  }

  it('walks a linear chain in both directions without inventing edges from version or time', async () => {
    const [a, b, c] = await chain();
    for (const [start, order] of [[c.id, [c.id, b.id, a.id]], [a.id, [a.id, b.id, c.id]]] as const) {
      const history = await kb.history(start);
      expect(history.nodes.map((n) => n.id)).toEqual(order);
      expect(history.edges.map((e) => [e.from, e.to])).toEqual(start === c.id ? [[c.id, b.id], [b.id, a.id]] : [[b.id, a.id], [c.id, b.id]]);
      expect(history).toMatchObject({ truncated: false, hidden: 0, missing: 0, cycles: [], counts: { examined: 3, expanded: 3, nodes: 3, edges: 2, relations: 2 } });
      storedEdges(history);
    }
    store.relations.length = 0;
    const unlinked = await kb.history(c.id);
    expect(unlinked.nodes.map((n) => n.id)).toEqual([c.id]);
    expect(unlinked.edges).toEqual([]);
  });

  it('includes three merge parents and does not mistake converging paths for cycles', async () => {
    const parents = await Promise.all([1, 2, 3].map((n) => kb.add({ ...ggmlLayout, title: `parent ${n}` })));
    const merged = await kb.merge({ ids: parents.map((p) => p.id), title: 'merged', content: 'merged claim', reason: 'same claim' });
    const history = await kb.history(merged.id);
    expect(history.nodes).toHaveLength(4);
    expect(history.edges.map((e) => e.to).sort()).toEqual(parents.map((p) => p.id).sort());
    expect(history.cycles).toEqual([]);
    storedEdges(history);
    const base = await kb.add(ggmlLayout);
    for (const parent of parents) await link(parent.id, base.id);
    const diamond = await kb.history(base.id);
    expect(diamond.nodes).toHaveLength(5);
    expect(diamond.cycles).toEqual([]);
    storedEdges(diamond);
  });

  it('treats a retired entry without replacement as a terminal node', async () => {
    const entry = await kb.add(ggmlLayout);
    await kb.retire(entry.id, 'no longer useful');
    const history = await kb.history(entry.id);
    expect(history.nodes).toEqual([expect.objectContaining({ id: entry.id, status: 'superseded' })]);
    expect(history.edges).toEqual([]);
    expect(history.truncated).toBe(false);
    storedEdges(history);
  });

  it('counts a dangling target without returning a dangling edge', async () => {
    const entry = await kb.add(ggmlLayout);
    await link(entry.id, 'missing-target');
    const history = await kb.history(entry.id);
    expect(history).toMatchObject({ missing: 1, truncated: false, edges: [], counts: { examined: 2 } });
    expect(JSON.stringify(history)).not.toContain('missing-target');
    storedEdges(history);
  });

  it('reports directed cycles, including self loops, without revisiting nodes', async () => {
    const [a, b, c] = await chain();
    await link(a.id, c.id);
    await link(b.id, b.id);
    const history = await kb.history(c.id);
    expect(history.nodes).toHaveLength(3);
    expect(history.cycles).toHaveLength(2);
    expect(history.counts.expanded).toBe(3);
    expect(history.truncated).toBe(false);
    storedEdges(history);
  });

  it('reports a single directed cycle without truncating the lineage', async () => {
    const [a, b] = await chain(2);
    await link(a.id, b.id);
    const history = await kb.history(b.id);
    expect(history.cycles).toHaveLength(1);
    expect(history).toMatchObject({ truncated: false, hidden: 0, missing: 0, counts: { nodes: 2, edges: 2 } });
    storedEdges(history);
  });

  it('includes incoming and outgoing conflicts as links without expanding them', async () => {
    const [a, b, c] = await Promise.all([1, 2, 3].map((n) => kb.add({ ...ggmlLayout, title: `conflict ${n}` })));
    const beyond = await kb.add(ggmlLayout);
    await link(a.id, b.id, CONFLICTS_WITH_RELATION);
    await link(c.id, a.id, CONFLICTS_WITH_RELATION);
    await link(b.id, beyond.id);
    const history = await kb.history(a.id);
    expect(history.nodes.map((n) => n.id).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(history.edges).toHaveLength(2);
    expect(history.counts.expanded).toBe(1);
    expect(history.truncated).toBe(false);
    storedEdges(history);
  });

  it('stops at hidden project or task nodes without splicing the chain or leaking ids', async () => {
    for (const scope of ['project', 'task'] as const) {
      const a = await kb.add(ggmlLayout);
      const hidden = await kb.update(a.id, { scope, scopeId: 'other' }, 'private revision');
      const c = await kb.update(hidden.id, { scope: 'global' }, 'public revision');
      for (const start of [a.id, c.id]) {
        const history = await kb.history(start, { visibleTo: { projectId: 'mine', taskId: 'mine:task' } });
        expect(history).toMatchObject({ hidden: 1, truncated: true, edges: [] });
        expect(history.nodes.map((n) => n.id)).toEqual([start]);
        expect(JSON.stringify(history)).not.toContain(hidden.id);
        storedEdges(history);
      }
      await expect(kb.history(hidden.id)).rejects.toThrow('Knowledge entry is unavailable in this session scope.');
    }
    await expect(kb.history('unknown')).rejects.toThrow('Knowledge entry is unavailable in this session scope.');
  });

  it('honours the read cap and exact boundary, including invalid and excessive limits', async () => {
    const entries = await chain(130);
    for (const [asked, count] of [[2, 2], [0, 1], [-3, 1], [1.9, 1], [10000, 128], [NaN, 64], [Infinity, 64]] as const) {
      const before = store.calls.getObject ?? 0;
      const history = await kb.history(entries[0].id, { maxNodes: asked });
      expect(history.nodes).toHaveLength(count);
      expect(store.calls.getObject - before).toBe(count);
      expect(history.truncated).toBe(true);
      storedEdges(history);
    }
    expect((await kb.history(entries[0].id)).nodes).toHaveLength(64);
    const full = await kb.history(entries[0].id, { maxNodes: 128 });
    expect(full.maxNodes).toBe(128);
    const short = await chain(2);
    expect((await kb.history(short[0].id, { maxNodes: 2 })).truncated).toBe(false);
  });

  it('bounds hidden and missing probes and high fan-out relation reads', async () => {
    const root = await kb.add(ggmlLayout);
    for (let i = 0; i < 20; i++) {
      const hidden = await kb.add({ ...ggmlLayout, scope: 'project', scopeId: 'other' });
      await link(root.id, hidden.id);
    }
    const original = store.findRelations.bind(store);
    store.findRelations = async (query) => {
      expect(query.limit).toBe(4);
      return original(query);
    };
    const before = store.calls.getObject ?? 0;
    const history = await kb.history(root.id, { maxNodes: 3 });
    expect(history).toMatchObject({ hidden: 2, truncated: true, counts: { examined: 3, expanded: 1, relations: 3 } });
    expect(store.calls.getObject - before).toBe(3);
    storedEdges(history);
  });
});
