import chalk from 'chalk';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import {
  connectionAction,
  cwdAction,
  goalAction,
  modelAction,
  parseGoalArgs,
  parseTodoArgs,
  resolveConnectionRef,
  sessionMeta,
  splitArgs,
  splitConnectionArgs,
  statusText,
  type SessionActionClient,
} from '../../src/lib/session-actions';

beforeAll(() => {
  chalk.level = 0;
});

function fakeClient(overrides: Partial<Record<keyof SessionActionClient, unknown>> = {}): SessionActionClient {
  const base = {
    getSession: vi.fn(async () => ({ id: 's1', type: 'chat', status: 'idle', createdAt: '', updatedAt: '', metadata: {} })),
    setGoal: vi.fn(async (_id: string, change: { state: string; text?: string }) =>
      change.state === 'off' ? null : { text: change.text ?? 'old goal', state: change.state, setAt: '', updatedAt: '', reminders: 0, idleReminders: 0, failedTurns: 0 },
    ),
    listConnections: vi.fn(async () => [
      { id: 'opus-5-5-j5l1g9', name: 'Opus', provider: 'claude-code' },
      { id: 'mistral-630wqv', name: 'Mistral', provider: 'mistral', active: false },
      { id: 'local-qwen', name: 'Local Qwen', provider: 'openai-compatible' },
    ]),
    getDefaultConnectionId: vi.fn(async () => 'opus-5-5-j5l1g9'),
    switchConnection: vi.fn(async (_id: string, change: Record<string, unknown>) => ({ ok: true, continued: false, ...change })),
    getExecutorModels: vi.fn(async () => ({ defaultModel: 'opus', efforts: ['low', 'high'], models: [{ id: 'opus', name: 'Opus 5.5', efforts: ['low', 'high'] }] })),
    setWorkingDirectory: vi.fn(async (_id: string, dir: string) => dir),
    ...overrides,
  };
  return base as unknown as SessionActionClient;
}

describe('parseGoalArgs', () => {
  it('shows with no words, changes state with one keyword, and sets otherwise', () => {
    expect(parseGoalArgs('')).toEqual({ kind: 'show' });
    expect(parseGoalArgs('pause')).toEqual({ kind: 'change', change: { state: 'paused' } });
    expect(parseGoalArgs('resume')).toEqual({ kind: 'change', change: { state: 'on' } });
    expect(parseGoalArgs('off')).toEqual({ kind: 'change', change: { state: 'off' } });
    expect(parseGoalArgs('done')).toEqual({ kind: 'change', change: { state: 'realized' } });
    expect(parseGoalArgs('abort')).toEqual({ kind: 'change', change: { state: 'aborted' } });
    expect(parseGoalArgs('ship the CLI')).toEqual({ kind: 'change', change: { state: 'on', text: 'ship the CLI' } });
    expect(parseGoalArgs('pause the build')).toEqual({ kind: 'change', change: { state: 'on', text: 'pause the build' } });
    expect(parseGoalArgs('set pause')).toEqual({ kind: 'change', change: { state: 'on', text: 'pause' } });
    expect(() => parseGoalArgs('set')).toThrow('Usage');
  });

  it('sends the change and prints the goal the server answers', async () => {
    const client = fakeClient();
    expect(await goalAction(client, 's1', 'ship it')).toContain('Goal (on): "ship it"');
    expect(client.setGoal).toHaveBeenCalledWith('s1', { state: 'on', text: 'ship it' });
    expect(await goalAction(client, 's1', 'off')).toBe('Goal cleared.\n');
    expect(await goalAction(client, 's1', '')).toContain('No goal set');
  });

  it("refuses a move the chat's goal does not have, before asking the server", async () => {
    const goal = (state: string) => ({ text: 'ship it', state, setAt: '', updatedAt: '', reminders: 0, idleReminders: 0, failedTurns: 0 });
    const claude = fakeClient({
      getSession: vi.fn(async () => ({ id: 's1', type: 'chat', status: 'idle', metadata: { provider: 'claude-code', externalProvider: 'claude-code', goal: goal('on') } })),
    });
    await expect(goalAction(claude, 's1', 'pause')).rejects.toThrow("A Claude Code chat's goal, on, cannot take '/goal pause'. It can: set, off.");
    expect(claude.setGoal).not.toHaveBeenCalled();

    const codex = fakeClient({
      getSession: vi.fn(async () => ({ id: 's1', type: 'chat', status: 'idle', metadata: { externalProvider: 'codex', goal: goal('on') } })),
    });
    await expect(goalAction(codex, 's1', 'abort')).rejects.toThrow('cannot take');
    await goalAction(codex, 's1', 'pause');
    expect(codex.setGoal).toHaveBeenCalledWith('s1', { state: 'paused' });

    const none = fakeClient();
    await expect(goalAction(none, 's1', 'pause')).rejects.toThrow('no goal to pause');
  });

  it('sets and aborts the goal of a Mistral Agents chat', async () => {
    const goal = { text: 'ship it', state: 'on', setAt: '', updatedAt: '', reminders: 0, idleReminders: 0, failedTurns: 0 };
    const client = fakeClient({
      getSession: vi.fn(async () => ({ id: 's1', type: 'chat', status: 'idle', metadata: { externalProvider: 'mistral-agents', goal } })),
    });
    await goalAction(client, 's1', 'ship it all');
    expect(client.setGoal).toHaveBeenLastCalledWith('s1', { state: 'on', text: 'ship it all' });
    await goalAction(client, 's1', 'abort');
    expect(client.setGoal).toHaveBeenLastCalledWith('s1', { state: 'aborted' });
  });

  it('says an Antigravity chat has no goal, for every /goal form, and asks the server nothing', async () => {
    const client = fakeClient({
      getSession: vi.fn(async () => ({ id: 's1', type: 'chat', status: 'idle', metadata: { externalProvider: 'antigravity' } })),
    });
    for (const raw of ['', 'ship it', 'set ship it', 'pause', 'off']) {
      await expect(goalAction(client, 's1', raw), raw).rejects.toThrow('Antigravity chats have no goal.');
    }
    expect(client.setGoal).not.toHaveBeenCalled();
  });
});

describe('parseTodoArgs and splitArgs', () => {
  it('reads a scope and the two flags', () => {
    expect(parseTodoArgs('')).toEqual({ scope: 'session', notes: false, all: false });
    expect(parseTodoArgs('project --notes --all')).toEqual({ scope: 'project', notes: true, all: true });
    expect(() => parseTodoArgs('everything')).toThrow('Unknown /todo argument');
  });

  it('splits /connection into the connection and the note as typed', () => {
    expect(splitConnectionArgs(`local-qwen say "hi" to C:\\x`)).toEqual({ ref: 'local-qwen', note: 'say "hi" to C:\\x' });
    expect(splitConnectionArgs(`"Local Qwen" moving you`)).toEqual({ ref: 'Local Qwen', note: 'moving you' });
    expect(splitConnectionArgs('  ')).toEqual({ ref: '', note: '' });
  });

  it('keeps quoted words together', () => {
    expect(splitArgs(`local "moving you: the gateway is out of credit" 'x y'`)).toEqual([
      'local',
      'moving you: the gateway is out of credit',
      'x y',
    ]);
  });
});

describe('connections', () => {
  const rows = [
    { id: 'opus-5-5-j5l1g9', name: 'Opus' },
    { id: 'opus-mini-1', name: 'Opus mini' },
    { id: 'local-qwen', name: 'Local Qwen' },
  ];

  it('resolves an id, a name in any case, or a unique id prefix', () => {
    expect(resolveConnectionRef(rows, 'local-qwen').id).toBe('local-qwen');
    expect(resolveConnectionRef(rows, 'local qwen').id).toBe('local-qwen');
    expect(resolveConnectionRef(rows, 'opus-5').id).toBe('opus-5-5-j5l1g9');
    // An exact name wins over prefixes; a prefix two ids share is ambiguous.
    expect(resolveConnectionRef(rows, 'opus').id).toBe('opus-5-5-j5l1g9');
    expect(() => resolveConnectionRef(rows, 'opus-')).toThrow('more than one');
    expect(() => resolveConnectionRef(rows, 'gpt')).toThrow('unknown connection');
  });

  it('lists active connections, marking the chat\'s and the default', async () => {
    const client = fakeClient({
      getSession: vi.fn(async () => ({ id: 's1', type: 'chat', status: 'idle', metadata: { connectionId: 'local-qwen', model: 'qwen' } })),
    });
    const text = await connectionAction(client, 's1', '');
    expect(text).toContain('Connection: local-qwen · model qwen');
    expect(text).toMatch(/● local-qwen/);
    expect(text).toContain('opus-5-5-j5l1g9');
    expect(text).toContain('[default]');
    expect(text).not.toContain('mistral-630wqv');
  });

  it('moves the chat with a note, and refuses a deactivated connection', async () => {
    const client = fakeClient();
    const text = await connectionAction(client, 's1', 'local-qwen', 'the gateway said "out of credit" \\ again');
    expect(client.switchConnection).toHaveBeenCalledWith('s1', { connectionId: 'local-qwen', note: 'the gateway said "out of credit" \\ again' });
    expect(text).toContain('Moved to local-qwen');
    await expect(connectionAction(client, 's1', 'mistral')).rejects.toThrow('deactivated');
  });
});

describe('model and working directory', () => {
  it('shows the catalog of a Claude Code chat, and changes model and effort', async () => {
    const client = fakeClient({
      getSession: vi.fn(async () => ({ id: 's1', type: 'chat', status: 'idle', metadata: { provider: 'claude-code', externalProvider: 'claude-code', connectionId: 'opus-5-5-j5l1g9', model: 'opus', effort: 'high' } })),
    });
    const catalog = await modelAction(client, 's1', '');
    expect(client.getExecutorModels).toHaveBeenCalledWith('claude-code', 'opus-5-5-j5l1g9');
    expect(catalog).toContain('● opus');
    expect(catalog).toContain('Current effort: high');
    await modelAction(client, 's1', 'default low');
    expect(client.switchConnection).toHaveBeenCalledWith('s1', { model: null, effort: 'low' });
  });

  it.each(['antigravity', 'mistral-agents'] as const)('shows the catalog of a %s chat, not the native model line', async (externalProvider) => {
    const client = fakeClient({
      getSession: vi.fn(async () => ({ id: 's1', type: 'chat', status: 'idle', metadata: { externalProvider, connectionId: 'c1', model: 'opus' } })),
    });
    await modelAction(client, 's1', '');
    expect(client.getExecutorModels).toHaveBeenCalledWith(externalProvider, 'c1');
  });

  it('resolves a relative directory against the shell\'s', async () => {
    const client = fakeClient();
    expect(await cwdAction(client, 's1', 'sub/dir', '/work')).toContain('/work/sub/dir');
    expect(client.setWorkingDirectory).toHaveBeenCalledWith('s1', '/work/sub/dir');
  });
});

describe('sessionMeta and statusText', () => {
  it('reads the executor from the provider and prints where the session runs', () => {
    const snapshot = {
      id: 's1',
      type: 'chat' as const,
      status: 'idle' as const,
      createdAt: '',
      updatedAt: '',
      title: 'Work',
      metadata: { externalProvider: 'codex', connectionId: 'codex-astra', model: 'gpt-6.1-sol', projectDirectory: '/w', projectId: 'p', taskId: 'p:t', goal: { text: 'finish', state: 'on' } },
    };
    expect(sessionMeta(snapshot).executor).toBe('codex');
    expect(sessionMeta({ metadata: { executor: 'syndatis' } }).executor).toBe('syndatis');
    // A chat on an agent with no goal still runs on that agent.
    expect(sessionMeta({ metadata: { externalProvider: 'antigravity' } }).executor).toBe('antigravity');
    expect(sessionMeta({ metadata: { externalProvider: 'mistral-agents' } }).executor).toBe('mistral-agents');
    const text = statusText(snapshot, { status: 'idle', title: 'Work', usage: { totalTokens: 1200, usagePercent: 12.4 } }, '2 open of 3');
    expect(text).toContain('connection: codex-astra (codex) · model gpt-6.1-sol');
    expect(text).toContain('filed under: p / p:t');
    expect(text).toContain('goal (on): "finish"');
    expect(text).toContain('tokens: 1200 (12% of the window)');
    expect(text).toContain('TODO: 2 open of 3');
  });
});
