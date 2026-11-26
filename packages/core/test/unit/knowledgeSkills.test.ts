import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createKnowledgeBasePlugin } from '../../src/plugins/builtin/knowledge-base/index.js';
import { listSkills, readSkill, readSkillFiles, validateSkill, writeSkill, type SkillInput } from '../../src/plugins/builtin/knowledge-base/skills-store.js';
import { closeKnowledgeBase, configureKnowledgeBase, openKnowledgeBase, resolveKnowledgeConfig, setKnowledgeStoreForTests } from '../../src/services/knowledge/index.js';
import { SKILL_LIMITS } from '../../src/services/knowledge/skill-format.js';
import { runWithWorkspaceScope } from '../../src/services/workspace/scope-context.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

const a = { projectId: 'a', taskId: 'a:one' };
const b = { projectId: 'b', taskId: 'b:one' };
const input: SkillInput = { name: 'audit-artifacts', summary: 'Audit generated artifacts',
  when: 'When auditing generated files for cleanup', keywords: ['artifacts', 'cleanup'],
  body: 'Inventory the generated files. Keep authored sources. Verify recoverability before removing build products.',
  scope: 'project', scopeId: a.projectId, files: [{ path: 'scripts/List.py', text: 'print("Artifact audit")\n' }] };
let store: InMemoryKnowledgeStore;
beforeEach(() => {
  configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
  store = new InMemoryKnowledgeStore();
  setKnowledgeStoreForTests(store);
});
afterEach(async () => { await closeKnowledgeBase(); setKnowledgeStoreForTests(null); });
async function base() { return (await openKnowledgeBase()).kb!; }
async function call(name: string, args: Record<string, unknown>) {
  const tool = createKnowledgeBasePlugin().tools.find((t) => t.name === name)!;
  const result = await tool.executor(args);
  return JSON.parse(typeof result === 'string' ? result : result.content);
}

describe('skill storage and tools', () => {
  it('uses existing TEXT type values, preserving exact file case, whitespace and empty text', async () => {
    const kb = await base();
    const skill = await writeSkill(kb, { ...input, files: [...input.files!, { path: 'empty.txt', text: '' }] });
    expect((await kb.get(skill.id))?.type).toBe('skill');
    expect([...store.objectTypes.keys()]).toEqual(['KnowledgeEntryV2']);
    expect(store.objectTypes.get('KnowledgeEntryV2')?.properties.find((p) => p.name === 'type')?.data_type).toBe('TEXT');
    expect(await readSkillFiles(kb, skill, a)).toEqual([...input.files!, { path: 'empty.txt', text: '' }]);
    expect(await readSkill(kb, skill.id, a)).toMatchObject({ summary: input.summary, body: input.body });
  });
  it('keeps skills and files out of claims, topics, duplicate candidates and consolidation', async () => {
    const kb = await base();
    await writeSkill(kb, input);
    expect(await kb.query({ visibleTo: a })).toEqual([]);
    expect(await kb.query({ visibleTo: a, includeRecords: true })).toEqual([]);
    expect(await kb.topics({ visibleTo: a })).toEqual([]);
    expect((await kb.findConflictCandidates({ visibleTo: a })).examined).toBe(0);
    expect((await kb.query({ visibleTo: a, type: 'skill' })).length).toBe(1);
    expect((await runWithWorkspaceScope(a, () => call('kb_query', { type: 'skill' }))).entries).toHaveLength(1);
    expect((await runWithWorkspaceScope(a, () => call('kb_add', { type: 'skill', topic: 'skills', title: 'x', content: 'x' }))).error).toContain('skill_add');
  });
  it('enforces all scope visibility and purges parents, files and historical versions with the scope', async () => {
    const kb = await base();
    const global = await writeSkill(kb, { ...input, name: 'portable-audit', scope: 'global', scopeId: undefined });
    const project = await writeSkill(kb, input);
    const task = await writeSkill(kb, { ...input, name: 'task-audit', scope: 'task', scopeId: a.taskId });
    expect((await listSkills(kb, a)).map((s) => s.id).sort()).toEqual([global.id, project.id, task.id].sort());
    expect((await listSkills(kb, b)).map((s) => s.id)).toEqual([global.id]);
    expect((await listSkills(kb)).map((s) => s.id)).toEqual([global.id]);
    await expect(readSkill(kb, project.id, b)).rejects.toThrow('scope');
    await expect(writeSkill(kb, input, { id: project.id, reason: 'wrong scope', visibleTo: b })).rejects.toThrow('scope');
    await writeSkill(kb, { ...input, body: 'Updated procedure' }, { id: project.id, reason: 'tested', visibleTo: a });
    expect((await kb.purgeScopes({ projectIds: [a.projectId], taskIds: [a.taskId] })).deleted).toBe(6);
    expect((await listSkills(kb, a)).map((s) => s.id)).toEqual([global.id]);
    for (const ref of [...project.files, ...task.files]) expect(await kb.get(ref.id)).toBeNull();
  });
  it('supersedes updates, clones effective files, retires use and redirects generic updates', async () => {
    const kb = await base();
    const first = await writeSkill(kb, input);
    const second = await runWithWorkspaceScope(a, () => call('skill_update', { id: first.id, body: 'Corrected instructions.', reason: 'Verified' }));
    expect(second).toMatchObject({ ok: true, version: 2, supersedes: first.id });
    const current = await readSkill(kb, second.id, a);
    expect(current.files[0].id).not.toBe(first.files[0].id);
    expect((await kb.get(first.files[0].id))?.status).toBe('superseded');
    expect(await readSkillFiles(kb, current, a)).toEqual(input.files);
    await expect(readSkillFiles(kb, first, a)).rejects.toThrow('Current skill');
    expect((await runWithWorkspaceScope(a, () => call('kb_update', { id: second.id, content: 'bad', reason: 'bad' }))).error).toContain('skill_update');
    await kb.retire(second.id, 'Obsolete');
    expect(await listSkills(kb, a)).toEqual([]);
    expect(await kb.query({ type: 'skill-file', visibleTo: a })).toEqual([]);
    await expect(readSkillFiles(kb, current, a)).rejects.toThrow('Current skill');
  });
  it('resolves a shared name to the current skill in the narrowest visible scope', async () => {
    const kb = await base();
    const global = await writeSkill(kb, { ...input, scope: 'global', scopeId: undefined });
    const project = await writeSkill(kb, input);
    const task = await writeSkill(kb, { ...input, scope: 'task', scopeId: a.taskId });
    for (const [scope, expected] of [[a, task], [{ ...a, taskId: 'a:two' }, project], [b, global]] as const) {
      const read = await runWithWorkspaceScope(scope, () => call('skill_read', { id: `/${input.name}` }));
      expect(read.skill.id).toBe(expected.id);
    }
    await kb.retire(task.id, 'Finished');
    expect((await runWithWorkspaceScope(a, () => call('skill_read', { id: task.id }))).ok).toBe(false);
    expect((await runWithWorkspaceScope(a, () => call('skill_read', { id: input.name }))).skill.id).toBe(project.id);
  });
  it('defaults to project, requires a scope context, exposes honest read/write abilities and supports listing', async () => {
    const args = { ...input, keywords: input.keywords.join(','), files: JSON.stringify(input.files), scope: undefined, scopeId: undefined };
    expect((await call('skill_add', args)).error).toContain('no project scope');
    const added = await runWithWorkspaceScope(a, () => call('skill_add', args));
    expect(added).toMatchObject({ ok: true, scope: 'project', scopeId: 'a' });
    const listed = await runWithWorkspaceScope(a, () => call('skill_list', { query: 'artifact' }));
    expect(listed.skills).toEqual([expect.objectContaining({ id: added.id, when: input.when })]);
    expect((await runWithWorkspaceScope(a, () => call('skill_list', { query: `/${input.name}` }))).skills).toEqual(listed.skills);
    expect((await runWithWorkspaceScope(b, () => call('skill_read', { id: added.id }))).ok).toBe(false);
    const plugin = createKnowledgeBasePlugin();
    expect(plugin.abilities['knowledge:read']).toEqual(expect.arrayContaining(['skill_list', 'skill_read', 'skill_use']));
    expect(plugin.abilities['knowledge:write']).toEqual(expect.arrayContaining(['skill_add', 'skill_update']));
    expect(plugin.abilities['knowledge:curate']).not.toContain('skill_update');
  });
  it('checks inherited globals and script contents as well as every metadata field before writes', async () => {
    for (const field of ['body', 'summary', 'when', 'evidence', 'keywords', 'files']) {
      const value = field === 'keywords' ? ['/devel/private'] : field === 'files' ? [{ path: 'test.py', text: 'p="/home/private/data"' }] : 'Use /devel/private/data';
      const before = store.calls.upsertObject ?? 0;
      await expect(writeSkill(await base(), { ...input, scope: 'global', scopeId: undefined, [field]: value })).rejects.toThrow('global entry');
      expect(store.calls.upsertObject ?? 0).toBe(before);
    }
    const old = await writeSkill(await base(), { ...input, body: 'Read /devel/private/data' });
    const result = await runWithWorkspaceScope(a, () => call('skill_update', { id: old.id, scope: 'global', reason: 'Reuse' }));
    expect(result.error).toContain('global entry');
    await expect((await base()).get(old.id)).resolves.toMatchObject({ status: 'active' });
  });
  it('rejects duplicate scoped names and malformed text paths, prefixes and binary content', async () => {
    await writeSkill(await base(), input);
    await expect(writeSkill(await base(), input)).rejects.toThrow('exists');
    for (const path of ['../x', '/absolute', 'a/../x', 'a//b', 'a\\b', 'C:/x', 'x\u0000', './x']) {
      expect(() => validateSkill({ ...input, files: [{ path, text: 'hello' }] })).toThrow('path');
    }
    for (const path of ['a', 'A', 'a/b']) expect(() => validateSkill({ ...input, files: [{ path: 'a', text: 'x' }, { path, text: 'y' }] })).toThrow('collision');
    for (const text of ['\u0000', '\ud800']) expect(() => validateSkill({ ...input, files: [{ path: 'x', text }] })).toThrow('text');
  });
  it('pins the product budgets and refuses their boundaries before writing', () => {
    expect(SKILL_LIMITS).toEqual({ body: 12_000, name: 64, summary: 160, when: 240, keywords: 12, keyword: 64,
      files: 16, fileBytes: 32_768, totalBytes: 131_072, catalogue: 3_000, selected: 2, section: 26_000,
      evidence: 2_000, reason: 1_000, path: 240, listPage: 20 });
    expect(() => validateSkill({ ...input, body: 'x'.repeat(SKILL_LIMITS.body) })).not.toThrow();
    for (const key of ['body', 'name', 'summary', 'when'] as const) expect(() => validateSkill({ ...input, [key]: 'x'.repeat(SKILL_LIMITS[key] + 1) })).toThrow(key);
    expect(() => validateSkill({ ...input, keywords: Array(13).fill('test') })).toThrow('keywords');
    expect(() => validateSkill({ ...input, keywords: ['x'.repeat(65)] })).toThrow('keyword');
    expect(() => validateSkill({ ...input, files: Array.from({ length: 17 }, (_, i) => ({ path: `${i}`, text: '' })) })).toThrow('16');
    expect(() => validateSkill({ ...input, files: [{ path: 'x', text: 'ą'.repeat(16_385) }] })).toThrow('32768');
    expect(() => validateSkill({ ...input, files: Array.from({ length: 5 }, (_, i) => ({ path: `${i}`, text: 'x'.repeat(32_768) })) })).toThrow('131072');
    expect(() => validateSkill({ ...input, evidence: 'x'.repeat(2_001) })).toThrow('2000');
    expect(() => validateSkill({ ...input, files: [{ path: 'x'.repeat(241), text: '' }] })).toThrow('240');
  });
  it('switches skills off without opening the store and obeys environment overrides', async () => {
    expect(resolveKnowledgeConfig({ skillsEnabled: false }, {}).skillsEnabled).toBe(false);
    expect(resolveKnowledgeConfig({ skillsEnabled: false }, { SYNDATIS_KB_SKILLS_ENABLED: '1' }).skillsEnabled).toBe(true);
    expect(resolveKnowledgeConfig({}, { SYNDATIS_KB_SKILLS_ENABLED: '0' }).skillsEnabled).toBe(false);
    configureKnowledgeBase(resolveKnowledgeConfig({ skillsEnabled: false }, {}));
    const before = { ...store.calls };
    expect((await call('skill_list', {})).error).toContain('disabled');
    expect(store.calls).toEqual(before);
  });
});

it('serializes same-name filing and removes staged files when publication fails', async () => {
  const kb = await base();
  const results = await Promise.allSettled([writeSkill(kb, input), writeSkill(kb, input)]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const before = store.objects.size;
  const original = store.upsertObject.bind(store);
  store.upsertObject = async (object) => {
    if (object.properties.type === 'skill' && object.properties.title === 'failed-publication') throw new Error('write failure');
    return original(object);
  };
  await expect(writeSkill(kb, { ...input, name: 'failed-publication' })).rejects.toThrow('write failure');
  expect(store.objects.size).toBe(before);
});
