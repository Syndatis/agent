/**
 * The user's standing rules: a store apart from the knowledge base and
 * AGENTS.md, four tools over it, and a system-prompt block that goes ahead
 * of AGENTS.md.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response } from '../../src/classes/LLMExecutor.js';
import { runWithSessionContext } from '../../src/lib/session-context.js';
import { appendProjectContext } from '../../src/plugins/builtin/project-notes/index.js';
import { createRulesTools } from '../../src/plugins/builtin/rules/index.js';
import { appendBuiltinGuidance } from '../../src/services/builtin-guidance.js';
import { CONNECTION_GUIDANCE_TAG } from '../../src/services/connection-guidance.js';
import { appendRules, getRulesStore, renderRules, RulesStore, setRulesStore } from '../../src/services/rules.js';
import { STORAGE_GUIDANCE_TAG } from '../../src/services/storage-guidance.js';
import { runWithWorkspaceScope, setWorkspaceRegistry, WorkspaceRegistry } from '../../src/services/workspace/index.js';

let dir: string;
let file: string;
let registry: WorkspaceRegistry;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rules-'));
  file = join(dir, 'rules.json');
  setRulesStore(new RulesStore(file));
  registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
  registry.ensureDefaults();
  registry.createProject({ name: 'llama.cpp' });
  registry.createProject({ name: 'Demo Kernels' });
  setWorkspaceRegistry(registry);
});
afterEach(() => {
  setRulesStore(null);
  setWorkspaceRegistry(null);
  rmSync(dir, { recursive: true, force: true });
});

const tools = () => new Map(createRulesTools({ write: true }).map((t) => [t.name, t]));
const call = async (name: string, args: Record<string, unknown> = {}) =>
  JSON.parse((await tools().get(name)!.executor(args)) as string);

describe('the store', () => {
  test('adds with an id from the text, modifies and removes by id, keeps scopes apart', () => {
    const store = getRulesStore();
    const { rule, created } = store.set({ scope: 'global' }, { text: 'Never put scripts in /tmp; use .claude/.' });
    expect(created).toBe(true);
    expect(rule.id).toBe('never-put-scripts-in-tmp-use');
    store.set({ scope: 'project', projectId: 'llama-cpp' }, { text: 'Build with -DGGML_HIP=ON.' });

    const modified = store.set({ scope: 'global' }, { id: rule.id, text: 'Never put scripts in /tmp.' });
    expect(modified.created).toBe(false);
    expect(store.list({ scope: 'global' }).map((r) => r.text)).toEqual(['Never put scripts in /tmp.']);
    expect(store.list({ scope: 'project', projectId: 'llama-cpp' })).toHaveLength(1);
    expect(store.list({ scope: 'project', projectId: 'demo-kernels' })).toEqual([]);

    expect(store.remove({ scope: 'global' }, rule.id)?.id).toBe(rule.id);
    expect(store.list({ scope: 'global' })).toEqual([]);
    expect(store.remove({ scope: 'global' }, rule.id)).toBeUndefined();
  });

  test('a taken id gets a suffix; a named new id is kept', () => {
    const store = getRulesStore();
    store.set({ scope: 'global' }, { text: 'Ask first.' });
    expect(store.set({ scope: 'global' }, { text: 'Ask first.' }).rule.id).toBe('ask-first-2');
    expect(store.set({ scope: 'global' }, { id: 'No PRs', text: 'Never open a PR unasked.' }).rule.id).toBe('no-prs');
  });

  test('a hand edit is read at the next use; a broken file reads empty and refuses writes', () => {
    const store = getRulesStore();
    store.set({ scope: 'global' }, { text: 'One.' });
    const data = JSON.parse(readFileSync(file, 'utf8'));
    data.global.push({ id: 'two', text: 'Two, by hand.', createdAt: '', updatedAt: '' });
    writeFileSync(file, JSON.stringify(data, null, 2) + '\n\n');
    expect(store.list({ scope: 'global' }).map((r) => r.id)).toEqual(['one', 'two']);

    writeFileSync(file, '{ not json');
    expect(store.list({ scope: 'global' })).toEqual([]);
    expect(() => store.set({ scope: 'global' }, { text: 'Three.' })).toThrow(/is not valid JSON/);
    expect(readFileSync(file, 'utf8')).toBe('{ not json');
  });

  test('a project id that names an Object.prototype member is an ordinary project', () => {
    const store = getRulesStore();
    expect(store.list({ scope: 'project', projectId: 'constructor' })).toEqual([]);
    store.set({ scope: 'global' }, { text: 'Global one.' });
    store.set({ scope: 'project', projectId: 'constructor' }, { text: 'Build it.' });
    expect(store.list({ scope: 'project', projectId: 'constructor' }).map((r) => r.id)).toEqual(['build-it']);
    expect(store.list({ scope: 'project', projectId: 'toString' })).toEqual([]);
    expect(renderRules('constructor', store)).toContain('Global one.');
    expect(store.removeProject('hasOwnProperty')).toBe(0);
    expect(store.removeProject('constructor')).toBe(1);
  });

  test("a deleted project's rules go with it", () => {
    const store = getRulesStore();
    store.set({ scope: 'project', projectId: 'llama-cpp' }, { text: 'A.' });
    store.set({ scope: 'project', projectId: 'llama-cpp' }, { text: 'B.' });
    expect(store.removeProject('llama-cpp')).toBe(2);
    expect(store.projectsWithRules()).toEqual([]);
    expect(store.removeProject('llama-cpp')).toBe(0);
  });
});

describe('the prompt block', () => {
  test('global rules, then the project\'s by name; nothing when there are none', () => {
    expect(renderRules('llama-cpp')).toBe('');
    const store = getRulesStore();
    store.set({ scope: 'global' }, { id: 'tmp', text: 'No scripts in /tmp.' });
    store.set({ scope: 'project', projectId: 'llama-cpp' }, { id: 'hip', text: 'Build with HIP.\nAnd Vulkan.' });
    store.set({ scope: 'project', projectId: 'demo-kernels' }, { id: 'other', text: 'Not here.' });
    const block = renderRules('llama-cpp');
    expect(block).toContain(
      '<user-rules>\nGlobal rules (every session):\n- [tmp] No scripts in /tmp.\n\n' +
        'Rules for the project "llama.cpp" (every session in it):\n- [hip] Build with HIP.\n  And Vulkan.\n</user-rules>',
    );
    expect(block).toContain('take precedence over AGENTS.md');
    expect(block).not.toContain('Not here.');
    expect(renderRules(undefined)).not.toContain('[hip]');
  });

  test('rules come before AGENTS.md, and a prompt that has them is not given them twice', () => {
    getRulesStore().set({ scope: 'global' }, { id: 'tmp', text: 'No scripts in /tmp.' });
    const project = mkdtempSync(join(dir, 'checkout-'));
    writeFileSync(join(project, 'AGENTS.md'), '- use pnpm\n');
    const withRules = appendRules('BASE', 'llama-cpp');
    const prompt = appendProjectContext(withRules.prompt, project).prompt;
    expect(prompt.indexOf('[tmp] No scripts')).toBeGreaterThan(prompt.indexOf('BASE'));
    expect(prompt.indexOf('[tmp] No scripts')).toBeLessThan(prompt.indexOf('<project-guidance source="AGENTS.md">'));
    expect(appendRules(prompt, 'llama-cpp')).toEqual({ prompt, hasRules: true });
    expect(appendRules('BASE', 'llama-cpp', new RulesStore(join(dir, 'none.json')))).toEqual({ prompt: 'BASE', hasRules: false });
  });
});

describe('the tools', () => {
  test('global_rule_set adds, modifies and removes; global_rules_list lists', async () => {
    const added = await runWithSessionContext({ sessionId: 'sess_1', kind: 'chat' }, () =>
      call('global_rule_set', { text: 'Ask before restarting the server.' }));
    expect(added).toMatchObject({ ok: true, added: { id: 'ask-before-restarting-the-server' } });
    expect(getRulesStore().list({ scope: 'global' })[0].updatedBy).toBe('sess_1');

    const modified = await call('global_rule_set', { id: 'ask-before-restarting-the-server', text: 'Ask before any restart.' });
    expect(modified.modified).toMatchObject({ text: 'Ask before any restart.' });
    expect((await call('global_rules_list')).rules).toEqual([
      expect.objectContaining({ id: 'ask-before-restarting-the-server', text: 'Ask before any restart.' }),
    ]);

    expect(await call('global_rule_set', { id: 'ask-before-restarting-the-server', remove: true })).toMatchObject({ ok: true, rules: [] });
    expect(await call('global_rule_set', {})).toMatchObject({ ok: false, error: expect.stringContaining('needs `text`') });
    expect((await call('global_rule_set', { text: 'x'.repeat(2001) })).error).toMatch(/at most 2000 characters/);
  });

  test("project rules default to the session's project, or take one by id or name", async () => {
    const inLlama = { projectId: 'llama-cpp', taskId: 'llama-cpp:default' };
    const added = await runWithWorkspaceScope(inLlama, () => call('project_rule_set', { text: 'Never push to master.' }));
    expect(added).toMatchObject({ ok: true, project: { id: 'llama-cpp', name: 'llama.cpp' }, added: { id: 'never-push-to-master' } });

    expect(await call('project_rule_set', { project: 'Demo Kernels', text: 'Queue the GPU.' })).toMatchObject({
      ok: true, project: { id: 'demo-kernels' },
    });
    const listed = await runWithWorkspaceScope(inLlama, () => call('project_rules_list'));
    expect(listed).toMatchObject({ project: { id: 'llama-cpp' }, rules: [{ id: 'never-push-to-master' }], otherProjectsWithRules: ['demo-kernels'] });

    expect(await call('project_rules_list')).toMatchObject({ ok: false, error: expect.stringContaining('not filed under a project') });
    expect((await call('project_rule_set', { project: 'nope', text: 'x' })).error).toMatch(/No project 'nope'\. Projects: .*llama-cpp \(llama\.cpp\)/);
  });

  test('without write, only the list tools', () => {
    expect(createRulesTools().map((t) => t.name)).toEqual(['global_rules_list', 'project_rules_list']);
  });
});

/** A model that notes its system prompt, then takes the `done` transition. */
class PromptRecorder extends BaseLLMExecutor {
  prompts: string[] = [];
  async execute(): Promise<Response> {
    this.prompts.push(this.getSystemPrompt() ?? '');
    const done = this.tools.find((t) => t.name === 'done');
    if (done) await done.executor({});
    return { content: 'ok' };
  }
}

describe('workflow states', () => {
  const graph = {
    name: 'w',
    version: '1.0.0',
    initialState: 'work',
    maxIterations: 5,
    states: [
      { type: 'SimpleTask' as const, name: 'work', description: '', prompt: 'Work.', abilities: [], transitions: [{ name: 'done', target: 'end' }] },
      { type: 'End' as const, name: 'end', description: '' },
    ],
  };

  test("carry the user's rules, once, after the prompt they were given", async () => {
    getRulesStore().set({ scope: 'global' }, { id: 'tmp', text: 'No scripts in /tmp.' });
    getRulesStore().set({ scope: 'project', projectId: 'llama-cpp' }, { id: 'hip', text: 'Build with HIP.' });
    const executor = new PromptRecorder();
    executor.setSystemPrompt('WORKFLOW BASE');
    const agent = new StateBasedAgentFactory().createAgent(graph, { executor: executor as never, initialParams: {} });
    await runWithWorkspaceScope({ projectId: 'llama-cpp', taskId: 'llama-cpp:default' }, () => agent.execute({}));
    expect(executor.prompts[0]).toMatch(/^WORKFLOW BASE\n\n<user-rules>/);
    expect(executor.prompts[0]).toContain('[tmp] No scripts in /tmp.');
    expect(executor.prompts[0]).toContain('[hip] Build with HIP.');
    expect(executor.prompts[0].split('<user-rules>')).toHaveLength(2);
  });

  test('an executor that already carries them (shared with its chat) is left as it is', async () => {
    getRulesStore().set({ scope: 'global' }, { id: 'tmp', text: 'No scripts in /tmp.' });
    const executor = new PromptRecorder();
    const chatPrompt = appendBuiltinGuidance(appendRules('CHAT', undefined).prompt);
    executor.setSystemPrompt(chatPrompt);
    await new StateBasedAgentFactory().createAgent(graph, { executor: executor as never, initialParams: {} }).execute({});
    expect(executor.prompts[0]).toBe(chatPrompt);
  });

  test('a workflow state gets the shipped rules even when the user has none', async () => {
    const executor = new PromptRecorder();
    executor.setSystemPrompt('WORKFLOW BASE');
    await new StateBasedAgentFactory().createAgent(graph, { executor: executor as never, initialParams: {} }).execute({});
    expect(executor.prompts[0]).toMatch(/^WORKFLOW BASE\n\n<file-storage>/);
    expect(executor.prompts[0].split(STORAGE_GUIDANCE_TAG)).toHaveLength(2);
    expect(executor.prompts[0].split(CONNECTION_GUIDANCE_TAG)).toHaveLength(2);
  });
});
