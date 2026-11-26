/**
 * As the base grows, an agent gets what is relevant to it and no more: a
 * question returns only entries above a relevance floor (and says so when
 * none are), a project's own knowledge is not crowded out by another
 * project's, unfiltered reads return the reader's own knowledge plus a map of
 * the rest, and new knowledge is filed under the project unless it is said to
 * be global — which it may not be when it names this machine or session.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createKnowledgeBasePlugin, localDetail, resetKnowledgeIndexCache } from '../../src/plugins/builtin/knowledge-base/index.js';
import {
  closeKnowledgeBase,
  configureKnowledgeBase,
  getKnowledgeBase,
  resolveKnowledgeConfig,
  setKnowledgeStoreForTests,
} from '../../src/services/knowledge/index.js';
import { runWithWorkspaceScope } from '../../src/services/workspace/scope-context.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

async function run(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const tool = createKnowledgeBasePlugin().tools.find((t) => t.name === name)!;
  const result = await tool.executor(args);
  return JSON.parse(typeof result === 'string' ? result : result.content);
}

const voter = { projectId: 'earlyvote', taskId: 'earlyvote:default' };
const llama = { projectId: 'llama-cpp', taskId: 'llama-cpp:default' };
const general = { projectId: 'general', taskId: 'general:default' };
const inVoter = <T>(fn: () => Promise<T>) => runWithWorkspaceScope(voter, fn);
const inLlama = <T>(fn: () => Promise<T>) => runWithWorkspaceScope(llama, fn);

beforeEach(() => {
  configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
  setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
  resetKnowledgeIndexCache();
});

afterEach(async () => {
  await closeKnowledgeBase();
  setKnowledgeStoreForTests(null);
});

const claim = (topic: string, title: string, content: string, scope: 'global' | 'project' | 'task' = 'global') =>
  ({ type: 'library', topic, title, content, scope });

describe('a question', () => {
  it('distinguishes an empty keyword fallback from evidence that nothing relevant is on file', async () => {
    const store = new InMemoryKnowledgeStore();
    store.similarityBroken = true;
    setKnowledgeStoreForTests(store);
    const answer = await inLlama(() => run('kb_query', { question: 'missing subject' }));
    expect(answer).toMatchObject({ ok: true, count: 0, searchMode: 'keyword' });
    expect(answer.note).toContain('Semantic search is unavailable');
    expect(answer.note).not.toContain('Nothing on file matches');
  });
  it('gets only entries relevant to it, each with its relevance', async () => {
    await inLlama(() => run('kb_add', claim('ggml', 'ggml allocator reshape views', 'The ggml graph allocator reuses reshape views.')));
    await inLlama(() => run('kb_add', claim('ggml', 'Winter soup', 'A winter soup recipe, written while ggml compiled.')));
    const found = await inLlama(() => run('kb_query', { question: 'ggml graph allocator reshape views' }));
    expect(found.entries.map((e: { title: string }) => e.title)).toEqual(['ggml allocator reshape views']);
    expect(found.entries[0].relevance).toBeGreaterThanOrEqual(0.74);
  });

  it('that nothing on file answers gets nothing, and is told the closest', async () => {
    await inLlama(() => run('kb_add', claim('meshgen', 'meshgen image to 3D', 'meshgen turns an image into a GLB mesh with counties of triangles.')));
    const none = await inVoter(() => run('kb_query', { question: 'US counties early vote statistics by state' }));
    expect(none.count).toBe(0);
    expect(none.note).toMatch(/^Nothing on file is relevant to that question \(the closest, "meshgen image to 3D", has relevance 0\.\d+\)/);
    const nothing = await inVoter(() => run('kb_query', { question: 'sourdough bread' }));
    expect(nothing.note).toMatch(/^Nothing on file matches that question/);
  });

  it("finds the reader's entry when other projects' entries crowd the nearest ones", async () => {
    // Filed directly: through kb_add, the second of these near-identical notes is refused as a duplicate.
    for (let i = 0; i < 60; i += 1) {
      await getKnowledgeBase()!.add({ ...claim('mmq', `MMQ q8_0 kernel tuning note ${i}`, 'MMQ q8_0 kernel tuning on gfx1151'), scope: 'project', scopeId: llama.projectId });
    }
    await inVoter(() => run('kb_add', claim('mmq', 'MMQ q8_0 kernel tuning', 'MMQ q8_0 kernel tuning on gfx1151 for this project', 'project')));
    const found = await inVoter(() => run('kb_query', { question: 'MMQ q8_0 kernel tuning on gfx1151' }));
    expect(found.entries.map((e: { title: string }) => e.title)).toEqual(['MMQ q8_0 kernel tuning']);
  });

  it('naming a topic is ranking, not filtering', async () => {
    await inLlama(() => run('kb_add', claim('ggml', 'Winter soup', 'A winter soup recipe.')));
    const ranked = await inLlama(() => run('kb_query', { topic: 'ggml', question: 'graph allocator' }));
    expect(ranked.count).toBe(0);
    await inLlama(() => run('kb_add', claim('ggml', 'Allocator', 'The graph allocator, briefly.')));
    expect((await inLlama(() => run('kb_query', { topic: 'ggml', question: 'graph allocator soup' }))).count).toBe(2);
  });

  it('without a floor (guidelines, the owner) still returns the nearest', async () => {
    await inLlama(() => run('kb_add', claim('meshgen', 'meshgen image to 3D', 'meshgen turns an image into a mesh of counties and triangles.')));
    const kb = getKnowledgeBase()!;
    const nearest = await kb.query({ text: 'US counties early vote', visibleTo: voter });
    expect(nearest.map((e) => e.title)).toEqual(['meshgen image to 3D']);
    expect(nearest[0].relevance).toBeLessThan(0.74);
  });
});

describe('an answer', () => {
  // The fake embeds a bag of words: relevance is the cosine of the question's words and the entry's.
  const question = 'alpha bravo charlie delta';

  it('is brief hits close to the best one, the close matches marked strong', async () => {
    // Written past the duplicate check: three titles alike are what this test needs.
    const kb = getKnowledgeBase()!;
    const best = await kb.add(claim('nato', 'alpha bravo charlie delta', 'echo'));
    const near = await kb.add(claim('nato', 'alpha bravo charlie delta', 'alpha echo'));
    await kb.add(claim('nato', 'alpha bravo charlie delta', 'echo foxtrot'));
    // All three clear the floor; the third is 0.07 below the best, so it answers something else.
    const floored = await getKnowledgeBase()!.query({ text: question, minRelevance: 0.74, visibleTo: llama });
    expect(floored.map((e) => e.relevance)).toEqual([0.89, 0.88, 0.82]);

    const found = await inLlama(() => run('kb_query', { question }));
    expect(found.entries).toEqual([
      { id: best.id, path: 'library/nato', title: question, scope: 'global', confidence: 'unverified', relevance: 0.89, strong: true, excerpt: 'echo' },
      { id: near.id, path: 'library/nato', title: question, scope: 'global', confidence: 'unverified', relevance: 0.88, strong: true, excerpt: 'alpha echo' },
    ]);
  });

  it('marks only close matches strong', async () => {
    await inLlama(() => run('kb_add', claim('nato', 'alpha bravo charlie delta', 'echo foxtrot golf')));
    const found = await inLlama(() => run('kb_query', { question }));
    expect(found.entries).toHaveLength(1);
    expect(found.entries[0]).toMatchObject({ relevance: 0.76 });
    expect(found.entries[0].strong).toBeUndefined();
  });

  it('has a one-line excerpt of about 160 characters', async () => {
    const long = `${'First line of a long claim.\n'.repeat(40)}`;
    await inLlama(() => run('kb_add', claim('ggml', 'Long', long)));
    const [hit] = (await inLlama(() => run('kb_query', { topic: 'ggml' }))).entries;
    expect(hit.excerpt.length).toBeLessThanOrEqual(160);
    expect(hit.excerpt).not.toContain('\n');
    expect(hit.excerpt).toMatch(/^First line of a long claim\. First line/);
    expect(hit.evidence).toBeUndefined();
  });

  it('holds 6 hits by default and 12 at most', async () => {
    for (let i = 0; i < 20; i += 1) await getKnowledgeBase()!.add(claim('ggml', `Fact ${i}`, `ggml fact ${i}.`));
    expect((await inLlama(() => run('kb_query', { topic: 'ggml' }))).count).toBe(6);
    expect((await inLlama(() => run('kb_query', { topic: 'ggml', limit: 50 }))).count).toBe(12);
    expect((await inLlama(() => run('kb_query', { topic: 'ggml', limit: 3 }))).count).toBe(3);
  });
});

describe('unfiltered reads', () => {
  beforeEach(async () => {
    await inLlama(() => run('kb_add', claim('ggml', 'Global ggml fact', 'ggml fact.')));
    await inLlama(() => run('kb_add', claim('d3', 'Global d3 fact', 'd3 fact.')));
    await inVoter(() => run('kb_add', claim('pandas', 'Our pandas convention', 'Use pyarrow dtypes.', 'project')));
  });

  it("kb_query returns the project's own knowledge, not a slice of the global pool", async () => {
    const own = await inVoter(() => run('kb_query', {}));
    expect(own.entries.map((e: { title: string }) => e.title)).toEqual(['Our pandas convention']);
    expect(own.note).toMatch(/^This project's and task's own knowledge\. Global knowledge comes back for a question/);
    const asked = await inVoter(() => run('kb_query', { scope: 'global' }));
    expect(asked.entries.map((e: { title: string }) => e.title).sort()).toEqual(['Global d3 fact', 'Global ggml fact']);
  });

  it("kb_topics lists the project's topics and the rest as areas; a type lists that area", async () => {
    const map = await inVoter(() => run('kb_topics', {}));
    expect(map.here).toEqual([{ path: 'library/pandas', entries: 1 }]);
    expect(map.everywhere).toEqual([{ area: 'library', topics: 3, entries: 3 }]);
    const area = await inVoter(() => run('kb_topics', { type: 'library' }));
    expect(area).toMatchObject({ area: 'library', count: 3, page: 1, pages: 1 });
    expect(area.topics).toEqual([{ path: 'library/d3', entries: 1 }, { path: 'library/ggml', entries: 1 }, { path: 'library/pandas', entries: 1, own: 1 }]);
  });
});

describe('filing', () => {
  it("goes under the session's project unless said otherwise; in General, global", async () => {
    expect((await inVoter(() => run('kb_add', { type: 'convention', topic: 'csv', title: 'CSV dialect', content: 'Semicolons.' }))).scope).toBe('project:earlyvote');
    expect((await inVoter(() => run('kb_add', { ...claim('d3', 'd3 v7 joins', 'selection.join replaces enter/exit.'), scope: 'global' }))).scope).toBe('global');
    expect((await runWithWorkspaceScope(general, () => run('kb_add', { type: 'api', topic: 'alarms', title: 'Exact alarms', content: 'Need a permission.' }))).scope).toBe('global');
  });

  it('a global entry may not name this machine or session', async () => {
    const refused = await inVoter(() => run('kb_add', { ...claim('ggml', 'Build', 'Build in /home/user/src/llama.cpp with -DGGML_HIP=ON.'), scope: 'global' }));
    expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/names '\/home\/user\/src\/llama\.cpp'/) });
    expect((await inVoter(() => run('kb_add', { ...claim('ggml', 'Build', 'Build in /home/user/src/llama.cpp.'), scope: 'project' }))).ok).toBe(true);
    const local = await inVoter(() => run('kb_add', { ...claim('ggml', 'Local build', 'Built in ~/src/x.'), scope: 'project' }));
    const refiled = await inVoter(() => run('kb_update', { id: local.id, reason: 'broader', scope: 'global' }));
    expect(refiled).toMatchObject({ ok: false });
  });

  it('knows local detail from a general claim', () => {
    expect(localDetail('Ran it in sess_1000000000000_deadbeef.')).toBe('sess_1000000000000_deadbeef');
    expect(localDetail('Served on 192.168.1.50:8080.')).toBe('192.168.1.50');
    expect(localDetail('ROCm lives in /opt/rocm/lib; headers in /usr/include.')).toBeUndefined();
    expect(localDetail('Version 10.0.1.2 of the driver.')).toBeUndefined();
    expect(localDetail('See `/home/x/notes.md`.')).toBe('/home/x/notes.md');
    expect(localDetail('The box at 172.20.3.4 runs it.')).toBe('172.20.3.4');
    expect(localDetail('Point it at http://10.0.0.5:8080/v1.')).toBe('10.0.0.5');
    expect(localDetail('Listens on 10.1.2.3:9000.')).toBe('10.1.2.3');
    expect(localDetail('Reach it as gpu-box.local or nas.lan.')).toBe('gpu-box.local');
    expect(localDetail('Put personal rules in CLAUDE.local.md and settings.local.json.')).toBeUndefined();
    expect(localDetail('llama-server listens on localhost:8080 (127.0.0.1) by default.')).toBeUndefined();
    expect(localDetail('Docker uses 172.15.0.1 rarely; 172.32.0.1 is public.')).toBeUndefined();
  });
});
