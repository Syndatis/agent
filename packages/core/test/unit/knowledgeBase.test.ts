import { beforeEach, describe, expect, it } from 'vitest';

import {
  CONFLICTS_WITH_RELATION,
  KNOWLEDGE_EMBEDDING,
  KNOWLEDGE_OBJECT_TYPE,
  KnowledgeBase,
  SUPERSEDES_RELATION,
  filterCondition,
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
});

describe('store predicate', () => {
  it('quotes values for the vector store and escapes embedded quotes', () => {
    expect(filterCondition({ type: 'library', status: ['active', 'conflict'] })).toBe(
      "type = 'library' AND status IN ('active','conflict')",
    );
    expect(filterCondition({ topic: "o'reilly" })).toBe("topic = 'o''reilly'");
  });
});
