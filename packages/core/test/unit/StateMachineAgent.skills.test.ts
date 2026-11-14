import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory.js';
import StateMachineAgent, { type AgentState } from '../../src/agents/StateMachineAgent.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import { writeSkill } from '../../src/plugins/builtin/knowledge-base/skills-store.js';
import { configureKnowledgeBase, openKnowledgeBase, resolveKnowledgeConfig, setKnowledgeStoreForTests } from '../../src/services/knowledge/index.js';
import type { StateGraphConfig } from '../../src/types/state-machine.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

const scope = { projectId: 'workflow-skills', taskId: 'workflow-skills:default' };
let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(tmpdir(), 'state-skills-'));
  configureKnowledgeBase(resolveKnowledgeConfig({}, {})); setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
  await writeSkill((await openKnowledgeBase()).kb!, { name: 'validate-workflow', summary: 'Check a state graph.', when: 'When validating workflow contracts.',
    keywords: ['workflow'], body: 'Check the declared harness outputs before submitting.', scope: 'project', scopeId: scope.projectId });
});
afterEach(async () => { setKnowledgeStoreForTests(null); await fs.rm(dir, { recursive: true, force: true }); });

class Executor extends BaseLLMExecutor {
  seen: string[] = [];
  offered: string[][] = [];
  async execute(_prompt: string) {
    this.seen.push(this.getSystemPrompt() ?? '');
    this.offered.push(this.listTools().map((t) => t.name));
    const submit = this.listTools().find((t) => t.name.startsWith('submit_') || t.name === 'done');
    if (submit) await submit.executor({});
    return { content: 'done' };
  }
}

it.each(['SimpleTask', 'Operation', 'Decision'])('injects into a restricted %s created by the factory without granting knowledge tools', async (type) => {
  const executor = new Executor(); const emit = vi.fn();
  const state = type === 'Operation'
    ? { type, name: 'work', description: 'validate', prompt: '/skill validate-workflow', abilities: [], requiredParams: [], requiredTransition: 'submit_work', targetState: 'end' }
    : { type, name: 'work', description: 'validate', mode: 'manual', decisionPrompt: '/skill validate-workflow', prompt: '/skill validate-workflow', abilities: [], transitions: [{ name: 'done', target: 'end', description: 'Done' }] };
  const config = { name: 'skills', version: '1', initialState: 'work', maxIterations: 2, states: [state, { type: 'End', name: 'end' }] } as StateGraphConfig;
  const agent = new StateBasedAgentFactory().createAgent(config, { executor, workingDirectory: dir, workspaceScope: scope, instrumentation: { emit } });
  const compact = vi.spyOn(agent as any, 'maybeCompactBeforeSend').mockImplementation(async () => {
    expect(executor.getSystemPrompt()).toContain('Check the declared harness outputs before submitting.');
  });
  await agent.execute();
  expect(compact).toHaveBeenCalledTimes(1);
  expect(executor.seen).toHaveLength(1);
  expect(executor.seen[0]).toContain('Check the declared harness outputs before submitting.');
  expect(executor.offered[0].some((n) => n.startsWith('kb_') || n.startsWith('skill_'))).toBe(false);
  expect(emit.mock.calls.filter(([e]) => e.type === 'executor_notice' && e.data.kind === 'skill_applied')).toHaveLength(1);
});

it('covers a state with no tools and isolates another project', async () => {
  for (const visible of [scope, { projectId: 'other', taskId: 'other:default' }]) {
    const executor = new Executor();
    const states: AgentState[] = [
      { name: 'work', description: 'validate', type: 'llm', prompt: '/skill validate-workflow', tools: [], transitions: [{ name: 'done', target: 'end', visibleToLLM: false, condition: async () => true }] },
      { name: 'end', description: 'finished', type: 'auto', tools: [], transitions: [] },
    ];
    const agent = new StateMachineAgent(states, 'work', 2, [], executor, 'skills'); agent.setWorkingDirectory(dir); agent.setWorkspaceScope(visible);
    await agent.execute();
    expect(executor.offered[0]).toEqual([]);
    expect(executor.seen[0].includes('Applied skill:')).toBe(visible.projectId === scope.projectId);
  }
});
