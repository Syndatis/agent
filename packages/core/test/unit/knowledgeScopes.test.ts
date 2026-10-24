import { beforeEach, describe, expect, it } from 'vitest';

import {
  KNOWLEDGE_OBJECT_TYPE,
  KNOWLEDGE_OBJECT_TYPE_V1,
  KnowledgeBase,
} from '../../src/services/knowledge/KnowledgeBase.js';

import { InMemoryKnowledgeStore, key } from './knowledgeStoreFake.js';

/**
 * Scopes decide where a claim is valid and who can read it. Knowledge ABOUT a
 * public project is global; knowledge FOR one of the user's projects is not,
 * and must never reach a session in another project.
 */
let store: InMemoryKnowledgeStore;
let kb: KnowledgeBase;

const claim = (over: Record<string, unknown> = {}) => ({
  type: 'library',
  subtype: 'ml',
  topic: 'ggml',
  title: 'A claim',
  content: 'Something that is true.',
  ...over,
});

/** A session in the RPG project, working on its combat task. */
const rpg = { projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:combat' };
/** A session in another project entirely. */
const other = { projectId: 'syndatis', taskId: 'syndatis:default' };

beforeEach(() => {
  store = new InMemoryKnowledgeStore();
  kb = new KnowledgeBase(store);
});

describe('writing a scope', () => {
  it('defaults to global', async () => {
    const entry = await kb.add(claim());
    expect(entry.scope).toBe('global');
    expect(entry.scopeId).toBeUndefined();
  });

  it('files project and task knowledge under the id it was given', async () => {
    const project = await kb.add(claim({ scope: 'project', scopeId: rpg.projectId }));
    const task = await kb.add(claim({ scope: 'task', scopeId: rpg.taskId }));
    expect([project.scope, project.scopeId]).toEqual(['project', rpg.projectId]);
    expect([task.scope, task.scopeId]).toEqual(['task', rpg.taskId]);
  });

  it('refuses a narrow scope with nothing to scope it to', async () => {
    await expect(kb.add(claim({ scope: 'project' }))).rejects.toThrow(/scopeId.*required/i);
    await expect(kb.add(claim({ scope: 'task', scopeId: '  ' }))).rejects.toThrow(/scopeId.*required/i);
    await expect(kb.add(claim({ scope: 'universe' }))).rejects.toThrow(/global, project, task/);
  });

  it('keeps the directory it was learned in as provenance, separate from scope', async () => {
    const entry = await kb.add(claim({ workingDirectory: '/home/dev/llama.cpp' }));
    // Learned in a checkout, true for everyone: global.
    expect(entry.scope).toBe('global');
    expect(entry.workingDirectory).toBe('/home/dev/llama.cpp');
  });
});

describe('what a session can read', () => {
  beforeEach(async () => {
    await kb.add(claim({ title: 'global fact' }));
    await kb.add({ ...claim({ title: 'rpg convention' }), scope: 'project', scopeId: rpg.projectId });
    await kb.add({ ...claim({ title: 'combat notes' }), scope: 'task', scopeId: rpg.taskId });
    await kb.add({ ...claim({ title: 'rpg other task' }), scope: 'task', scopeId: 'my-rpg-engine:ui' });
    await kb.add({ ...claim({ title: 'other project' }), scope: 'project', scopeId: other.projectId });
  });

  const titles = (entries: Array<{ title: string }>) => entries.map((e) => e.title).sort();

  it('sees global knowledge plus its own project and task, and nothing else', async () => {
    expect(titles(await kb.query({ visibleTo: rpg, limit: 50 }))).toEqual([
      'combat notes',
      'global fact',
      'rpg convention',
    ]);
  });

  it('does not leak one project to another', async () => {
    expect(titles(await kb.query({ visibleTo: other, limit: 50 }))).toEqual(['global fact', 'other project']);
  });

  it('sees global alone when the caller is in no session', async () => {
    // A tool run outside a session cannot say where it stands, so it gets the
    // knowledge that is true everywhere rather than everything there is.
    expect(titles(await kb.query({ limit: 50 }))).toEqual(['global fact']);
  });

  it('narrows to one scope on request', async () => {
    expect(titles(await kb.query({ visibleTo: rpg, scope: 'task', limit: 50 }))).toEqual(['combat notes']);
    expect(titles(await kb.query({ visibleTo: rpg, scope: 'global', limit: 50 }))).toEqual(['global fact']);
  });

  it('applies to a question answered by meaning, not only to a metadata filter', async () => {
    const hits = await kb.query({ text: 'something', visibleTo: other, limit: 50 });
    expect(titles(hits)).toEqual(['global fact', 'other project']);
  });

  it('narrows a question to one scope id', async () => {
    // The owner's view asks this; it compared the stored `scope_id` against
    // the entry's `scopeId` and answered every such question with nothing.
    const hits = await kb.query({ text: 'something', scope: 'task', scopeId: rpg.taskId, includeAllScopes: true, limit: 50 });
    expect(titles(hits)).toEqual(['combat notes']);
  });

  it('applies to the topic index and to the pending-conflict list', async () => {
    const mine = await kb.topics({ visibleTo: rpg });
    expect(mine.reduce((n, t) => n + t.count, 0)).toBe(3);
    expect((await kb.topics()).reduce((n, t) => n + t.count, 0)).toBe(1);

    const [a, b] = await kb.query({ visibleTo: rpg, scope: 'task', limit: 50 });
    void b;
    const second = await kb.add({ ...claim({ title: 'combat disagreement' }), scope: 'task', scopeId: rpg.taskId });
    await kb.flagConflict({
      ids: [a.id, second.id],
      title: 'Two readings of the combat rule',
      content: 'Both positions.',
      conflictNote: 'Nobody has settled this.',
    });
    expect(titles(await kb.pendingConflicts({ visibleTo: rpg }))).toEqual(['Two readings of the combat rule']);
    expect(await kb.pendingConflicts({ visibleTo: other })).toEqual([]);
  });
});

describe('re-filing and consolidation', () => {
  it('kb_update can move an entry to another scope, as a new version', async () => {
    const entry = await kb.add(claim({ title: 'looked global' }));
    const moved = await kb.update(entry.id, { scope: 'project', scopeId: rpg.projectId }, 'only true in this project');
    expect([moved.scope, moved.scopeId, moved.version]).toEqual(['project', rpg.projectId, 2]);
    // The old version is kept as history, and stops being readable as global.
    const old = await kb.get(entry.id);
    expect(old?.status).toBe('superseded');
    expect((await kb.query({ limit: 50 })).map((e) => e.title)).toEqual([]);
    expect((await kb.query({ visibleTo: rpg, limit: 50 })).map((e) => e.title)).toEqual(['looked global']);
  });

  it('refuses to merge or flag across scopes — they are not duplicates', async () => {
    const globalEntry = await kb.add(claim({ title: 'global' }));
    const projectEntry = await kb.add({ ...claim({ title: 'project' }), scope: 'project', scopeId: rpg.projectId });
    const ids = [globalEntry.id, projectEntry.id];
    await expect(
      kb.merge({ ids, title: 'merged', content: 'one claim', reason: 'same thing' }),
    ).rejects.toThrow(/different scopes/);
    await expect(
      kb.flagConflict({ ids, title: 'conflict', content: 'both', conflictNote: 'unsettled' }),
    ).rejects.toThrow(/different scopes/);
  });

  it('a merged entry stays in the scope of what it replaced', async () => {
    const a = await kb.add({ ...claim({ title: 'a' }), scope: 'project', scopeId: rpg.projectId });
    const b = await kb.add({ ...claim({ title: 'b' }), scope: 'project', scopeId: rpg.projectId });
    const merged = await kb.merge({ ids: [a.id, b.id], title: 'one', content: 'the claim', reason: 'duplicates' });
    expect([merged.scope, merged.scopeId]).toEqual(['project', rpg.projectId]);
  });
});

describe('purging a scope', () => {
  it('deleting a task takes its knowledge and leaves everything else', async () => {
    await kb.add(claim({ title: 'global fact' }));
    await kb.add({ ...claim({ title: 'project fact' }), scope: 'project', scopeId: rpg.projectId });
    await kb.add({ ...claim({ title: 'task one' }), scope: 'task', scopeId: rpg.taskId });
    await kb.add({ ...claim({ title: 'task two' }), scope: 'task', scopeId: rpg.taskId });

    expect(await kb.purgeScopes({ taskIds: [rpg.taskId] })).toEqual({ deleted: 2 });
    expect((await kb.query({ visibleTo: rpg, limit: 50 })).map((e) => e.title).sort()).toEqual([
      'global fact',
      'project fact',
    ]);
  });

  it('deleting a project takes its own knowledge and its tasks’, but never global', async () => {
    await kb.add(claim({ title: 'global fact' }));
    await kb.add({ ...claim({ title: 'project fact' }), scope: 'project', scopeId: rpg.projectId });
    await kb.add({ ...claim({ title: 'task fact' }), scope: 'task', scopeId: rpg.taskId });
    await kb.add({ ...claim({ title: 'survivor' }), scope: 'project', scopeId: other.projectId });

    const result = await kb.purgeScopes({ projectIds: [rpg.projectId], taskIds: [rpg.taskId] });
    expect(result.deleted).toBe(2);
    expect((await kb.query({ visibleTo: other, limit: 50 })).map((e) => e.title).sort()).toEqual([
      'global fact',
      'survivor',
    ]);
    // Gone from the store for good, not merely hidden.
    expect([...store.objects.values()].filter((o) => o.object_type_name === KNOWLEDGE_OBJECT_TYPE)).toHaveLength(2);
  });

  it('is a no-op when given nothing', async () => {
    await kb.add(claim());
    expect(await kb.purgeScopes({})).toEqual({ deleted: 0 });
    expect(await kb.query({ limit: 50 })).toHaveLength(1);
  });
});

describe('the user\'s own view of the base', () => {
  beforeEach(async () => {
    await kb.add(claim({ title: 'global fact' }));
    await kb.add({ ...claim({ title: 'rpg convention' }), scope: 'project', scopeId: rpg.projectId });
    await kb.add({ ...claim({ title: 'combat notes' }), scope: 'task', scopeId: rpg.taskId });
    await kb.add({ ...claim({ title: 'other project' }), scope: 'project', scopeId: other.projectId });
  });

  it('sees every scope — all of it belongs to them', async () => {
    // The opposite of an agent's view, which is the point: an agent must not
    // see another project's knowledge, and the owner must.
    const all = await kb.query({ includeAllScopes: true, limit: 50 });
    expect(all.map((e) => e.title).sort()).toEqual([
      'combat notes',
      'global fact',
      'other project',
      'rpg convention',
    ]);
  });

  it('can narrow to one particular project or task by id', async () => {
    const mine = await kb.query({ includeAllScopes: true, scope: 'project', scopeId: rpg.projectId, limit: 50 });
    expect(mine.map((e) => e.title)).toEqual(['rpg convention']);
  });

  it('summarises how much each scope holds, newest write included', async () => {
    const summary = await kb.scopeSummary();
    // Ordered by scope then id, so the same base always reads the same way.
    expect(summary.map((s) => [s.scope, s.scopeId, s.entries])).toEqual([
      ['global', undefined, 1],
      ['project', rpg.projectId, 1],
      ['project', other.projectId, 1],
      ['task', rpg.taskId, 1],
    ]);
    expect(summary.every((s) => s.updatedAt.length > 0)).toBe(true);
  });

  it('counts conflicts in the summary, since that is what needs a decision', async () => {
    const [a] = await kb.query({ visibleTo: rpg, scope: 'task', limit: 5 });
    const b = await kb.add({ ...claim({ title: 'disagreement' }), scope: 'task', scopeId: rpg.taskId });
    await kb.flagConflict({ ids: [a.id, b.id], title: 'Unsettled', content: 'Both.', conflictNote: 'Nobody knows.' });
    const task = (await kb.scopeSummary()).find((s) => s.scopeId === rpg.taskId);
    expect(task).toMatchObject({ entries: 1, conflicts: 1 });
  });

  it('deletes one entry outright, distinct from retiring it', async () => {
    const [entry] = await kb.query({ includeAllScopes: true, scope: 'global', limit: 5 });
    expect(await kb.deleteEntry(entry.id)).toBe(true);
    expect(await kb.get(entry.id)).toBeNull();
    // Retiring, by contrast, keeps the entry readable as history.
    const [kept] = await kb.query({ includeAllScopes: true, scope: 'task', limit: 5 });
    await kb.retire(kept.id, 'no longer true');
    expect((await kb.get(kept.id))?.status).toBe('superseded');
    expect(await kb.deleteEntry('never-existed')).toBe(false);
  });
});

describe('migrating the pre-scope base', () => {
  /** Write an entry in the old schema, as the shipped base did before scopes. */
  async function seedLegacy(id: string, title: string, project?: string): Promise<void> {
    if (!store.objectTypes.has(KNOWLEDGE_OBJECT_TYPE_V1)) {
      await store.createObjectType({ name: KNOWLEDGE_OBJECT_TYPE_V1, properties: [] });
    }
    await store.upsertObject({
      id,
      object_type_name: KNOWLEDGE_OBJECT_TYPE_V1,
      properties: {
        type: 'library', subtype: 'ml', topic: 'ggml',
        title, content: 'An older claim.', search_text: `${title}\nAn older claim.`,
        confidence: 'verified', status: 'active', tags: 'tensors',
        origin: 'researcher', project: project ?? null, version: 1,
        created_at: '2026-09-01T00:00:00.000Z', updated_at: '2026-09-01T00:00:00.000Z',
      },
    });
  }

  it('brings the old entries across as global, keeping their ids and provenance', async () => {
    await seedLegacy('legacy-1', 'How the allocator works', '/home/dev/llama.cpp');
    await seedLegacy('legacy-2', 'A second fact');

    const entries = await kb.query({ limit: 50 });
    expect(entries.map((e) => e.title).sort()).toEqual(['A second fact', 'How the allocator works']);
    const migrated = await kb.get('legacy-1');
    expect(migrated).toMatchObject({
      scope: 'global',
      scopeId: undefined,
      title: 'How the allocator works',
      // V1 stored the directory in `project`; that was always provenance.
      workingDirectory: '/home/dev/llama.cpp',
      confidence: 'verified',
      origin: 'researcher',
    });
  });

  it('runs once: a second open copies nothing again', async () => {
    await seedLegacy('legacy-1', 'Only once');
    await kb.query({ limit: 50 });
    const upserts = store.calls.upsertObject;
    const again = new KnowledgeBase(store);
    expect((await again.query({ limit: 50 })).map((e) => e.title)).toEqual(['Only once']);
    expect(store.calls.upsertObject).toBe(upserts);
  });

  it('leaves the old rows alone, so a rollback still has them', async () => {
    await seedLegacy('legacy-1', 'Untouched');
    await kb.query({ limit: 50 });
    expect(store.objects.get(key('legacy-1', KNOWLEDGE_OBJECT_TYPE_V1))).toBeDefined();
    expect([...store.objects.values()].filter((o) => o.object_type_name === KNOWLEDGE_OBJECT_TYPE)).toHaveLength(1);
  });
});
