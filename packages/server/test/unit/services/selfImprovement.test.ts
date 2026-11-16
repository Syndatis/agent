import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';

import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { resolveCodingModel } from '../../../src/services/coding/models.js';
import { improvementFollowUp, improvementStages, validateSelfImprovement, type SelfImprovementRequest } from '../../../src/services/self-improvement.js';
import { SelfImprovementSession, type ImprovementProgress, type ImprovementHost } from '../../../src/sessions/SelfImprovementSession.js';
import { Session } from '../../../src/sessions/Session.js';
import type { SessionMessage, SessionSnapshot, SessionStatus } from '../../../src/sessions/types.js';

const base: SelfImprovementRequest = { mode: 'general', connectionId: 'native', projectId: 'general', taskId: 'general:default' };
const connectionOf = async () => ({ id: 'native', provider: 'openai' } as ConnectionConfig);

test('targeted mode requires goals and every request requires an active native connection', async () => {
  await expect(validateSelfImprovement({ ...base, mode: 'targeted', goals: '  ' }, resolveCodingModel, connectionOf)).rejects.toThrow('requires improvement goals');
  await expect(validateSelfImprovement({ ...base, connectionId: '' }, resolveCodingModel, connectionOf)).rejects.toThrow('native connection');
  await expect(validateSelfImprovement(base, resolveCodingModel, async () => ({ ...await connectionOf(), provider: 'openai-tts' }))).rejects.toThrow('active native');
  await expect(validateSelfImprovement(base, resolveCodingModel, async () => ({ ...await connectionOf(), provider: 'claude-code' }))).rejects.toThrow('active native');
});

test('uses the live resolver normalization and preserves its invalid effort message', async () => {
  const resolve: typeof resolveCodingModel = (provider, model, effort) => resolveCodingModel(provider, model, effort, async () => ({
    models: [{ id: 'gpt-6-astra', name: 'Astra', efforts: ['high', 'xhigh'] }], efforts: ['high', 'xhigh'],
  }));
  const input = { ...base, codex: { model: 'astra', effort: 'xHigh' } };
  expect((await validateSelfImprovement(input, resolve, connectionOf)).codex).toEqual({ model: 'gpt-6-astra', effort: 'xhigh' });
  await expect(validateSelfImprovement({ ...input, codex: { model: 'astra', effort: 'tiny' } }, resolve, connectionOf))
    .rejects.toThrow("gpt-6-astra does not take effort 'tiny'. It takes: high, xhigh.");
});

test.each([
  [{}, ['native', 'native', 'native']],
  [{ claude: {} }, ['native', 'claude-code', 'native']],
  [{ codex: {} }, ['native', 'codex', 'native']],
  [{ claude: {}, codex: {} }, ['native', 'claude-code', 'codex', 'native']],
])('assigns every selected provider exactly one stage and no omitted provider', (selected, expected) => {
  expect(improvementStages({ ...base, ...selected }).map((stage) => stage.executor)).toEqual(expected);
});

class Worker extends Session {
  prompts: string[] = [];
  release?: () => void;
  block = false;
  constructor(id: string) { super(id, 'chat', new SSEStreamInstrumentation()); }
  getSnapshot(): SessionSnapshot {
    return { id: this.id, type: 'chat', status: this.status, createdAt: this.createdAt.toISOString(), updatedAt: this.lastActivityAt.toISOString() };
  }
  async sendMessage(content: string) {
    this.prompts.push(content);
    this.touch('running');
    if (this.block) await new Promise<void>((resolve) => { this.release = resolve; });
    if (this.status === 'running') this.touch('completed');
  }
  interrupt() { this.touch('interrupted'); this.release?.(); this.block = false; }
  async shutdown() { this.interrupt(); }
  lastAssistantText() { return 'Per-item verified report from ' + this.id; }
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'self-improvement-'));
  const store = new ChatHistoryStore(join(dir, 'history.db'));
  await store.initialize();
  const workers = new Map<string, Worker>();
  const calls: string[] = [];
  const create = (kind: string) => {
    calls.push(kind);
    const id = kind + '-' + calls.length;
    workers.set(id, new Worker(id));
    return Promise.resolve(id);
  };
  const host: ImprovementHost = {
    createChatSession: (params) => {
      expect(params.projectDirectory).toBe(dir);
      expect(params.nativePlugins).toContain('project-notes');
      return create('native');
    },
    createCodingSession: (params) => create(params.provider),
    getOrResumeSession: async (id) => workers.get(id) ?? null,
    continueAsChat: vi.fn(async () => {
      const chat = new Worker('chat');
      workers.set('chat', chat);
      return chat;
    }),
  };
  return { dir, store, workers, calls, host, close: async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('the runnable parent actually sends work to every selected provider and persists reports', async () => {
  const f = await fixture();
  try {
    const parent = new SelfImprovementSession('root', { ...base, claude: {}, codex: {} }, f.dir, f.host, f.store);
    await parent.sendMessage('Start');
    expect(f.calls).toEqual(['native', 'claude-code', 'codex', 'native']);
    expect([...f.workers.values()].every((worker) => worker.prompts.length === 1)).toBe(true);
    expect(parent.status).toBe('completed');
    expect(parent.lastAssistantText()).toContain('report');
    const saved = await f.store.getHistory('root');
    expect((saved.externalState?.progress as ImprovementProgress).reports).toHaveLength(4);
    expect(await f.store.isSelfImprovement('root')).toBe(true);
    expect([...f.workers.values()][2].prompts[0]).toContain('Claude implementation');
    await parent.shutdown();
    expect((await f.store.getHistory('root')).activityStatus).toBe('completed');
  } finally { await f.close(); }
});

test('pause and rehydrate continue the saved stage, preserving completed stage assignments', async () => {
  const f = await fixture();
  try {
    const create = f.host.createCodingSession;
    f.host.createCodingSession = async (params) => {
      const id = await create(params); f.workers.get(id)!.block = true; return id;
    };
    const config = { ...base, codex: {} };
    const parent = new SelfImprovementSession('root', config, f.dir, f.host, f.store);
    const run = parent.sendMessage('Start');
    await vi.waitFor(() => expect(f.workers.get('codex-2')?.release).toBeTypeOf('function'));
    parent.interrupt();
    await run;
    expect(parent.status).toBe('interrupted');
    const saved = await f.store.getHistory('root');
    const resumed = new SelfImprovementSession('root', config, f.dir, f.host, f.store, {
      progress: saved.externalState!.progress as ImprovementProgress,
      messages: saved.messages as unknown as SessionMessage[], status: saved.activityStatus as SessionStatus,
      createdAt: saved.createdAt, events: await f.store.readEventTail('root', 100),
    });
    await resumed.sendMessage('Continue');
    expect(f.calls).toEqual(['native', 'codex', 'native']);
    expect(f.workers.get('native-1')!.prompts).toHaveLength(1);
    expect(f.workers.get('codex-2')!.prompts).toHaveLength(2);
    expect(resumed.status).toBe('completed');
    const events = await f.store.readEventTail('root', 100);
    const started = events.filter(({ event }) => event.type === 'subagent_started').map(({ event }) => (event.data as { runId: string }).runId);
    const finished = events.filter(({ event }) => event.type === 'subagent_finished').map(({ event }) => (event.data as { runId: string }).runId);
    expect(new Set(started).size).toBe(started.length);
    expect(finished).toEqual(started);
  } finally { await f.close(); }
});

test('a finished run spoken to becomes a chat that answers, instead of ending at once', async () => {
  // "Describe improvements" sent to a finished run went running -> completed
  // in 40 ms with nothing said (2026-11-09).
  const f = await fixture();
  try {
    const parent = new SelfImprovementSession('root', base, f.dir, f.host, f.store);
    await parent.sendMessage('Start');
    expect(parent.isFinished()).toBe(true);
    const stagesRun = f.calls.length;

    await Promise.all([parent.sendMessage('Describe the improvements'), parent.sendMessage('And the risks?')]);

    expect(f.host.continueAsChat).toHaveBeenCalledTimes(1);
    expect(f.workers.get('chat')!.prompts).toEqual(['Describe the improvements', 'And the risks?']);
    expect(f.calls).toHaveLength(stagesRun);
  } finally { await f.close(); }
});

test('the chat a run becomes starts from its goals and stage reports, and opens as a chat', async () => {
  const f = await fixture();
  try {
    const request = { ...base, mode: 'targeted' as const, goals: 'Faster startup', claude: {} };
    const follow = improvementFollowUp(request, f.dir, [
      { stage: 'plan', sessionId: 's1', report: 'Plan: 3 items' },
      { stage: 'claude', sessionId: 's2', report: 'Did 2 of 3', error: 'Stage did not complete.' },
    ]);
    expect(follow.agentConfig).toMatchObject({ connectionId: 'native', projectDirectory: f.dir, selfImprovementRun: request });
    expect(follow.agentConfig).not.toHaveProperty('selfImprovement');
    expect(follow.agentConfig.nativePlugins).toEqual(expect.arrayContaining(['shell-exec', 'subagents']));
    expect(follow.executorMessages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(follow.executorMessages[0].content).toContain('Goals: Faster startup');
    expect(follow.executorMessages[1].content).toContain('## claude (session s2) FAILED: Stage did not complete.');
    expect(follow.executorMessages[1].content).toContain('Plan: 3 items');

    const parent = new SelfImprovementSession('root', base, f.dir, f.host, f.store);
    await parent.sendMessage('Start');
    await parent.shutdown();
    const before = await f.store.readEventTail('root', 1000);
    expect(await f.store.convertToChat('root', { agentConfig: follow.agentConfig, executorMessages: follow.executorMessages, modelName: 'm', endpoint: null })).toBe(1);
    expect(await f.store.isSelfImprovement('root')).toBe(false);
    const saved = await f.store.getHistory('root');
    expect(saved.agentConfig).toMatchObject({ connectionId: 'native', selfImprovementRun: request });
    expect(saved.executorMessages).toEqual(follow.executorMessages);
    expect(await f.store.readEventTail('root', 1000)).toEqual(before);
  } finally { await f.close(); }
});
