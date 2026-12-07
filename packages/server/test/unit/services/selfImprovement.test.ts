import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';

import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { resolveCodingModel } from '../../../src/services/coding/models.js';
import { improvementFollowUp, improvementStages, improvementWorkers, validateSelfImprovement, type SelfImprovementRequest } from '../../../src/services/self-improvement.js';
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

const connections: Record<string, Partial<ConnectionConfig>> = {
  native: { id: 'native', provider: 'openai' },
  second: { id: 'second', name: 'Second', provider: 'openai-compatible', model: 'local' },
  cc: { id: 'cc', name: 'My Claude', provider: 'claude-code', model: 'opus', reasoningEffort: 'high' },
  cx: { id: 'cx', name: 'My Codex', provider: 'codex' },
  agy: { id: 'agy', name: 'My Antigravity', provider: 'antigravity' },
  mistral: { id: 'mistral', name: 'My Studio', provider: 'mistral-agents' },
  off: { id: 'off', name: 'Switched off', provider: 'openai', active: false },
  tts: { id: 'tts', name: 'Voice', provider: 'openai-tts' },
};
const lookup = async (id: string) => (connections[id] as ConnectionConfig | undefined) ?? null;
/** The resolver as the live catalogue answers: the model and effort pass through. */
const passThrough: typeof resolveCodingModel = async (_provider, model, effort) => ({ ok: true, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });

describe('workers', () => {
  test('a worker may be a native text connection, a Claude Code connection or a Codex connection', async () => {
    const request = await validateSelfImprovement({
      ...base, workers: [{ connectionId: 'second' }, { connectionId: 'cx', model: 'astra', effort: 'xhigh' }],
    }, passThrough, lookup);
    expect(request.workers).toEqual([{ connectionId: 'second' }, { connectionId: 'cx', provider: 'codex', model: 'astra', effort: 'xhigh' }]);
    const stages = improvementStages(request);
    expect(stages.map((stage) => [stage.id, stage.executor, stage.connectionId])).toEqual([
      ['plan', 'native', undefined], ['worker1', 'native', 'second'], ['worker2', 'codex', 'cx'], ['report', 'native', undefined],
    ]);
    expect(stages[2].settings).toEqual({ model: 'astra', effort: 'xhigh' });
  });

  test('a coding worker starts from its connection\'s own model and effort unless the request names others', async () => {
    const seen: Array<[string | undefined, string | undefined]> = [];
    const resolve: typeof resolveCodingModel = async (provider, model, effort) => { seen.push([model, effort]); return passThrough(provider, model, effort); };
    const request = await validateSelfImprovement({ ...base, workers: [{ connectionId: 'cc' }, { connectionId: 'cc', effort: 'low' }] }, resolve, lookup);
    expect(seen).toEqual([['opus', 'high'], ['opus', 'low']]);
    expect(request.workers).toEqual([
      { connectionId: 'cc', provider: 'claude-code', model: 'opus', effort: 'high' },
      { connectionId: 'cc', provider: 'claude-code', model: 'opus', effort: 'low' },
    ]);
  });

  test.each([
    ['an Antigravity connection', 'agy', 'cannot be a self-improvement worker'],
    ['a Mistral Agents connection', 'mistral', 'cannot be a self-improvement worker'],
    ['an inactive connection', 'off', 'inactive'],
    ['a speech connection', 'tts', 'not a text or coding-agent'],
    ['a connection that does not exist', 'gone', 'was not found'],
  ])('refuses %s as a worker', async (_name, connectionId, reason) => {
    await expect(validateSelfImprovement({ ...base, workers: [{ connectionId: 'second' }, { connectionId }] }, passThrough, lookup)).rejects.toThrow(reason);
  });

  test('refuses more than two workers, malformed ones, a model on a native worker and a mix with the legacy settings', async () => {
    await expect(validateSelfImprovement({ ...base, workers: [{ connectionId: 'cc' }, { connectionId: 'cx' }, { connectionId: 'second' }] }, passThrough, lookup)).rejects.toThrow('At most 2');
    await expect(validateSelfImprovement({ ...base, workers: 'cc' }, passThrough, lookup)).rejects.toThrow('list of connections');
    await expect(validateSelfImprovement({ ...base, workers: [{}] }, passThrough, lookup)).rejects.toThrow('needs a connection');
    await expect(validateSelfImprovement({ ...base, workers: [{ connectionId: 'second', model: 'x' }] }, passThrough, lookup)).rejects.toThrow('runs its own model');
    await expect(validateSelfImprovement({ ...base, workers: [{ connectionId: 'cc', effort: 'tiny' }] }, async () => ({ ok: false, error: "no effort 'tiny'" }), lookup)).rejects.toThrow("no effort 'tiny'");
    await expect(validateSelfImprovement({ ...base, workers: [{ connectionId: 'cc' }], claude: {} }, passThrough, lookup)).rejects.toThrow('not both');
    await expect(validateSelfImprovement({ ...base, workers: [{ connectionId: 'cc' }], codex: {} }, passThrough, lookup)).rejects.toThrow('not both');
  });

  test('an empty worker list is the same as none: the native model implements the plan', async () => {
    const request = await validateSelfImprovement({ ...base, workers: [] }, passThrough, lookup);
    expect(improvementStages(request).map((stage) => stage.id)).toEqual(['plan', 'implement', 'report']);
  });

  test('the first worker implements and the second reviews that implementation, naming no vendor', () => {
    const stages = improvementStages({ ...base, workers: [{ connectionId: 'second' }, { connectionId: 'cc', provider: 'claude-code' }] });
    expect(stages[1].instruction).toMatch(/^Implement the actionable items in the native plan/);
    expect(stages[2].instruction).toContain("previous worker's implementation");
    expect(stages.map((stage) => stage.instruction).join('\n')).not.toMatch(/Claude|Codex/);
  });

  test('a run stored with the older claude and codex settings keeps its stage ids, order and providers', () => {
    expect(improvementWorkers({ ...base, claude: { model: 'opus' }, codex: {} }))
      .toEqual([{ id: 'claude', worker: { provider: 'claude-code', model: 'opus' } }, { id: 'codex', worker: { provider: 'codex' } }]);
    const stages = improvementStages({ ...base, claude: { model: 'opus', effort: 'high' }, codex: {} });
    expect(stages.map((stage) => [stage.id, stage.executor])).toEqual([['plan', 'native'], ['claude', 'claude-code'], ['codex', 'codex'], ['report', 'native']]);
    expect(stages[1]).toMatchObject({ settings: { model: 'opus', effort: 'high' } });
    expect(stages[1]).not.toHaveProperty('connectionId');
    expect(improvementStages({ ...base, codex: {} }).map((stage) => stage.id)).toEqual(['plan', 'codex', 'report']);
  });

  test('the older claude and codex settings are still accepted from old clients and validated as before', async () => {
    const request = await validateSelfImprovement({ ...base, claude: {}, codex: { model: 'astra', effort: 'xHigh' } }, passThrough, lookup);
    expect(request.claude).toEqual({});
    expect(request.codex).toEqual({ model: 'astra', effort: 'xHigh' });
    expect(request.workers).toBeUndefined();
  });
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
    expect([...f.workers.values()][2].prompts[0]).toContain("previous worker's implementation");
    await parent.shutdown();
    expect((await f.store.getHistory('root')).activityStatus).toBe('completed');
  } finally { await f.close(); }
});

test('each worker stage starts a child on its own connection; the plan and report use the request\'s', async () => {
  const f = await fixture();
  try {
    const chats: Array<[string | undefined, string | undefined]> = [];
    const codings: Array<Record<string, unknown>> = [];
    const chat = f.host.createChatSession;
    const coding = f.host.createCodingSession;
    f.host.createChatSession = (params) => { chats.push([params.title, params.connectionId]); return chat(params); };
    f.host.createCodingSession = (params) => { codings.push({ ...params }); return coding(params); };
    const request: SelfImprovementRequest = {
      ...base, workers: [{ connectionId: 'second' }, { connectionId: 'cx', provider: 'codex', model: 'astra', effort: 'high' }],
    };
    const parent = new SelfImprovementSession('root', request, f.dir, f.host, f.store);
    await parent.sendMessage('Start');
    expect(f.calls).toEqual(['native', 'native', 'codex', 'native']);
    expect(chats).toEqual([['Self-improvement · plan', 'native'], ['Self-improvement · worker1', 'second'], ['Self-improvement · report', 'native']]);
    expect(codings).toHaveLength(1);
    expect(codings[0]).toMatchObject({ provider: 'codex', connectionId: 'cx', model: 'astra', effort: 'high', access: 'workspace-write' });
    expect(parent.status).toBe('completed');
    await parent.shutdown();
  } finally { await f.close(); }
});

test('a stored run with the older claude and codex settings resumes into the same stage', async () => {
  const f = await fixture();
  try {
    const created: Array<Record<string, unknown>> = [];
    const coding = f.host.createCodingSession;
    f.host.createCodingSession = (params) => { created.push({ ...params }); return coding(params); };
    const parent = new SelfImprovementSession('root', { ...base, claude: { model: 'opus' }, codex: {} }, f.dir, f.host, f.store, {
      progress: { next: 2, reports: [{ stage: 'plan', sessionId: 'p', report: 'plan' }, { stage: 'claude', sessionId: 'c', report: 'done' }] },
      messages: [], status: 'interrupted', events: [],
    });
    await parent.sendMessage('Continue');
    expect(f.calls).toEqual(['codex', 'native']);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ provider: 'codex', title: 'Self-improvement · codex' });
    expect(created[0]).not.toHaveProperty('connectionId');
    await parent.shutdown();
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
  // A message to a finished run must get an answer, not end the run again at once.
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
