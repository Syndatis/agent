/**
 * The migration of the entries on file into the new taxonomy: types onto
 * the list, subtypes into tags, confident records re-typed and borderline
 * ones only listed — all in place, with no new version, no supersession and
 * no new `updated_at`, and nothing but live claims touched.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  applyTaxonomyMigration,
  closeKnowledgeBase,
  configureKnowledgeBase,
  getKnowledgeBase,
  KNOWLEDGE_OBJECT_TYPE,
  planTaxonomyMigration,
  renderTaxonomyPlan,
  resolveKnowledgeConfig,
  setKnowledgeStoreForTests,
  type KnowledgeBase,
  type KnowledgeEntry,
} from '../../src/services/knowledge/index.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

let store: InMemoryKnowledgeStore;
let kb: KnowledgeBase;

beforeEach(async () => {
  configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
  store = new InMemoryKnowledgeStore();
  setKnowledgeStoreForTests(store);
  kb = getKnowledgeBase()!;
  await kb.ensureSchema();
});

afterEach(async () => {
  await closeKnowledgeBase();
  setKnowledgeStoreForTests(null);
});

async function everything(): Promise<KnowledgeEntry[]> {
  return kb.query({ includeAllScopes: true, includeSuperseded: true, limit: 500 });
}

async function seed() {
  const p = { scope: 'project' as const, scopeId: 'strix' };
  return {
    claim: await kb.add({ type: 'library', subtype: 'ml', topic: 'ggml', title: 'ggml views alias', content: 'Reshape views alias their source.', tags: ['ggml'] }),
    slashed: await kb.add({ type: 'library/gpu', subtype: 'rocm', topic: 'rocblas', title: 'trsm is not capture-safe', content: 'Seen on ROCm 7.15.' }),
    benchmark: await kb.add({ type: 'benchmark', subtype: 'gpu', topic: 'gufo-vs-strix', title: 'Gufo leads Strix 17.9%', content: 'tg1100.' }),
    logLine: await kb.add({ ...p, type: 'project', subtype: 'xdna', topic: 'xdna', title: '2026-10-23 XDNA host watch: 40 intervals', content: 'Watched.' }),
    asOf: await kb.add({ ...p, type: 'tool', subtype: 'workflow', topic: 'adhoc', title: 'States inherited the chat (fixed 2026-10-23)', content: 'Verify claims.' }),
    plain: await kb.add({ type: 'tool', topic: 'cmake', title: 'Presets', content: 'Use CMakePresets.json.' }),
    log: await kb.add({ scope: 'task', scopeId: 'strix:mtp', type: 'activity-log', subtype: 'strix', topic: 'strix:mtp', title: 'Ran it', content: 'Done.' }),
    guideline: await kb.add({ type: 'guideline', subtype: 'testing', topic: 'testing', title: 'Test less', content: 'Only what changed.' }),
  };
}

describe('the plan', () => {
  it('maps types, folds subtypes, re-types confident records and lists borderline ones', async () => {
    const s = await seed();
    const retired = await kb.add({ type: 'library', subtype: 'ml', topic: 'old', title: 'Old', content: 'Wrong.' });
    await kb.retire(retired.id, 'wrong');
    const plan = planTaxonomyMigration(await everything());

    // The activity log, guidelines and history are not claims to re-file.
    expect(plan.examined).toBe(6);
    const byId = new Map(plan.changes.map((c) => [c.id, c]));
    for (const untouched of [s.log.id, s.guideline.id, retired.id, s.plain.id]) expect(byId.has(untouched)).toBe(false);

    expect(byId.get(s.claim.id)).toMatchObject({ from: { type: 'library', subtype: 'ml' }, to: { type: 'library', subtype: 'general' }, addTags: ['subtype:ml'] });
    expect(byId.get(s.claim.id)).not.toHaveProperty('retyped');
    expect(byId.get(s.slashed.id)).toMatchObject({
      to: { type: 'library' }, retyped: 'variant', addTags: ['subtype:gpu', 'was-type:library/gpu', 'subtype:rocm'],
    });
    expect(byId.get(s.benchmark.id)).toMatchObject({ to: { type: 'record' }, retyped: 'variant' });
    expect(byId.get(s.logLine.id)).toMatchObject({ to: { type: 'record' }, retyped: 'record', addTags: ['was-type:project', 'subtype:xdna'] });
    expect(byId.get(s.asOf.id)?.to.type).toBe('tool');
    expect(plan.borderline.map((b) => b.id)).toEqual([s.asOf.id]);
    expect(plan.counts).toMatchObject({
      types: { 'library/gpu → library': 1, 'benchmark → record': 1, 'project → record': 1 },
      subtypesFolded: 5, dated: 2, records: 2, borderline: 1, unchanged: 1,
    });
    expect(renderTaxonomyPlan(plan)).toContain('Re-typed as record (confident): 2');
  });
});

describe('applying it', () => {
  it('re-files in place: same ids and versions, same updated_at, no new rows or links', async () => {
    const s = await seed();
    const before = await everything();
    const relations = store.relations.length;
    const plan = planTaxonomyMigration(before);
    const result = await applyTaxonomyMigration(store, plan);
    expect(result).toEqual({ updated: plan.changes.length, skipped: [], failed: [] });

    const after = await everything();
    expect(after.map((e) => e.id).sort()).toEqual(before.map((e) => e.id).sort());
    expect(store.relations.length).toBe(relations);
    const was = new Map(before.map((e) => [e.id, e]));
    for (const e of after) {
      expect(e.version).toBe(was.get(e.id)!.version);
      expect(e.updatedAt).toBe(was.get(e.id)!.updatedAt);
      expect(e.status).toBe(was.get(e.id)!.status);
      expect(e.content).toBe(was.get(e.id)!.content);
    }
    expect(await kb.get(s.claim.id)).toMatchObject({ type: 'library', subtype: 'general', tags: ['ggml', 'subtype:ml'] });
    expect(await kb.get(s.logLine.id)).toMatchObject({ type: 'record', subtype: 'general', scope: 'project', scopeId: 'strix' });
    expect(await kb.get(s.log.id)).toMatchObject({ type: 'activity-log', subtype: 'strix' });
    // The re-typed record is out of claim answers now; asked for by type, it is there.
    expect((await kb.query({ visibleTo: { projectId: 'strix' } })).map((e) => e.id)).not.toContain(s.logLine.id);
    expect((await kb.query({ type: 'record', visibleTo: { projectId: 'strix' } })).map((e) => e.id)).toContain(s.logLine.id);

    // Running it again finds nothing to do.
    expect(planTaxonomyMigration(await everything()).changes).toEqual([]);
  });

  it('leaves alone what changed since the plan was made', async () => {
    const s = await seed();
    const plan = planTaxonomyMigration(await everything());
    await kb.update(s.claim.id, { content: 'Corrected.' }, 'a correction');
    const raw = (await store.getObject(s.slashed.id, KNOWLEDGE_OBJECT_TYPE))!;
    await store.upsertObject({ ...raw, properties: { ...raw.properties, subtype: 'hip' } });
    const result = await applyTaxonomyMigration(store, plan);
    // In the plan's order, which follows the store's and so the random ids: compared as a set.
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    expect([...result.skipped].sort(byId)).toEqual([
      { id: s.claim.id, reason: 'now superseded' },
      { id: s.slashed.id, reason: 're-filed since the plan (library/gpu/hip)' },
    ].sort(byId));
    expect(result.updated).toBe(plan.changes.length - 2);
  });
});
