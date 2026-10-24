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
      const local = await run('kb_add', { ...input, scope: 'task' });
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
      'kb_query', 'kb_get', 'kb_topics', 'activity_query', 'activity_get', 'session_list', 'session_history', 'guideline_search',
    ]);
    expect(plugin.abilities[KNOWLEDGE_WRITE_ABILITY]).toEqual(['kb_add', 'kb_update', 'kb_retire', 'activity_log', 'guideline_add']);
    expect(plugin.abilities[KNOWLEDGE_CURATE_ABILITY]).toEqual([
      'kb_find_conflicts', 'kb_resolve', 'kb_merge', 'kb_flag_conflict', 'kb_pending_conflicts',
    ]);
    const declared = new Set(Object.values(plugin.abilities).flat());
    expect(plugin.tools.map((t) => t.name).every((n) => declared.has(n))).toBe(true);
  });

  it('files a claim and finds it again, as JSON the model can read', async () => {
    const added = await run('kb_add', {
      type: 'Library', subtype: 'web', topic: 'D3', title: 'd3 scales',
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
    const res = await run('kb_add', { type: 'library', subtype: 'web', topic: 'd3', title: 't', content: '' });
    expect(res).toEqual({ ok: false, error: '`content` is required.' });
    expect(await run('kb_get', { id: 'nope' })).toMatchObject({ ok: false });
    expect(await run('kb_get', {})).toEqual({ ok: false, error: '`id` or `ids` is required.' });
  });

  it('warns on an unresolved conflict when the model queries it', async () => {
    const a = await run('kb_add', { type: 'library', subtype: 'ml', topic: 'ggml', title: 'a', content: 'ne[0] innermost' });
    const b = await run('kb_add', { type: 'library', subtype: 'ml', topic: 'ggml', title: 'b', content: 'ne[0] outermost' });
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
    const added = await run('kb_add', { type: 't', subtype: 's', topic: 'x', title: 't', content: 'c' });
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
    await run('kb_add', { type: 'library', subtype: 'ml', topic: 'ggml', title: 't', content: 'c' });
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
    await runWithWorkspaceScope(project, () => run('kb_add', { type: 'library', subtype: 'ml', topic: 'ggml', title: 't', content: 'c' }));
    appendKnowledgeContext('BASE', where);
    await loadKnowledgeIndex();
    const fetches = store.calls.findObjects;

    const added = await runWithWorkspaceScope(project, () => run('kb_add', { type: 'tool', subtype: 'build', topic: 'cmake', title: 'c', content: 'Presets.' }));
    expect(appendKnowledgeContext('BASE', where).prompt)
      .toContain('library 1, tool 1; this project and task: library/ggml (1), tool/cmake (1)');
    await runWithWorkspaceScope(project, () => run('kb_retire', { id: added.id, reason: 'wrong' }));
    expect(appendKnowledgeContext('BASE', where).prompt).toMatch(/library 1; this project and task: library\/ggml \(1\)$/);
    // Another project's reader is rendered from the same rows, and sees none of these.
    expect(appendKnowledgeContext('BASE', { projectId: 'other', taskId: 'other:default' }).prompt)
      .toContain('Knowledge on file: (nothing on file yet)');
    expect(store.calls.findObjects).toBe(fetches);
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
