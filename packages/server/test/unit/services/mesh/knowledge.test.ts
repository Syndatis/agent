import type { KnowledgeBase, Project } from '@syndatis-agent/core/services';
import { beforeEach, describe, expect, it } from 'vitest';

import { MeshKnowledge } from '../../../../src/services/mesh/knowledge.js';
import { DEFAULT_SHARING } from '../../../../src/services/mesh/settings.js';

import { connect, instance, memoryKnowledgeBase, sees, stopAll } from './harness.js';

const FROM = { id: 'c'.repeat(32), name: 'other' };
const project = (id: string, extra: Partial<Project> = {}) => ({ id, name: id.toUpperCase(), tasks: [], createdAt: '', updatedAt: '', ...extra }) as unknown as Project;
let kb: KnowledgeBase;
let sharing = { ...DEFAULT_SHARING };
let projects: Project[];
let mesh: MeshKnowledge;
const add = (title: string, extra: Record<string, unknown> = {}) => kb.add({ type: 'library', topic: 'cmake', title, content: `${title} content`, scope: 'global', ...extra } as never);

beforeEach(() => {
  kb = memoryKnowledgeBase();
  sharing = { ...DEFAULT_SHARING };
  projects = [project('engine', { defaultDirectory: '/devel/work/engine' }), project('secret', { restricted: true })];
  mesh = new MeshKnowledge({ sharing: () => sharing, open: async () => ({ kb }), projects: () => projects });
});

describe('what an instance shares of its knowledge', () => {
  it('hands out global claims, and a project\'s only when that project is shared', async () => {
    await add('Global claim');
    await add('Engine claim', { scope: 'project', scopeId: 'engine' });
    await add('Secret claim', { scope: 'project', scopeId: 'secret' });
    await add('Task note', { scope: 'task', scopeId: 'engine:x' });
    await add('Dated record', { type: 'record' });
    const titles = async () => (await mesh.articles({ topic: 'cmake' })).articles.map((a) => a.title).sort();
    expect(await titles()).toEqual(['Global claim']);
    sharing.projects = ['engine', 'secret'];
    expect(await titles()).toEqual(['Engine claim', 'Global claim']);
    expect((await mesh.catalog()).projects).toEqual([{ id: 'engine', name: 'ENGINE', count: 1 }]);
    expect((await mesh.articles({ project: 'Engine' })).articles.map((a) => a.title)).toEqual(['Engine claim']);
    await expect(mesh.articles({ project: 'secret' })).rejects.toMatchObject({ status: 404 });
  });

  it('takes local paths out, and withholds what still holds a credential', async () => {
    sharing.projects = ['engine'];
    await add('Build', { scope: 'project', scopeId: 'engine', content: 'Run /devel/work/engine/tools/build.sh; the log is /home/someone/build.log.', evidence: '/devel/work/engine/CMakeLists.txt:12' });
    await add('Token', { content: `Use sk-${'a1'.repeat(15)} here.` });
    const { articles, withheld } = await mesh.articles({ topic: 'cmake' });
    expect(articles).toMatchObject([{ title: 'Build', content: 'Run tools/build.sh; the log is [local path].', evidence: 'CMakeLists.txt:12' }]);
    expect(withheld).toBe(1);
  });

  it('answers a question with the closest entries, and nothing when turned off', async () => {
    await add('Ninja Multi-Config ignores CMAKE_BUILD_TYPE');
    expect((await mesh.answer({ question: 'Ninja Multi-Config ignores CMAKE_BUILD_TYPE' })).articles).toHaveLength(1);
    await expect(mesh.answer({})).rejects.toMatchObject({ status: 400 });
    sharing.knowledge = false;
    await expect(mesh.answer({ question: 'x' })).rejects.toThrow('does not share');
  });

  it('says how many articles the limit left out', async () => {
    for (const n of [1, 2, 3]) await add(`Claim ${n}`);
    expect(await mesh.articles({ topic: 'cmake', limit: 2 })).toMatchObject({ articles: { length: 2 }, omitted: 1 });
    await expect(mesh.articles({ topic: 'a', project: 'b' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('filing what another instance sent', () => {
  const article = { id: 'e1', type: 'library', topic: 'ninja', title: 'Ninja needs --config', content: 'Pass --config when building.', confidence: 'verified', tags: ['build'], updatedAt: '' };

  it('marks where an entry came from and files it once', async () => {
    const first = await mesh.file({ articles: [article], withheld: 2, omitted: 1 }, FROM, { scope: 'global' });
    expect(first).toMatchObject({ instance: 'other', received: 1, added: [{ title: article.title }], withheld: 2, omitted: 1 });
    const entry = await kb.get(first.added[0].id);
    expect(entry).toMatchObject({ scope: 'global', origin: 'mesh:other', confidence: 'verified' });
    expect(entry?.tags).toEqual(expect.arrayContaining(['build', 'mesh', `mesh-entry:${FROM.id.slice(0, 12)}:e1`]));
    expect(await mesh.file({ articles: [article] }, FROM, { scope: 'global' })).toMatchObject({ added: [], duplicates: [{ duplicateOf: entry!.id }] });
  });

  it('refuses what is incomplete, of an unknown type, or names a local detail', async () => {
    const batch = { articles: [{ ...article, title: '' }, { ...article, id: 'e2', type: 'gossip' }, { ...article, id: 'e3', content: 'See /home/x/notes.txt' }, null] };
    const result = await mesh.file(batch, FROM, { scope: 'global' });
    expect(result.added).toEqual([]);
    expect(result.refused).toHaveLength(4);
    expect(await mesh.file('nonsense', FROM, { scope: 'global' })).toMatchObject({ received: 0 });
  });
});

describe('knowledge over the mesh', () => {
  it('asks every instance, and fetches into a project', async () => {
    const [a, b, c] = [await instance('a'), await instance('b'), await instance('c')];
    try {
      await connect(a, b);
      await connect(b, c);
      await sees(a, 'b', 'c');
      await c.kb.add({ type: 'library', topic: 'ninja', title: 'Ninja needs --config', content: 'Pass --config when building with ninja.', scope: 'global' } as never);
      const answers = await a.mesh.queryKnowledge({ question: 'Ninja needs --config when building' });
      expect(answers.map((r) => [r.instance, r.articles.length]).sort()).toEqual([['b', 0], ['c', 1]]);
      const filed = await a.mesh.fetchKnowledge('c', { topic: 'ninja' }, { scope: 'project', projectId: 'engine' });
      expect(await a.kb.get(filed.added[0].id)).toMatchObject({ scope: 'project', scopeId: 'engine', origin: 'mesh:c' });
    } finally {
      await stopAll();
    }
  });
});
