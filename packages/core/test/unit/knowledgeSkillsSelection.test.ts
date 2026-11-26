import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { appendKnowledgeContext, createKnowledgeBasePlugin } from '../../src/plugins/builtin/knowledge-base/index.js';
import { runWithSkillContext, SkillContext } from '../../src/plugins/builtin/knowledge-base/skills-context.js';
import { SkillFiles } from '../../src/plugins/builtin/knowledge-base/skills-files.js';
import { renderSkillCatalogue, selectSkills, skillCatalogue, SKILL_DECISION_CACHE_SIZE, SKILL_MIN_RELEVANCE, SKILL_SEARCH_LIMIT } from '../../src/plugins/builtin/knowledge-base/skills-selection.js';
import { readSkillFiles, writeSkill, type SkillInput } from '../../src/plugins/builtin/knowledge-base/skills-store.js';
import { closeKnowledgeBase, configureKnowledgeBase, getReadyKnowledgeBase, openKnowledgeBase, resolveKnowledgeConfig, setKnowledgeStoreForTests } from '../../src/services/knowledge/index.js';
import { SKILL_LIMITS } from '../../src/services/knowledge/skill-format.js';
import { runWithWorkspaceScope } from '../../src/services/workspace/scope-context.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

const a = { projectId: 'a', taskId: 'a:one' };
const b = { projectId: 'b', taskId: 'b:one' };
const input: SkillInput = { name: 'profile-gpu', summary: 'Profile GPU kernels.', when: 'When measuring GPU kernel bottlenecks.',
  keywords: ['profiling', 'gpu'], body: 'Read the profiler summary and attribute the bottleneck before changing code.', scope: 'project', scopeId: 'a' };
let store: InMemoryKnowledgeStore;
let dir: string;
const contexts: SkillContext[] = [];
beforeEach(async () => {
  configureKnowledgeBase(resolveKnowledgeConfig({}, process.env)); store = new InMemoryKnowledgeStore(); setKnowledgeStoreForTests(store);
  dir = await fs.mkdtemp(path.join(tmpdir(), 'skills-'));
});
afterEach(async () => { await Promise.all(contexts.splice(0).map((c) => c.dispose())); await closeKnowledgeBase(); setKnowledgeStoreForTests(null); await fs.rm(dir, { recursive: true, force: true }); });
async function base() { return (await openKnowledgeBase()).kb!; }
function context() { const c = new SkillContext(); contexts.push(c); return c; }
function scores(values: Record<string, number>) {
  return vi.spyOn(store, 'findSimilar').mockImplementation(async () => [...store.objects.values()].filter((o) => Object.hasOwn(values, o.id))
    .map((o) => ({ ...o, properties: { ...o.properties, _similarity_score: 607.15 * (1 - values[o.id]) } })));
}

describe('skill selection and prompt context', () => {
  it('pins the measured floor: .71 negative CSS/no-profile case excluded; .72 mobile-procedure case included; .70 tiny PR is missed', async () => {
    expect(SKILL_MIN_RELEVANCE).toBe(.72);
    expect(SKILL_DECISION_CACHE_SIZE).toBe(128); expect(SKILL_SEARCH_LIMIT).toBe(50);
    const kb = await base(); const s = await writeSkill(kb, input);
    const cat = await skillCatalogue(kb, a);
    for (const [score, count] of [[.7, 0], [.71, 0], [.72, 1]] as const) {
      const spy = scores({ [s.id]: score });
      expect((await selectSkills(kb, 'GPU profiling work', cat, a)).skills).toHaveLength(count);
      spy.mockRestore();
    }
  });
  it('uses applicability and visible scope, never the system prompt, and spends no search or model calls on unrelated input', async () => {
    const kb = await base(); const s = await writeSkill(kb, input); const semantic = scores({ [s.id]: .9 });
    const c = context(); const notice = vi.fn(); const options = { workingDirectory: dir, visibleTo: a, notice };
    const unrelated = await c.prepare('What time is it?', options);
    expect(unrelated).toContain('Available skills'); expect(unrelated).not.toContain('Applied skill:'); expect(semantic).not.toHaveBeenCalled();
    expect(appendKnowledgeContext('System mentions GPU profiling', a, { protocol: false, skills: unrelated }).prompt).not.toContain(input.body);
    expect(await c.prepare('GPU profiling', options)).toContain(input.body);
    expect(semantic).toHaveBeenCalledTimes(1); expect(notice).toHaveBeenCalledTimes(1);
    const other = context(); expect(await other.prepare('GPU profiling', { visibleTo: b })).toBe(''); expect(semantic).toHaveBeenCalledTimes(1);
  });
  it('explicit slash and natural-name invocation win below the floor, resolve narrower scopes, and do not search', async () => {
    const kb = await base(); await writeSkill(kb, { ...input, scope: 'global', scopeId: undefined });
    const own = await writeSkill(kb, input); const semantic = scores({}); const cat = await skillCatalogue(kb, a);
    for (const prompt of ['/skill profile-gpu', 'Use the profile-gpu procedure.', 'Please apply profile gpu.']) {
      expect((await selectSkills(kb, prompt, cat, a)).skills.map((s) => s.id)).toEqual([own.id]);
    }
    expect(semantic).not.toHaveBeenCalled();
    expect((await selectSkills(kb, 'not-profile-gpux', cat, a)).skills).toEqual([]);
  });
  it('caches decisions and catalogue reads, injects bodies once, and emits one application notice per version', async () => {
    const kb = await base(); const s = await writeSkill(kb, input); const semantic = scores({ [s.id]: .9 });
    const c = context(); const notice = vi.fn(); const options = { workingDirectory: dir, visibleTo: a, notice };
    const first = await c.prepare('GPU profiling', options); const reads = store.calls.getObject;
    const again = await c.prepareTurn('GPU profiling', options);
    expect(again.section).toBe(first);
    expect(again.delta).toBe(''); expect(semantic).toHaveBeenCalledTimes(1); expect(store.calls.getObject).toBe(reads);
    expect(notice).toHaveBeenCalledTimes(1); expect(first.split(input.body)).toHaveLength(2);
    const one = appendKnowledgeContext('System', a, { protocol: false, skills: first }).prompt;
    expect(appendKnowledgeContext(one, a, { protocol: false, skills: first }).prompt).toBe(one);
    await writeSkill(kb, { ...input, body: 'New procedure' }, { id: s.id, visibleTo: a, reason: 'Corrected' });
    expect(await c.prepare('/skill profile-gpu', options)).toContain('New procedure');
    expect(c.section).not.toContain(input.body); expect(notice).toHaveBeenCalledTimes(2);
  });
  it('caps full bodies and catalogue, ranks explicit choices first and names deferred explicit invocations', async () => {
    const kb = await base();
    for (let i = 0; i < 12; i++) await writeSkill(kb, { ...input, name: `procedure-${i}`, body: String(i).padEnd(12_000, 'x'), summary: 's'.repeat(160), when: 'w'.repeat(240) });
    const cat = await skillCatalogue(kb, a); const catalogue = renderSkillCatalogue(cat.skills);
    expect(catalogue.length).toBeLessThanOrEqual(3_000); expect(catalogue).toContain('more skills');
    const c = context(); const notice = vi.fn();
    const section = await c.prepare('/skill procedure-0 and procedure-1 and procedure-2', { visibleTo: a, workingDirectory: dir, notice });
    expect(section.length).toBeLessThanOrEqual(SKILL_LIMITS.catalogue + SKILL_LIMITS.section + 2);
    expect(section.match(/## Applied skill:/g)).toHaveLength(2);
    expect(section).toContain('0'.padEnd(12_000, 'x'));
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('Skill limit'));
  });
  it('does not start a cold engine or wait for an opening one, and applies skills once it is ready', async () => {
    const c = context();
    expect(await c.prepare('/skill profile-gpu', { visibleTo: a })).toBe('');
    expect(store.calls).toEqual({});
    expect(getReadyKnowledgeBase()).toBeNull();

    const listTypes = store.listObjectTypes.bind(store);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const starting = vi.spyOn(store, 'listObjectTypes').mockImplementation(async () => { await gate; return listTypes(); });
    const opening = openKnowledgeBase();
    try {
      const pending = Symbol('waiting on startup');
      expect(await Promise.race([
        c.prepare('/skill profile-gpu', { visibleTo: a }),
        new Promise<symbol>((resolve) => setImmediate(() => resolve(pending))),
      ])).toBe('');
      expect(starting).toHaveBeenCalledTimes(1);
      expect(getReadyKnowledgeBase()).toBeNull();
    } finally { release(); await opening; starting.mockRestore(); }

    const kb = (await opening).kb!;
    expect(getReadyKnowledgeBase()).toBe(kb);
    await writeSkill(kb, input);
    expect(await c.prepare('/skill profile-gpu', { visibleTo: a })).toContain(input.body);
    await closeKnowledgeBase();
    expect(getReadyKnowledgeBase()).toBeNull();
    expect(await c.prepare('/skill profile-gpu', { visibleTo: a })).toBe('');
  });
  it('does not retry an unavailable engine, or search an empty ready base', async () => {
    const c = context();
    const starting = vi.spyOn(store, 'listObjectTypes').mockRejectedValue(new Error('engine missing'));
    expect((await openKnowledgeBase()).error).toContain('engine missing');
    expect(await c.prepare('GPU profiling', { visibleTo: a })).toBe('');
    expect(await c.prepare('GPU profiling', { visibleTo: a })).toBe('');
    expect(starting).toHaveBeenCalledTimes(1);
    expect(getReadyKnowledgeBase()).toBeNull();
    starting.mockRestore();

    setKnowledgeStoreForTests(store);
    await base();
    expect(await c.prepare('GPU profiling', { visibleTo: a })).toBe('');
    const reads = store.calls.findObjects;
    expect(await c.prepare('GPU profiling', { visibleTo: a })).toBe('');
    expect(store.calls.findObjects).toBe(reads);
    expect(store.calls.findSimilar ?? 0).toBe(0);
    configureKnowledgeBase(resolveKnowledgeConfig({ skillsEnabled: false }, process.env));
    expect(getReadyKnowledgeBase()).toBeNull();
  });
  it('is empty and free of store calls when disabled; unavailable storage silently contributes nothing', async () => {
    const c = context(); const open = vi.fn().mockResolvedValue({ error: 'unavailable' });
    expect(await c.prepare('hello', {}, open)).toBe(''); expect(open).toHaveBeenCalledTimes(1);
    configureKnowledgeBase(resolveKnowledgeConfig({ skillsEnabled: false }, process.env));
    expect(await c.prepare('GPU profiling', {}, open)).toBe(''); expect(open).toHaveBeenCalledTimes(1);
    expect(appendKnowledgeContext('base', a, { protocol: false, skills: 'unwanted' }).prompt).toBe('base');
    expect(appendKnowledgeContext('base\n\n<knowledge-skills>stale</knowledge-skills>', a, { protocol: false, skills: '' }).prompt).toBe('base');
  });
  it('does not treat keyword fallback as calibrated relevance, while explicit use still works', async () => {
    const kb = await base(); await writeSkill(kb, input); store.similarityBroken = true;
    const c = context(); expect(await c.prepare('GPU profiling', { visibleTo: a })).not.toContain(input.body);
    expect(await c.prepare('/skill profile-gpu', { visibleTo: a })).toContain(input.body);
  });
});

describe('skill files', () => {
  const files = [{ path: 'scripts/check.py', text: 'print("checked")\n' }];
  it('materializes exact text privately without executing, separates collisions, removes retired versions and disposes only owned files', async () => {
    const kb = await base(); const first = await writeSkill(kb, { ...input, files });
    const c = context(); const notice = vi.fn(); const options = { visibleTo: a, workingDirectory: dir, notice };
    await c.prepare('/skill profile-gpu', options);
    const materialized = (await fs.readdir(path.join(dir, '.synagent/skills')))[0];
    const root = path.join(dir, '.synagent/skills', materialized); const target = path.join(root, first.id, files[0].path);
    expect(await fs.readFile(target, 'utf8')).toBe(files[0].text); expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(target))).mode & 0o777).toBe(0o700); expect(c.section).toContain(path.join(root, first.id));
    const sibling = await writeSkill(kb, { ...input, name: 'inspect-gpu', files: [{ ...files[0], text: 'print("sibling")\n' }] });
    await c.prepare('/skill inspect-gpu', options);
    expect(await fs.readFile(path.join(root, sibling.id, files[0].path), 'utf8')).toContain('sibling');
    expect(await fs.readFile(target, 'utf8')).toBe(files[0].text);
    await kb.retire(sibling.id, 'finished');
    const second = await writeSkill(kb, { ...input, files: [{ ...files[0], text: 'print("updated")\n' }] }, { id: first.id, visibleTo: a, reason: 'fix' });
    await c.prepare('/skill profile-gpu', options); await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(root, second.id, files[0].path), 'utf8')).toContain('updated');
    await kb.retire(second.id, 'retired'); expect(await c.prepare('continue', options)).toBe('');
    await expect(fs.stat(path.join(root, second.id))).rejects.toMatchObject({ code: 'ENOENT' });
    await c.dispose(); await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('refuses symlink roots and file tampering and never materializes a superseded version', async () => {
    const kb = await base(); const s = await writeSkill(kb, { ...input, files }); const materializer = new SkillFiles();
    const outside = path.join(dir, 'outside'); await fs.mkdir(outside); await fs.symlink(outside, path.join(dir, '.synagent'));
    await expect(materializer.materialize(kb, s, dir, a)).rejects.toThrow('plain directory'); expect(await fs.readdir(outside)).toEqual([]);
    await fs.unlink(path.join(dir, '.synagent'));
    const root = (await materializer.materialize(kb, s, dir, a))!;
    await fs.writeFile(path.join(root, files[0].path), 'modified');
    await expect(materializer.materialize(kb, s, dir, a)).rejects.toThrow('changed');
    await kb.retire(s.id, 'stop'); await expect(materializer.materialize(kb, s, dir, a)).rejects.toThrow('Current skill');
    await materializer.dispose();
  });
  it('explicit tool use pulls a missed skill in, materializes it, emits a notice and obeys the caller scope', async () => {
    const kb = await base(); const s = await writeSkill(kb, { ...input, files }); const c = context(); const notice = vi.fn();
    await c.prepare('No applicable terms', { visibleTo: a, workingDirectory: dir, notice });
    const tool = createKnowledgeBasePlugin().tools.find((t) => t.name === 'skill_use')!;
    const result = await runWithWorkspaceScope(a, () => runWithSkillContext(c, () => tool.executor({ id: s.id })));
    expect(JSON.parse(result as string)).toMatchObject({ ok: true, instruction: expect.stringContaining(input.body), directory: expect.stringContaining(s.id) });
    expect(notice).toHaveBeenCalledTimes(1); expect(await readSkillFiles(kb, s, a)).toEqual(files);
    const other = context(); await other.prepare('hello', { visibleTo: b, workingDirectory: dir });
    expect(JSON.parse(await runWithSkillContext(other, () => tool.executor({ id: s.id })) as string).ok).toBe(false);
  });
});

describe('measured replay and file integrity', () => {
  it('replays the measured calibration matrix through the selector with 12 TP, 0 FP and 1 FN', async () => {
    const fixture = (await import('./fixtures/skillCalibration.json')).default;
    const kb = await base(); const byName: Record<string, string> = {};
    for (const skill of fixture.skills) {
      const stored = await writeSkill(kb, { ...input, ...skill, body: 'Procedure for calibration only.' });
      byName[skill.name] = stored.id;
    }
    const catalogue = await skillCatalogue(kb, a); let tp = 0; let fp = 0; let fn = 0;
    for (const row of fixture.cases) {
      const spy = scores(Object.fromEntries(Object.entries(row.scores).map(([name, score]) => [byName[name], score])));
      const selected = (await selectSkills(kb, row.terms.join('; '), catalogue, a)).skills.map((s) => s.name);
      tp += selected.filter((s) => row.gold.includes(s)).length;
      fp += selected.filter((s) => !row.gold.includes(s)).length;
      fn += row.gold.filter((s) => !selected.includes(s)).length;
      spy.mockRestore();
    }
    expect({ tp, fp, fn }).toEqual({ tp: 12, fp: 0, fn: 1 });
  });
  it('refuses modified stored file text before creating any directory', async () => {
    const kb = await base(); const skill = await writeSkill(kb, { ...input, files: [{ path: 'x.py', text: 'print(1)' }] });
    const file = [...store.objects.values()].find((o) => o.id === skill.files[0].id)!;
    file.properties.content = JSON.stringify({ text: 'print(2)' });
    const materializer = new SkillFiles();
    await expect(materializer.materialize(kb, skill, dir, a)).rejects.toThrow('checksum');
    expect(await fs.readdir(dir)).toEqual([]);
  });
});
