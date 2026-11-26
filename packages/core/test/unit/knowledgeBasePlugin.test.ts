import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  KNOWLEDGE_CURATE_ABILITY,
  KNOWLEDGE_READ_ABILITY,
  KNOWLEDGE_WRITE_ABILITY,
  appendKnowledgeContext,
  createKnowledgeBasePlugin,
  loadKnowledgeIndex,
  renderTopicIndex,
  resetKnowledgeIndexCache,
} from '../../src/plugins/builtin/knowledge-base/index.js';
import {
  closeKnowledgeBase,
  configureKnowledgeBase,
  openKnowledgeBase,
  resolveKnowledgeConfig,
  setKnowledgeStoreForTests,
} from '../../src/services/knowledge/index.js';
import { CONFLICTS_WITH_RELATION, SUPERSEDES_RELATION } from '../../src/services/knowledge/KnowledgeBase.js';
import { setWorkspaceRegistry, WorkspaceRegistry } from '../../src/services/workspace/index.js';
import { runWithWorkspaceScope } from '../../src/services/workspace/scope-context.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

let store: InMemoryKnowledgeStore;

function tools() {
  const plugin = createKnowledgeBasePlugin();
  return { plugin, byName: Object.fromEntries(plugin.tools.map((t) => [t.name, t])) };
}

async function run(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const result = await tools().byName[name].executor(args);
  return JSON.parse(typeof result === 'string' ? result : result.content);
}

beforeEach(() => {
  configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
  store = new InMemoryKnowledgeStore();
  setKnowledgeStoreForTests(store);
  resetKnowledgeIndexCache();
});

afterEach(async () => {
  await closeKnowledgeBase();
  setKnowledgeStoreForTests(null);
});

describe('knowledge-base plugin', () => {
  it('enforces scope for entry ids and curation, and hides links to another scope', async () => {
    const { kb } = await openKnowledgeBase();
    const input = { type: 'project', subtype: 'test', topic: 'rules', title: 'Private fact', content: 'Private content' };
    const other = await kb!.add({ ...input, scope: 'project', scopeId: 'other' });
    const global = await kb!.add(input);
    const scope = { projectId: 'mine', taskId: 'mine:default' };
    await runWithWorkspaceScope(scope, async () => {
      for (const [name, args] of [
        ['kb_get', { id: other.id }],
        ['kb_update', { id: other.id, content: 'overwrite', reason: 'test' }],
        ['kb_retire', { id: other.id, reason: 'test' }],
        ['kb_resolve', { winner_id: global.id, loser_ids: other.id, reason: 'test' }],
        ['kb_merge', { ids: `${global.id},${other.id}`, title: 'merged', content: 'test', reason: 'test' }],
        ['kb_flag_conflict', { ids: `${global.id},${other.id}`, title: 'conflict', content: 'test', conflict_note: 'test' }],
      ] as Array<[string, Record<string, unknown>]>) {
        expect(await run(name, args)).toMatchObject({ ok: false, error: expect.stringContaining('scope') });
      }
      expect((await kb!.get(other.id))?.status).toBe('active');
      const local = await run('kb_add', { ...input, title: 'Task fact', content: 'What only this task has established.', scope: 'task' });
      expect(local.scope).toBe('task:mine:default');
    });
    await kb!.update(global.id, { scope: 'project', scopeId: 'other' }, 'Private after review');
    const old = await runWithWorkspaceScope(scope, () => run('kb_get', { id: global.id }));
    expect(old.relations.supersededBy).toEqual([]);
    expect(old.entry.supersededBy).toBeUndefined();
  });

  it('splits its tools into read, write and curate abilities', () => {
    const { plugin } = tools();
    // Reading history, the activity log and guidelines ride with reading the base; logging activity
    // and adding guidelines with writing to it.
    expect(plugin.abilities[KNOWLEDGE_READ_ABILITY]).toEqual([
      'kb_query', 'kb_get', 'kb_topics', 'activity_query', 'activity_get', 'session_list', 'session_history', 'guideline_search', 'skill_list', 'skill_read', 'skill_use',
    ]);
    expect(plugin.abilities[KNOWLEDGE_WRITE_ABILITY]).toEqual(['kb_add', 'kb_update', 'kb_retire', 'activity_log', 'guideline_add', 'skill_add', 'skill_update']);
    expect(plugin.abilities[KNOWLEDGE_CURATE_ABILITY]).toEqual([
      'kb_find_conflicts', 'kb_resolve', 'kb_merge', 'kb_flag_conflict', 'kb_pending_conflicts',
    ]);
    const declared = new Set(Object.values(plugin.abilities).flat());
    expect(plugin.tools.map((t) => t.name).every((n) => declared.has(n))).toBe(true);
  });

  it('files a claim and finds it again, as JSON the model can read', async () => {
    const added = await run('kb_add', {
      type: 'Library', topic: 'D3', title: 'd3 scales',
      content: 'd3.scaleLinear maps a domain onto a range.', evidence: 'd3-scale README', confidence: 'verified', tags: 'scales, d3',
    });
    // The writer gets what was filed and where, never its entry back.
    expect(added).toEqual({ ok: true, id: expect.any(String), path: 'library/d3', scope: 'global' });

    const found = await run('kb_query', { type: 'library', topic: 'd3' });
    expect(found.ok).toBe(true);
    expect(found.count).toBe(1);
    // A hit is brief: no evidence, no tags, an excerpt rather than the claim.
    expect(found.entries[0]).toEqual({
      id: added.id, path: 'library/d3', title: 'd3 scales', scope: 'global', confidence: 'verified',
      excerpt: 'd3.scaleLinear maps a domain onto a range.',
    });

    const full = await run('kb_query', { type: 'library', topic: 'd3', full: true });
    expect(full.entries[0]).toMatchObject({ version: 1, evidence: 'd3-scale README', tags: ['scales', 'd3'] });

    const one = await run('kb_get', { id: added.id });
    expect(one.entry).toMatchObject({ content: 'd3.scaleLinear maps a domain onto a range.', evidence: 'd3-scale README', tags: ['scales', 'd3'] });
    expect(one.relations).toEqual({ supersededBy: [], supersedes: [], conflictsWith: [] });
  });

  it('reports a bad request as a result, never a throw', async () => {
    const res = await run('kb_add', { type: 'library', topic: 'd3', title: 't', content: '' });
    expect(res).toEqual({ ok: false, error: '`content` is required.' });
    expect(await run('kb_get', { id: 'nope' })).toMatchObject({ ok: false });
    expect(await run('kb_get', {})).toEqual({ ok: false, error: '`id` or `ids` is required.' });
  });

  it('warns on an unresolved conflict when the model queries it', async () => {
    const a = await run('kb_add', { type: 'library', topic: 'ggml', title: 'a', content: 'ne[0] innermost' });
    const b = await run('kb_add', { type: 'library', topic: 'ggml', title: 'b', content: 'ne[0] outermost' });
    const flagged = await run('kb_flag_conflict', {
      ids: `${a.id}, ${b.id}`, title: 'ne[] order', content: 'A says innermost, B says outermost.',
      conflict_note: 'Dump a tensor to settle it.',
    });
    expect(flagged).toEqual({ ok: true, id: expect.any(String), path: 'library/ggml', status: 'conflict', superseded: [a.id, b.id] });

    const found = await run('kb_query', { topic: 'ggml' });
    expect(found.count).toBe(1);
    expect(found.entries[0].warning).toBe('UNRESOLVED CONFLICT — Dump a tensor to settle it.');
    expect((await run('kb_pending_conflicts', {})).count).toBe(1);

    const survey = await run('kb_find_conflicts', {});
    expect(survey.ok).toBe(true);
    expect(survey.groups).toEqual([]); // one current entry per topic now
  });

  it('acknowledges every write with the id and path, never the entry', async () => {
    const a = await run('kb_add', { type: 'library', subtype: 'ml', topic: 'ggml', title: 'a', content: 'One claim.' });
    const b = await run('kb_add', { type: 'library', subtype: 'ml', topic: 'ggml', title: 'b', content: 'The same claim.' });
    const c = await run('kb_add', { type: 'library', subtype: 'ml', topic: 'ggml', title: 'c', content: 'A third.' });
    const updated = await run('kb_update', { id: a.id, content: 'One claim, corrected.', reason: 'was wrong' });
    expect(updated).toEqual({ ok: true, id: expect.any(String), path: 'library/ggml', scope: 'global', supersedes: a.id });
    const merged = await run('kb_merge', { ids: `${updated.id},${b.id}`, title: 'm', content: 'Merged.', reason: 'same' });
    expect(merged).toEqual({ ok: true, id: expect.any(String), path: 'library/ggml', superseded: [updated.id, b.id] });
    const resolved = await run('kb_resolve', { winner_id: merged.id, loser_ids: c.id, reason: 'evidence' });
    expect(resolved).toEqual({ ok: true, id: merged.id, path: 'library/ggml', superseded: [c.id] });
    expect(await run('kb_retire', { id: merged.id, reason: 'gone' })).toEqual({ ok: true, id: merged.id, path: 'library/ggml', status: 'superseded' });
  });

  it('reads several entries in one kb_get, leaving out what this session may not see', async () => {
    const { kb } = await openKnowledgeBase();
    const scope = { projectId: 'mine', taskId: 'mine:default' };
    const a = await kb!.add({ type: 'library', subtype: 'ml', topic: 'ggml', title: 'a', content: 'A.' });
    const b = await kb!.add({ type: 'library', subtype: 'ml', topic: 'ggml', title: 'b', content: 'B.', scope: 'project', scopeId: 'mine' });
    const hidden = await kb!.add({ type: 'library', subtype: 'ml', topic: 'ggml', title: 'h', content: 'H.', scope: 'project', scopeId: 'other' });
    const both = await runWithWorkspaceScope(scope, () => run('kb_get', { ids: `${a.id}, ${b.id}, ${hidden.id}, nope` }));
    expect(both).toMatchObject({ ok: true, count: 2, unavailable: [hidden.id, 'nope'] });
    expect(both.entries.map((r: { entry: { content: string } }) => r.entry.content)).toEqual(['A.', 'B.']);
    expect(both.entries[0].relations).toEqual({ supersededBy: [], supersedes: [], conflictsWith: [] });
    expect(await runWithWorkspaceScope(scope, () => run('kb_get', { ids: hidden.id }))).toMatchObject({ ok: false });
    const eleven = Array.from({ length: 11 }, (_, i) => `id-${i}`).join(',');
    expect(await run('kb_get', { ids: eleven })).toMatchObject({ ok: false, error: expect.stringContaining('At most 10') });
  });

  it('pages an area of kb_topics, and caps the list of this project\'s topics', async () => {
    const { kb } = await openKnowledgeBase();
    const scope = { projectId: 'mine', taskId: 'mine:default' };
    for (let i = 0; i < 130; i += 1) {
      const own = i < 45 ? { scope: 'project' as const, scopeId: 'mine' } : {};
      await kb!.add({ type: 'library', subtype: i % 2 ? 'ml' : 'gpu', topic: `t${String(i).padStart(3, '0')}`, title: 't', content: 'c', ...own });
    }
    // One topic filed under two subtypes is one topic to an agent.
    await kb!.add({ type: 'library', subtype: 'web', topic: 't000', title: 't', content: 'c' });
    const first = await runWithWorkspaceScope(scope, () => run('kb_topics', { type: 'library' }));
    expect(first).toMatchObject({ area: 'library', count: 130, page: 1, pages: 2, next: expect.stringContaining('page=2') });
    expect(first.topics).toHaveLength(100);
    expect(first.topics[0]).toEqual({ path: 'library/t000', entries: 2, own: 1 });
    const second = await runWithWorkspaceScope(scope, () => run('kb_topics', { type: 'library', page: 5 }));
    expect(second).toMatchObject({ page: 2, pages: 2 });
    expect(second.topics).toHaveLength(30);
    expect(second.next).toBeUndefined();

    const overview = await runWithWorkspaceScope(scope, () => run('kb_topics', {}));
    expect(overview.here).toHaveLength(40);
    expect(overview.hereMore).toBe(5);
    expect(overview.everywhere).toEqual([{ area: 'library', topics: 130, entries: 131 }]);
    expect(JSON.stringify(overview).length).toBeLessThan(4_000);
  });

  it('records who wrote an entry', async () => {
    const added = await run('kb_add', { type: 'tool', topic: 'x', title: 't', content: 'c' });
    const one = await run('kb_get', { id: added.id });
    expect(one.entry.origin).toBe('chat');
  });

  it('says so when the base is switched off, and when the engine cannot start', async () => {
    configureKnowledgeBase(resolveKnowledgeConfig({ enabled: false }, {}));
    expect(await run('kb_query', {})).toMatchObject({ ok: false, error: expect.stringContaining('disabled') });

    configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
    const broken = new InMemoryKnowledgeStore();
    broken.listObjectTypes = async () => { throw new Error('spawn grizabella-mcp ENOENT'); };
    setKnowledgeStoreForTests(broken);
    const first = await openKnowledgeBase();
    expect(first.error).toContain('Knowledge base unavailable: spawn grizabella-mcp ENOENT');
    expect(first.error).toContain('uv tool install');
    // The failure is remembered: no second spawn attempt right away.
    await openKnowledgeBase();
    expect(await run('kb_topics', {})).toMatchObject({ ok: false });
  });
});

describe('records on a question', () => {
  const here = { projectId: 'gpu-lab', taskId: 'gpu-lab:mmq' };
  const question = 'mmq prefetch tile loader inventory';
  const RECORDS_NOTE = 'A record is a dated measurement from one run, not a standing claim: read it before treating it as current.';

  async function fileRecords(n: number, scope: { scope: 'task'; scopeId: string } = { scope: 'task', scopeId: here.taskId }) {
    const { kb } = await openKnowledgeBase();
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) {
      ids.push((await kb!.add({ type: 'record', topic: 'mmq', title: question, content: `sweep ${'abcdefgh'[i]}x run`, ...scope })).id);
    }
    return ids;
  }

  it('come back apart from the entries, two at most, without taking any of their limit', async () => {
    const { kb } = await openKnowledgeBase();
    for (const word of ['alpha', 'bravo', 'charlie']) await kb!.add({ type: 'library', topic: 'mmq', title: question, content: `claim ${word}` });
    const ids = await fileRecords(3);
    // Another task's record is not this reader's to see.
    await fileRecords(1, { scope: 'task', scopeId: 'gpu-lab:other' });

    const found = await runWithWorkspaceScope(here, () => run('kb_query', { question, limit: 2 }));
    expect(Object.keys(found)).toEqual(['ok', 'count', 'entries', 'note', 'records']);
    expect(found.count).toBe(2);
    expect(found.entries.map((e: { path: string }) => e.path)).toEqual(['library/mmq', 'library/mmq']);
    expect(found.records).toHaveLength(2);
    // The brief shape of an entry, plus the day the record was filed.
    expect(found.records[0]).toEqual({
      id: expect.any(String), path: 'record/mmq', title: question, scope: 'task:gpu-lab:mmq', confidence: 'unverified',
      relevance: expect.any(Number), strong: true, excerpt: expect.stringMatching(/^sweep .x run$/),
      updated: new Date().toISOString().slice(0, 10),
    });
    for (const r of found.records) expect(ids).toContain(r.id);
    expect(found.note).toBe(RECORDS_NOTE);
  });

  it('leave the answer as it was when none is relevant', async () => {
    const { kb } = await openKnowledgeBase();
    await kb!.add({ type: 'library', topic: 'mmq', title: question, content: 'claim alpha' });
    await kb!.add({ type: 'record', topic: 'cooking', title: 'sourdough bake 2026-10-30', content: 'oven at 250', scope: 'task', scopeId: here.taskId });
    const found = await runWithWorkspaceScope(here, () => run('kb_query', { question }));
    expect(Object.keys(found)).toEqual(['ok', 'count', 'entries']);
    expect(found.count).toBe(1);
  });

  it('are the whole answer when only records are relevant, and the note says so', async () => {
    await fileRecords(1);
    const found = await runWithWorkspaceScope(here, () => run('kb_query', { question }));
    expect(found).toMatchObject({ count: 0, entries: [] });
    expect(found.records).toHaveLength(1);
    expect(found.note).toBe(`No standing claim on file is relevant to that question; records from earlier runs are (under \`records\`). ${RECORDS_NOTE}`);
  });

  it('asked for by type are the entries, found in one search', async () => {
    await fileRecords(2);
    const searches = () => store.calls.findSimilar ?? 0;
    const before = searches();
    const asked = await runWithWorkspaceScope(here, () => run('kb_query', { type: 'record', question }));
    expect(searches() - before).toBe(1);
    expect(asked).not.toHaveProperty('records');
    expect(asked.entries.map((e: { path: string }) => e.path)).toEqual(['record/mmq', 'record/mmq']);
    // Untyped, the records are a search of their own.
    const untyped = searches();
    await runWithWorkspaceScope(here, () => run('kb_query', { question }));
    expect(searches() - untyped).toBe(2);
  });

  it('are not offered when the store cannot search by meaning', async () => {
    await fileRecords(2);
    store.similarityBroken = true;
    const found = await runWithWorkspaceScope(here, () => run('kb_query', { question }));
    expect(found).not.toHaveProperty('records');
  });

  it('are described to the model in kb_query\'s own description', () => {
    const query = tools().byName.kb_query;
    expect(query.description).toContain('under `records`');
    expect(query.parameters.find((p) => p.name === 'type')!.description).toContain('`records`');
  });
});

describe('a question whose filter finds nothing', () => {
  const here = { projectId: 'gpu-lab', taskId: 'gpu-lab:mmq' };
  const question = 'graph allocator buffer reuse';
  const inHere = <T>(fn: () => Promise<T>) => runWithWorkspaceScope(here, fn);

  beforeEach(async () => {
    const { kb } = await openKnowledgeBase();
    await kb!.add({ type: 'library', topic: 'ggml', title: question, content: 'ggml_gallocr reuses buffers.' });
    await kb!.add({ type: 'tool', topic: 'cmake', title: 'cmake presets', content: 'Presets pin the generator.' });
  });

  it('is asked once more without it, and the note says which filter was dropped', async () => {
    const searches = () => store.calls.findSimilar ?? 0;
    const before = searches();
    const byType = await inHere(() => run('kb_query', { type: 'api', question }));
    // One extra search, on this path only; a named type asks for no records.
    expect(searches() - before).toBe(2);
    expect(byType).toMatchObject({ count: 1, entries: [{ path: 'library/ggml', title: question }] });
    expect(byType.note).toBe("Nothing of type 'api' matched; these are the closest outside that filter.");

    const byTopic = await inHere(() => run('kb_query', { topic: 'cuda', question }));
    expect(byTopic.entries.map((e: { path: string }) => e.path)).toEqual(['library/ggml']);
    expect(byTopic.note).toBe("Nothing under topic 'cuda' matched; these are the closest outside that filter.");

    const both = await inHere(() => run('kb_query', { type: 'api', topic: 'cuda', question }));
    expect(both.note).toBe("Nothing of type 'api' under topic 'cuda' matched; these are the closest outside those filters.");

    const records = await inHere(() => run('kb_query', { type: 'record', question }));
    expect(records.note).toBe("Nothing of type 'record' matched; these are the closest outside that filter.");
  });

  it('is answered as before when the filter finds something', async () => {
    const searches = () => store.calls.findSimilar ?? 0;
    const before = searches();
    const found = await inHere(() => run('kb_query', { type: 'library', question }));
    expect(searches() - before).toBe(1);
    expect(JSON.stringify(found)).toBe(JSON.stringify({
      ok: true,
      count: 1,
      entries: [{ id: found.entries[0].id, path: 'library/ggml', title: question, scope: 'global', confidence: 'unverified', relevance: 0.76, excerpt: 'ggml_gallocr reuses buffers.' }],
    }));
    const byTopic = await inHere(() => run('kb_query', { topic: 'ggml', question }));
    expect(Object.keys(byTopic)).toEqual(['ok', 'count', 'entries']);
  });

  it('keeps the "nothing on file" note when nothing outside the filter answers either', async () => {
    const asked = 'cmake sourdough bread recipe flour';
    const found = await inHere(() => run('kb_query', { type: 'tool', question: asked }));
    expect(JSON.stringify(found)).toBe(JSON.stringify({
      ok: true,
      count: 0,
      entries: [],
      note: 'Nothing on file is relevant to that question (the closest, "cmake presets", has relevance 0.16). Carry on without it, and record what you establish.',
    }));
  });

  it('is not widened when the store cannot search by meaning', async () => {
    store.similarityBroken = true;
    const found = await inHere(() => run('kb_query', { type: 'api', question }));
    expect(found).toMatchObject({ count: 0, entries: [], searchMode: 'keyword' });
    expect(found.note).toMatch(/^Semantic search is unavailable/);
  });
});

describe('the system-prompt section', () => {
  it('renders the topic index compactly', () => {
    expect(renderTopicIndex([])).toBe('(nothing on file yet)');
    // Everything as areas (types) by size; then the reader's own topics by name, largest first.
    expect(renderTopicIndex([
      { type: 'library', subtype: 'ml', topic: 'ggml', count: 4, own: 2, conflicts: 1, updatedAt: '' },
      { type: 'library', subtype: 'gpu', topic: 'ggml', count: 1, own: 1, conflicts: 0, updatedAt: '' },
      { type: 'library', subtype: 'ml', topic: 'llama.cpp', count: 7, own: 0, conflicts: 0, updatedAt: '' },
      { type: 'tool', subtype: 'build', topic: 'cmake', count: 2, own: 1, conflicts: 0, updatedAt: '' },
    ])).toBe('Everywhere, by type (ask kb_query a question, or kb_topics with a type): library 12, tool 2; this project and task: library/ggml (3, 1 in conflict), tool/cmake (1)');
    expect(renderTopicIndex([{ type: 'library', subtype: 'web', topic: 'd3', count: 2, conflicts: 0, updatedAt: '' }]))
      .toBe('Everywhere, by type (ask kb_query a question, or kb_topics with a type): library 2');
    expect(renderTopicIndex([{ type: 'a', subtype: 'b', topic: 'x'.repeat(50), count: 1, own: 1, conflicts: 0, updatedAt: '' }], 20)).toHaveLength(20);
  });

  it('appends the protocol and, once read, what is on file', async () => {
    await run('kb_add', { type: 'library', topic: 'ggml', title: 't', content: 'c' });
    const before = appendKnowledgeContext('BASE');
    expect(before.hasKnowledge).toBe(true);
    expect(before.prompt).toContain('BASE\n\n## Knowledge base');
    expect(before.prompt).toContain('kb_query');

    await loadKnowledgeIndex();
    const after = appendKnowledgeContext('BASE');
    expect(after.prompt).toContain('Knowledge on file: Everywhere, by type (ask kb_query a question, or kb_topics with a type): library 1');
  });

  it('is read once and kept current by writes, never fetched again', async () => {
    const project = { projectId: 'rpg', taskId: 'rpg:default' };
    const where = { projectId: 'rpg', projectName: 'RPG', taskId: 'rpg:default', taskName: 'Default' };
    await runWithWorkspaceScope(project, () => run('kb_add', { type: 'library', topic: 'ggml', title: 't', content: 'c' }));
    appendKnowledgeContext('BASE', where);
    await loadKnowledgeIndex();
    const fetches = store.calls.findObjects;

    const added = await runWithWorkspaceScope(project, () => run('kb_add', { type: 'tool', topic: 'cmake', title: 'c', content: 'Presets.' }));
    expect(appendKnowledgeContext('BASE', where).prompt)
      .toContain('library 1, tool 1; this project and task: library/ggml (1), tool/cmake (1)');
    await runWithWorkspaceScope(project, () => run('kb_retire', { id: added.id, reason: 'wrong' }));
    expect(appendKnowledgeContext('BASE', where).prompt).toMatch(/library 1; this project and task: library\/ggml \(1\)$/);
    // Another project's reader is rendered from the same rows, and sees none of these.
    expect(appendKnowledgeContext('BASE', { projectId: 'other', taskId: 'other:default' }).prompt)
      .toContain('Knowledge on file: (nothing on file yet)');
    expect(store.calls.findObjects).toBe(fetches);
  });

  it('gives an agent that cannot write only the reading half of the protocol', () => {
    const full = appendKnowledgeContext('BASE').prompt;
    const reading = appendKnowledgeContext('BASE', undefined, { readOnly: true }).prompt;
    expect(full).toContain('**Writing**');
    expect(reading).toContain('BASE\n\n## Knowledge base');
    expect(reading).toContain('`kb_query`');
    expect(reading).toContain('`kb_get`');
    expect(reading).not.toContain('**Writing**');
    expect(reading).not.toMatch(/kb_add|kb_update|activity_log|guideline_add/);
    expect(reading.length).toBeLessThan(full.length / 2);
  });

  it('leaves the prompt alone when the base is off or unavailable', async () => {
    configureKnowledgeBase(resolveKnowledgeConfig({}, { SYNDATIS_KB_DISABLED: '1' }));
    expect(appendKnowledgeContext('BASE')).toEqual({ prompt: 'BASE', hasKnowledge: false });

    configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
    const broken = new InMemoryKnowledgeStore();
    broken.listObjectTypes = async () => { throw new Error('no engine'); };
    setKnowledgeStoreForTests(broken);
    expect(await loadKnowledgeIndex()).toBe(false);
    expect(appendKnowledgeContext('BASE')).toEqual({ prompt: 'BASE', hasKnowledge: false });
  });
});

describe('configuration', () => {
  it('reads the plugin config with environment overrides', () => {
    const cfg = resolveKnowledgeConfig(
      { command: '/opt/gz/bin/grizabella-mcp', dbPath: '/data/kb', useGpu: true, embeddingModel: 'm', args: ['--x'] },
      {},
    );
    expect(cfg).toMatchObject({ enabled: true, command: '/opt/gz/bin/grizabella-mcp', dbPath: '/data/kb', useGpu: true, embeddingModel: 'm', args: ['--x'] });

    const env = resolveKnowledgeConfig({ command: 'a' }, { SYNDATIS_KB_COMMAND: 'b', SYNDATIS_KB_DB_PATH: '/env/kb', SYNDATIS_KB_DISABLED: '1' });
    expect(env).toMatchObject({ enabled: false, command: 'b', dbPath: '/env/kb' });

    const defaults = resolveKnowledgeConfig({}, {});
    expect(defaults.command).toBe('grizabella-mcp');
    expect(defaults.dbPath).toMatch(/knowledge[\\/]db$/);
    expect(defaults.embeddingModel).toBe('huggingface/mixedbread-ai/mxbai-embed-large-v1');
  });
});


describe('kb_get provenance option', () => {
  const input = { type: 'library', topic: 'lineage', title: 'Entry', content: 'The claim.' };

  it('leaves the existing answer byte-for-byte unchanged when history is absent or false', async () => {
    const { kb } = await openKnowledgeBase();
    const entry = await kb!.add(input);
    const tool = tools().byName.kb_get;
    const ordinary = await tool.executor({ id: entry.id });
    expect(await tool.executor({ id: entry.id, history: false })).toBe(ordinary);
    expect(Object.keys(JSON.parse(String(ordinary))).sort()).toEqual(['entry', 'ok', 'relations']);
    const withHistory = await run('kb_get', { id: entry.id, history: true });
    expect(withHistory.entry).toEqual(JSON.parse(String(ordinary)).entry);
    expect(withHistory.history).toMatchObject({ note: 'provenance, not valid-time history', truncated: false, shown: { nodes: 1, edges: 0 } });
    expect(tools().byName.kb_get.parameters).toContainEqual(expect.objectContaining({ name: 'history', type: 'boolean', required: false }));
  });

  it('shortens displayed titles without truncating a complete two-node chain', async () => {
    const { kb } = await openKnowledgeBase();
    const a = await kb!.add({ ...input, title: 'original title '.repeat(30) });
    const b = await kb!.update(a.id, { title: 'corrected title '.repeat(30) }, 'correction');
    const answer = await run('kb_get', { id: b.id, history: true });
    expect(answer.history).toMatchObject({
      truncated: false, displayShortened: true, hidden: 0, missing: 0, cycles: [],
      shown: { nodes: 2, edges: 1 }, counts: { nodes: 2, edges: 1 },
      note: 'provenance, not valid-time history',
    });
    expect(answer.history.nodes.every((row: string) => row.endsWith('…'))).toBe(true);
    expect(answer.history.hint).toBe('The displayed titles were shortened. Ask kb_get for one node id without history for its full entry and direct links.');
    expect(answer.history.edges[0]).toContain(`${b.id} --${SUPERSEDES_RELATION}--> ${a.id}`);
    expect(answer.truncated).toBeUndefined();
  });

  it('names the node cap when the walk stops early', async () => {
    const { kb } = await openKnowledgeBase();
    let entry = await kb!.add(input);
    for (let i = 1; i < 65; i++) entry = await kb!.update(entry.id, {}, `correction ${i}`);
    const answer = await run('kb_get', { id: entry.id, history: true });
    expect(answer.history).toMatchObject({ truncated: true, hidden: 0, missing: 0, shown: { nodes: 64, edges: 63 } });
    expect(answer.history.hint).toContain('The walk stopped at 64 nodes.');
    expect(answer.history.displayShortened).toBeUndefined();
  });

  it('keeps dangling targets and cycles separate from truncation in the tool payload', async () => {
    const { kb } = await openKnowledgeBase();
    const a = await kb!.add(input);
    await store.addRelation({ id: 'dangling-edge', relation_type_name: SUPERSEDES_RELATION,
      source_object_instance_id: a.id, target_object_instance_id: 'missing-target', properties: {} });
    const dangling = await run('kb_get', { id: a.id, history: true });
    expect(dangling.history).toMatchObject({ missing: 1, hidden: 0, cycles: [], truncated: false, shown: { nodes: 1, edges: 0 } });
    expect(dangling.history.hint).toBeUndefined();
    const b = await kb!.add(input);
    const c = await kb!.update(b.id, {}, 'correction');
    await store.addRelation({ id: 'cycle-edge', relation_type_name: SUPERSEDES_RELATION,
      source_object_instance_id: b.id, target_object_instance_id: c.id, properties: {} });
    const cyclic = await run('kb_get', { id: c.id, history: true });
    expect(cyclic.history).toMatchObject({ missing: 0, hidden: 0, truncated: false, shown: { nodes: 2, edges: 2 } });
    expect(cyclic.history.cycles).toHaveLength(1);
    expect(cyclic.history.hint).toBeUndefined();
  });

  it('hides cross-project chain links and refuses an invisible start exactly as ordinary kb_get', async () => {
    const { kb } = await openKnowledgeBase();
    const a = await kb!.add(input);
    const hidden = await kb!.update(a.id, { scope: 'project', scopeId: 'other' }, 'private revision');
    const c = await kb!.update(hidden.id, { scope: 'global' }, 'public revision');
    await runWithWorkspaceScope({ projectId: 'mine', taskId: 'mine:task' }, async () => {
      const ordinary = await run('kb_get', { id: hidden.id });
      expect(await run('kb_get', { id: hidden.id, history: true })).toEqual(ordinary);
      expect(await run('kb_get', { id: 'nonexistent', history: true })).toEqual(ordinary);
      for (const id of [a.id, c.id]) {
        const answer = await run('kb_get', { id, history: true });
        expect(answer.history).toMatchObject({ hidden: 1, truncated: true, shown: { nodes: 1, edges: 0 } });
        expect(answer.history.hint).toContain('1 node is not visible to you.');
        expect(JSON.stringify(answer)).not.toContain(hidden.id);
      }
    });
  });

  it('renders labelled stored edges and does not walk through a conflict', async () => {
    const { kb } = await openKnowledgeBase();
    const a = await kb!.add(input);
    const b = await kb!.update(a.id, { title: 'corrected' }, 'corrected reason');
    const conflict = await kb!.add({ ...input, title: 'conflicting position' });
    const beyond = await kb!.update(conflict.id, { title: 'beyond conflict' }, 'later');
    await store.addRelation({ id: 'conflict-edge', relation_type_name: CONFLICTS_WITH_RELATION,
      source_object_instance_id: conflict.id, target_object_instance_id: b.id, properties: { reason: 'disagreement' } });
    const answer = await run('kb_get', { id: b.id, history: true });
    expect(answer.history.edges.some((e: string) => e.includes(SUPERSEDES_RELATION) && e.includes('corrected reason'))).toBe(true);
    expect(answer.history.edges.some((e: string) => e.includes(CONFLICTS_WITH_RELATION) && e.includes('disagreement'))).toBe(true);
    expect(JSON.stringify(answer.history)).not.toContain(beyond.id);
    expect(answer.history.nodes.every((row: string) => !row.includes('\n'))).toBe(true);
  });

  it('fits the measured 42-node depth below the bridge budget, even with escaped oversized metadata', async () => {
    const { kb } = await openKnowledgeBase();
    for (const oversized of [false, true]) {
      const special = '\"\\'.repeat(1000);
      let entry = await kb!.add({ ...input,
        title: oversized ? special : 'Measured depth fixture',
        content: oversized ? special : 'c'.repeat(4000),
        topic: oversized ? 't'.repeat(1000) : input.topic,
      });
      for (let i = 1; i < 42; i++) entry = await kb!.update(entry.id, {}, oversized ? special : `correction ${i}`);
      const before = store.calls.upsertObject;
      const raw = String(await tools().byName.kb_get.executor({ id: entry.id, history: true }));
      const answer = JSON.parse(raw);
      expect(raw.length).toBeLessThan(40_000);
      expect(raw.length).toBeLessThanOrEqual(39_000);
      expect(JSON.stringify(answer).length).toBe(raw.length);
      expect(store.calls.upsertObject).toBe(before);
      expect(answer.history.note).toBe('provenance, not valid-time history');
      expect(answer.history.counts.nodes).toBe(42);
      if (oversized) {
        expect(answer.truncated).toBe(true);
        expect(answer.hint).toContain('one node');
        expect(answer.history.truncated).toBe(true);
        expect(answer.history.displayShortened).toBe(true);
        expect(answer.history.hint).toContain(`The walk stopped at ${answer.history.shown.nodes} nodes.`);
      } else {
        expect(answer.history.shown).toEqual({ nodes: 42, edges: 41 });
        expect(answer.history.truncated).toBe(false);
      }
      process.stdout.write(`42-node history serialized characters (oversized=${oversized}): ${raw.length}; shown=${JSON.stringify(answer.history.shown)}\n`);
    }
  });

  it('bounds multi-entry and oversized owner-entry answers with an explicit narrowing hint', async () => {
    const { kb } = await openKnowledgeBase();
    const entries = await Promise.all(Array.from({ length: 10 }, () => kb!.add({ ...input, content: 'c'.repeat(4000) })));
    const multiple = await run('kb_get', { ids: entries.map((e) => e.id).join(','), history: true });
    expect(JSON.stringify(multiple).length).toBeLessThan(40_000);
    expect(multiple).toMatchObject({ truncated: true, hint: expect.stringContaining('one node') });
    expect(multiple.count).toBeLessThan(10);
    const huge = await kb!.add({ ...input, content: 'c'.repeat(50_000) });
    const answer = await run('kb_get', { id: huge.id, history: true });
    expect(answer).toMatchObject({ truncated: true, note: 'provenance, not valid-time history', hint: expect.stringContaining('one node') });
    expect(JSON.stringify(answer).length).toBeLessThan(40_000);
  });
});

/**
 * Re-filing is a curation act: it moves an entry this session can already read
 * into the project it belongs to. `scope` alone always means the session's own
 * project, so the project has to be named.
 */
describe('re-filing a claim into another project', () => {
  let dir: string;
  const session = { projectId: 'syndatis-agent', taskId: 'syndatis-agent:default' };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kb-projects-'));
    const registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
    registry.ensureDefaults();
    registry.createProject({ name: 'Anthology' });
    registry.createProject({ name: 'Syndatis Agent' });
    setWorkspaceRegistry(registry);
  });
  afterEach(() => {
    setWorkspaceRegistry(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it('takes the project a project scope means, by id or by name', async () => {
    const { kb } = await openKnowledgeBase();
    const input = { type: 'convention', subtype: 'review', topic: 'anthology', title: 'A rule', content: 'Check the verifier first.' };
    const byId = await kb!.add(input);
    const byName = await kb!.add({ ...input, title: 'Another rule' });

    const moved = await runWithWorkspaceScope(session, () => run('kb_update', {
      id: byId.id, scope: 'project', project: 'anthology', reason: 'holds only in Anthology',
    }));
    expect(moved).toMatchObject({ ok: true, scope: 'project:anthology', supersedes: byId.id });

    // Without `scope` it means the same thing, and the name is accepted for the id.
    const movedByName = await runWithWorkspaceScope(session, () => run('kb_update', {
      id: byName.id, project: 'Anthology', reason: 'holds only in Anthology',
    }));
    expect(movedByName).toMatchObject({ ok: true, scope: 'project:anthology' });
    // The new version is now another project's, so this session can no longer read it.
    expect(await runWithWorkspaceScope(session, () => run('kb_get', { id: moved.id }))).toMatchObject({ ok: false });
  });

  it('refuses an unknown project, a task scope beside it, and leaves the entry alone', async () => {
    const { kb } = await openKnowledgeBase();
    const entry = await kb!.add({ type: 'convention', subtype: 'review', topic: 'anthology', title: 'A rule', content: 'Check the verifier first.' });

    const unknown = await runWithWorkspaceScope(session, () => run('kb_update', { id: entry.id, project: 'nope', reason: 'x' }));
    expect(unknown).toMatchObject({ ok: false, error: expect.stringContaining("No project 'nope'") });
    expect(unknown.error).toContain('anthology (Anthology)');

    const clash = await runWithWorkspaceScope(session, () => run('kb_update', { id: entry.id, scope: 'task', project: 'anthology', reason: 'x' }));
    expect(clash).toMatchObject({ ok: false, error: expect.stringContaining("scope 'project'") });

    const after = await kb!.get(entry.id);
    expect([after!.scope, after!.version]).toEqual(['global', 1]);
    // kb_add still files where the session is, not where it names.
    const added = await runWithWorkspaceScope(session, () => run('kb_add', {
      type: 'convention', subtype: 'review', topic: 'anthology', title: 'New rule', content: 'Filed here.', scope: 'project',
    }));
    expect(added.scope).toBe('project:syndatis-agent');
  });
});
