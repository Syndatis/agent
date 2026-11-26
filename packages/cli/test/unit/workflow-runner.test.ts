import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { StateBasedAgentFactory } from '@syndatis-agent/core/agents';
import { WorkflowMemoryStore, WorkflowService } from '@syndatis-agent/core/services';
import type { StateGraphConfig } from '@syndatis-agent/core/types/state-machine';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkflowRunner, isRegistryWorkflowId, persistentMemoryKey } from '../../src/lib/workflow-runner';

const config = (name: string, extra: Partial<StateGraphConfig> = {}) =>
  ({ name, version: '1', initialState: 'start', states: [], ...extra }) as unknown as StateGraphConfig;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('finding a workflow', () => {
  it('tells a registry id from a path', () => {
    expect(isRegistryWorkflowId('adversarial-review')).toBe(true);
    expect(isRegistryWorkflowId('./my.json')).toBe(false);
    expect(isRegistryWorkflowId('my.json')).toBe(false);
    expect(isRegistryWorkflowId('dir\\x')).toBe(false);
  });

  it('finds a registry id, a file under workflows/, a path from the current directory, and a name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'syndatis-cli-workflows-'));
    try {
      writeFileSync(join(dir, 'local.json'), JSON.stringify(config('Local One')));
      const loose = join(dir, 'loose.json');
      writeFileSync(loose, JSON.stringify(config('Loose One')));
      vi.spyOn(WorkflowService, 'getWorkflow').mockImplementation(async (id: string) => (id === 'review' ? config('Review') : null));
      vi.spyOn(WorkflowService, 'listWorkflows').mockResolvedValue([{ id: 'review', config: config('Code Review') }] as never);
      const runner = new WorkflowRunner({ workflowsDir: dir });

      await expect(runner.resolveWorkflow('review')).resolves.toMatchObject({ id: 'review', config: { name: 'Review' } });
      await expect(runner.resolveWorkflow('local.json')).resolves.toMatchObject({ path: join(dir, 'local.json'), config: { name: 'Local One' } });
      // A path the prompts could read is one the run can read too.
      await expect(runner.resolveWorkflow(loose)).resolves.toMatchObject({ path: loose, config: { name: 'Loose One' } });
      await expect(runner.resolveWorkflow('Code Review')).resolves.toMatchObject({ id: 'review' });
      await expect(runner.resolveWorkflow('nothing')).rejects.toThrow(/Workflow not found: 'nothing'.\nAvailable workflows:\n {2}- Code Review \(review\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('persistent memory', () => {
  const memory = { scope: 'workflow' as const };

  it('keys memory by the registry id, copying what was stored under the name once', async () => {
    // The key a name gives, however this build of core spells it.
    const byName = WorkflowMemoryStore.computeKey('Coding Council', memory)!;
    const stored: Record<string, Record<string, string>> = { [byName]: { finding: 'x' } };
    vi.spyOn(WorkflowMemoryStore, 'load').mockImplementation(async (key: string) => stored[key] ?? {});
    const save = vi.spyOn(WorkflowMemoryStore, 'save').mockImplementation(async (key: string, obj: Record<string, string>) => {
      stored[key] = obj;
    });

    const workflow = { id: 'coding-council', config: config('Coding Council', { persistentMemory: memory }) };
    await expect(persistentMemoryKey(workflow, undefined)).resolves.toBe('coding-council');
    expect(stored['coding-council']).toEqual({ finding: 'x' });
    // Once: memory under the id is left alone from then on.
    stored['coding-council'] = { finding: 'newer' };
    await persistentMemoryKey(workflow, undefined);
    expect(save).toHaveBeenCalledTimes(1);
    expect(stored['coding-council']).toEqual({ finding: 'newer' });
  });

  it('keys a workflow read from a file by its own id or file name, as the server does, and has no key without persistent memory', async () => {
    const load = vi.spyOn(WorkflowMemoryStore, 'load').mockResolvedValue({});
    vi.spyOn(WorkflowMemoryStore, 'save').mockResolvedValue();
    await expect(persistentMemoryKey({ path: '/work/w.json', config: config('Mine', { persistentMemory: memory }) }, undefined)).resolves.toBe('w');
    await expect(persistentMemoryKey({ path: '/work/w.json', config: { ...config('Mine', { persistentMemory: memory }), id: 'mine-id' } as StateGraphConfig }, undefined)).resolves.toBe('mine-id');
    load.mockClear();
    await expect(persistentMemoryKey({ id: 'mine', config: config('Mine') }, undefined)).resolves.toBeUndefined();
    expect(load).not.toHaveBeenCalled();
  });
});

describe('running a workflow', () => {
  it('gives the agent the connection it runs on, so parallel loops can size their pool', async () => {
    const createAgent = vi.spyOn(StateBasedAgentFactory.prototype, 'createAgent').mockReturnValue({
      execute: async () => ({ content: '{"answer":1}' }),
    } as never);
    const connection = { id: 'local', name: 'Local', provider: 'openai-compatible', model: 'm', maxParallel: 4 };
    const result = await new WorkflowRunner().runWorkflow({ id: 'w', config: config('W') }, {} as never, {}, undefined, {
      connection: connection as never,
    });
    expect(result).toMatchObject({ success: true, outputParams: { answer: 1 } });
    expect(createAgent.mock.calls[0][1]).toMatchObject({ defaultConnection: connection });
  });
});
