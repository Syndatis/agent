/**
 * What an agent's kb_add and kb_update are held to: a near-identical entry
 * the writer can see refuses the add (overridable only by naming it and
 * saying how the new claim differs), a close one is named in the answer,
 * records are filed under the task and kept out of claim answers, the type
 * comes from a list, the content has a cap, and a near-miss topic is pointed
 * at the existing one. The owner's own writes skip all of it.
 *
 * The fake store's "embedding" is a bag of words, so relevance here is the
 * cosine of word counts: ten shared words plus one more read as 0.95 (a
 * duplicate), plus three more as 0.88 (related).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createKnowledgeBasePlugin, resetKnowledgeIndexCache } from '../../src/plugins/builtin/knowledge-base/index.js';
import {
  closeKnowledgeBase,
  configureKnowledgeBase,
  getKnowledgeBase,
  resolveKnowledgeConfig,
  setKnowledgeStoreForTests,
} from '../../src/services/knowledge/index.js';
import { runWithWorkspaceScope } from '../../src/services/workspace/scope-context.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

let store: InMemoryKnowledgeStore;

async function run(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const tool = createKnowledgeBasePlugin().tools.find((t) => t.name === name)!;
  const result = await tool.executor(args);
  return JSON.parse(typeof result === 'string' ? result : result.content);
}

const mine = { projectId: 'gpu-lab', taskId: 'gpu-lab:mtp' };
const other = { projectId: 'lemonade', taskId: 'lemonade:default' };
const inMine = <T>(fn: () => Promise<T>) => runWithWorkspaceScope(mine, fn);

const TEN = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet';
const original = { type: 'library', topic: 'ggml', title: 'alpha bravo charlie', content: 'delta echo foxtrot golf hotel india juliet' };
const duplicate = { type: 'library', topic: 'ggml', title: 'alpha bravo charlie', content: 'delta echo foxtrot golf hotel india juliet kilo' };
const neighbour = { type: 'library', topic: 'ggml', title: 'alpha bravo charlie', content: 'delta echo foxtrot golf hotel india juliet lima mike november' };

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

function liveCount(): number {
  return [...store.objects.values()].filter((o) => o.properties.status === 'active').length;
}

describe('all agent write routes', () => {
  it('checks evidence and inherited global fields even when scope is omitted', async () => {
    expect(await inMine(() => run('kb_add', { ...original, scope: 'global', evidence: '/home/user/proof.md' })))
      .toMatchObject({ ok: false, error: expect.stringContaining('global entry') });
    const entry = await getKnowledgeBase()!.add({ ...original, scope: 'global', evidence: '/devel/project/proof.md' });
    expect(await inMine(() => run('kb_update', { id: entry.id, title: 'Refined claim', reason: 'Clarify' })))
      .toMatchObject({ ok: false, error: expect.stringContaining('global entry') });
    expect((await getKnowledgeBase()!.get(entry.id))?.status).toBe('active');
    expect(await inMine(() => run('kb_update', { id: entry.id, scope: 'project', reason: 'Local evidence' })))
      .toMatchObject({ ok: true, scope: 'project:gpu-lab' });
  });

  it.each(['kb_merge', 'kb_flag_conflict'])('%s validates before superseding any source', async (tool) => {
    const kb = getKnowledgeBase()!;
    const a = await kb.add({ ...original, scope: 'global' });
    const b = await kb.add({ ...neighbour, scope: 'global' });
    const args = { ids: `${a.id},${b.id}`, title: 'Combined', content: 'x'.repeat(4001), reason: 'Combine', conflict_note: 'Needs evidence' };
    expect(await inMine(() => run(tool, args))).toMatchObject({ ok: false, error: expect.stringContaining('4,000') });
    expect(await inMine(() => run(tool, { ...args, content: 'Measured under /devel/private/build' })))
      .toMatchObject({ ok: false, error: expect.stringContaining('global entry') });
    expect(liveCount()).toBe(2);
    expect(await inMine(() => run(tool, { ...args, content: 'A compact claim with portable evidence.' }))).toMatchObject({ ok: true });
  });

  it('checks guideline evidence and the same existing content ceiling', async () => {
    const args = { title: 'Read first', guideline: 'Read the documentation.', applies_to: 'documentation', scope: 'global' };
    expect(await inMine(() => run('guideline_add', { ...args, why: '/home/user/session.jsonl' })))
      .toMatchObject({ ok: false, error: expect.stringContaining('global entry') });
    expect(await inMine(() => run('guideline_add', { ...args, guideline: 'x'.repeat(4001) })))
      .toMatchObject({ ok: false, error: expect.stringContaining('4,000') });
    expect(liveCount()).toBe(0);
  });
});

describe('a near-identical add', () => {
  it('is refused, naming the entry on file and pointing at kb_update', async () => {
    const first = await inMine(() => run('kb_add', original));
    const again = await inMine(() => run('kb_add', duplicate));
    expect(again).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^Not added: library\/ggml .* already says nearly the same \(relevance 0\.95\)\.$/),
      duplicateOf: { id: first.id, title: 'alpha bravo charlie', path: 'library/ggml', relevance: 0.95 },
      hint: expect.stringContaining(`kb_update it (id '${first.id}')`),
    });
    expect(liveCount()).toBe(1);
  });

  it('is filed when the writer names the entry and says how the claim differs, which is recorded', async () => {
    const first = await inMine(() => run('kb_add', original));
    // Naming it is not enough, and neither is a word.
    expect(await inMine(() => run('kb_add', { ...duplicate, distinct_from: first.id }))).toMatchObject({
      ok: false, error: expect.stringContaining('without a sentence saying how'),
    });
    expect(await inMine(() => run('kb_add', { ...duplicate, distinct_from: first.id, difference: 'different' }))).toMatchObject({ ok: false });
    // Naming some other entry does not count.
    expect(await inMine(() => run('kb_add', { ...duplicate, distinct_from: 'not-it', difference: 'Measured on the NPU path, not the GPU one.' })))
      .toMatchObject({ ok: false, error: expect.stringContaining('not among the entries named as different') });

    const filed = await inMine(() => run('kb_add', { ...duplicate, distinct_from: first.id, difference: 'Measured on the NPU path, not the GPU one.' }));
    expect(filed).toMatchObject({ ok: true, path: 'library/ggml', related: [{ id: first.id, title: 'alpha bravo charlie', relevance: 0.95 }] });
    const entry = await getKnowledgeBase()!.get(filed.id);
    expect(entry?.note).toBe(`Distinct from ${first.id} ("alpha bravo charlie"): Measured on the NPU path, not the GPU one.`);
    expect(entry?.tags).toContain(`distinct-from:${first.id}`);
  });

  it('is only compared with live entries the writer can see', async () => {
    const kb = getKnowledgeBase()!;
    // Another project's, a superseded one, and the activity log are not the writer's to collide with.
    await kb.add({ ...original, scope: 'project', scopeId: other.projectId });
    const old = await kb.add({ ...original, title: 'charlie bravo alpha', scope: 'project', scopeId: mine.projectId });
    await kb.retire(old.id, 'wrong');
    await kb.add({ ...original, type: 'activity-log', scope: 'task', scopeId: mine.taskId });
    expect(await inMine(() => run('kb_add', duplicate))).toMatchObject({ ok: true });
  });

  it('is still filed when the owner writes it, or when the store cannot search by meaning', async () => {
    const kb = getKnowledgeBase()!;
    await kb.add(original);
    await kb.add(duplicate);
    store.similarityBroken = true;
    expect(await inMine(() => run('kb_add', duplicate))).toMatchObject({ ok: true });
  });
});

describe('a close add', () => {
  it('is filed, and the close entries are named', async () => {
    const first = await inMine(() => run('kb_add', original));
    const added = await inMine(() => run('kb_add', neighbour));
    expect(added).toEqual({ ok: true, id: expect.any(String), path: 'library/ggml', scope: 'project:gpu-lab', related: [{ id: first.id, title: 'alpha bravo charlie', relevance: 0.88 }] });
    // Something unrelated has no neighbours to name.
    expect(await inMine(() => run('kb_add', { type: 'tool', topic: 'cmake', title: 'cmake presets', content: TEN.split(' ').reverse().map((w) => `${w}x`).join(' ') })))
      .not.toHaveProperty('related');
  });
});

describe('records', () => {
  it('are filed under the task, and kept out of claim answers unless asked for', async () => {
    const kb = getKnowledgeBase()!;
    const record = await inMine(() => run('kb_add', {
      type: 'record', topic: 'rocm-llama.cpp', title: 'MTP width sweep, 2026-10-23', content: 'width3 10.18 t/s, width5 8.37 t/s at 6aa81b88e.',
    }));
    expect(record).toMatchObject({ ok: true, path: 'record/rocm-llama.cpp' });
    expect(record).not.toHaveProperty('hint');
    expect(await kb.get(record.id)).toMatchObject({ scope: 'task', scopeId: 'gpu-lab:mtp' });

    const question = 'MTP width sweep 2026 width3 10.18 width5 8.37 6aa81b88e';
    expect((await inMine(() => run('kb_query', { question }))).count).toBe(0);
    expect((await inMine(() => run('kb_query', {}))).count).toBe(0);
    expect((await inMine(() => run('kb_topics', {}))).here).toEqual([]);
    const asked = await inMine(() => run('kb_query', { type: 'record', question }));
    expect(asked.entries.map((e: { title: string }) => e.title)).toEqual(['MTP width sweep, 2026-10-23']);
    expect((await inMine(() => run('kb_topics', { type: 'record' }))).count).toBe(1);
  });

  it('never refuse a write: a record that close is named in the answer instead', async () => {
    // Filed through kb_add: a record goes under the task, which the writer can see.
    const record = await inMine(() => run('kb_add', { ...original, type: 'record' }));
    const claim = await inMine(() => run('kb_add', duplicate));
    expect(claim).toEqual({
      ok: true, id: expect.any(String), path: 'library/ggml', scope: 'project:gpu-lab',
      related: [{ id: record.id, title: 'alpha bravo charlie', relevance: 0.95 }],
      hint: `A record on file (\`${record.id}\`, "alpha bravo charlie") measured something close; a record is one run's ` +
        'result. If this is a standing claim, say in the content what changed or what makes it general.',
    });
  });

  it('a record next to a record is filed too, and told how to drop a repeat', async () => {
    const kb = getKnowledgeBase()!;
    const first = await kb.add({ ...original, type: 'record', scope: 'task', scopeId: mine.taskId });
    const again = await inMine(() => run('kb_add', { ...duplicate, type: 'record' }));
    expect(again).toMatchObject({
      ok: true, path: 'record/ggml', scope: 'task:gpu-lab:mtp',
      hint: expect.stringMatching(new RegExp(`^A record on file \\(\`${first.id}\`, "alpha bravo charlie"\\) measured something close; both are kept\\.`)),
    });
  });

  it('a claim that close still refuses, whether or not a record is closer', async () => {
    const kb = getKnowledgeBase()!;
    // Written past the probe, so both can sit on file together.
    const claim = await kb.add({ ...original, scope: 'project', scopeId: mine.projectId });
    expect(await inMine(() => run('kb_add', duplicate))).toMatchObject({ ok: false, duplicateOf: { id: claim.id, relevance: 0.95 } });
    // A record saying exactly what is being written (relevance 1) is closer than the claim; the refusal names the claim.
    await kb.add({ ...duplicate, type: 'record', scope: 'task', scopeId: mine.taskId });
    const refused = await inMine(() => run('kb_add', duplicate));
    expect(refused).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^Not added: library\/ggml /),
      duplicateOf: { id: claim.id, title: 'alpha bravo charlie', path: 'library/ggml', relevance: 0.95 },
    });
    expect(liveCount()).toBe(2);
  });

  it('a claim that reads like one is filed, with a hint to re-file it', async () => {
    const added = await inMine(() => run('kb_add', {
      type: 'project', topic: 'rocm-llama.cpp', title: 'Stage B native single samples', content: 'Measured 2026-10-23: 10.06 t/s, repeat 9.98 t/s.',
    }));
    expect(added).toMatchObject({ ok: true, hint: expect.stringMatching(/^This reads like a record \(a date \(2026-10-23\)\)/) });
    const refiled = await inMine(() => run('kb_update', { id: added.id, type: 'record', scope: 'task', reason: 'A measurement, not a claim.' }));
    expect(refiled).toMatchObject({ ok: true, path: 'record/rocm-llama.cpp', supersedes: added.id });
  });
});

describe('the keys and the size', () => {
  it('an unknown type is refused with the list; a variant is mapped and said so', async () => {
    expect(await inMine(() => run('kb_add', { ...original, type: 'my-rpg-engine' }))).toMatchObject({
      ok: false, error: expect.stringContaining('must be one of library, tool, api, hardware, convention, project, dataset, record'),
    });
    const mapped = await inMine(() => run('kb_add', { ...original, type: 'library/gpu' }));
    expect(mapped).toMatchObject({ ok: true, path: 'library/ggml', hint: expect.stringContaining("Filed as type 'library' (you passed 'library/gpu')") });
    expect((await getKnowledgeBase()!.get(mapped.id))?.tags).toContain('gpu');
  });

  it('no agent-facing tool takes a subtype, and what is filed is stored under general', async () => {
    const tools = createKnowledgeBasePlugin().tools;
    for (const name of ['kb_add', 'kb_update', 'kb_query', 'kb_topics', 'kb_find_conflicts']) {
      expect(tools.find((t) => t.name === name)!.parameters.map((p) => p.name)).not.toContain('subtype');
    }
    const added = await inMine(() => run('kb_add', { ...original, subtype: 'ml' }));
    expect((await getKnowledgeBase()!.get(added.id))?.subtype).toBe('general');
  });

  it('content over the cap is refused, on add and on update', async () => {
    const long = 'x '.repeat(2_100);
    expect(await inMine(() => run('kb_add', { ...original, content: long }))).toMatchObject({
      ok: false, error: expect.stringMatching(/^`content` is 4,199 characters; an entry holds at most 4,000/),
    });
    const added = await inMine(() => run('kb_add', original));
    expect(await inMine(() => run('kb_update', { id: added.id, content: long, reason: 'more' }))).toMatchObject({ ok: false });
  });

  it('a new topic close to one on file is pointed at it', async () => {
    const kb = getKnowledgeBase()!;
    for (const title of ['one', 'two', 'three']) {
      await kb.add({ type: 'project', topic: 'rocm-llama.cpp', title, content: `${title} fact about the fork`, scope: 'project', scopeId: mine.projectId });
    }
    const added = await inMine(() => run('kb_add', { type: 'project', topic: 'rocm-llama-cpp', title: 'gfx1151 tuning', content: 'Unrelated words entirely.' }));
    expect(added.hint).toBe("Topic 'rocm-llama-cpp' is new; did you mean `rocm-llama.cpp` (3 entries)? If so, re-file this entry with kb_update (topic).");
    expect(await inMine(() => run('kb_add', { type: 'project', topic: 'rocm-llama.cpp', title: 'four', content: 'Other words again.' })))
      .not.toHaveProperty('hint');
  });
});
