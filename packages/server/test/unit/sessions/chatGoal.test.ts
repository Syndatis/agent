/**
 * A goal on a top-level chat: while it is on, the chat has goal_met /
 * goal_unreachable and its prompt states the goal; when it comes to rest it
 * is reminded to carry on, unless it was stopped, its task is paused on the
 * dashboard, or something it started is still running. Reminders answered
 * with no work, and failing turns, pause the goal instead of looping.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';
import { FileService } from '@syndatis-agent/core/services';
import type { ChatGoal } from '@syndatis-agent/session-view';

import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { GoalDriver } from '../../../src/services/goal-driver.js';
import {
  afterTurn,
  changeGoal,
  goalPromptBlock,
  goalReminder,
  goalTools,
  MAX_FAILED_TURNS,
  MAX_IDLE_REMINDERS,
  reminderDelay,
} from '../../../src/sessions/chat-goal.js';
import { ChatSession } from '../../../src/sessions/ChatSession.js';

let dir: string;
let store: ChatHistoryStore;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'chat-goal-'));
  vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(dir);
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date('2026-10-21T10:00:00.000Z');
const on = (over: Partial<ChatGoal> = {}): ChatGoal => ({
  text: 'Ship the MMQ kernel', state: 'on', setAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
  reminders: 0, idleReminders: 0, failedTurns: 0, ...over,
});

describe('the rules', () => {
  it('sets, changes and clears a goal', () => {
    expect(() => changeGoal(null, { state: 'on' })).toThrow(/needs its text/);
    const goal = changeGoal(null, { state: 'on', text: '  Ship it  ' }, NOW)!;
    expect(goal).toMatchObject({ text: 'Ship it', state: 'on', reminders: 0 });
    expect(changeGoal(goal, { state: 'off' })).toBeNull();
    // Back on after a pause: what paused it no longer applies.
    const paused = changeGoal({ ...goal, idleReminders: 3, reminders: 7 }, { state: 'paused', outcome: 'Paused: idle' })!;
    const resumed = changeGoal(paused, { state: 'on' })!;
    expect(resumed).toMatchObject({ state: 'on', idleReminders: 0, reminders: 7 });
    expect(resumed.outcome).toBeUndefined();
    // New text is a new goal.
    expect(changeGoal({ ...goal, reminders: 4 }, { state: 'on', text: 'Something else' })).toMatchObject({ reminders: 0, text: 'Something else' });
    expect(() => changeGoal(goal, { state: 'done' as never })).toThrow(/Unknown goal state/);
  });

  it('pauses after reminders answered with nothing, and after failing turns; a stop is not a failure', () => {
    let goal = on();
    for (let i = 1; i < MAX_IDLE_REMINDERS; i += 1) goal = afterTurn(goal, { reminder: true, failed: false, toolCalls: 0 });
    expect(goal).toMatchObject({ state: 'on', idleReminders: MAX_IDLE_REMINDERS - 1 });
    expect(afterTurn(goal, { reminder: false, failed: false, toolCalls: 0 }).idleReminders).toBe(0);
    expect(afterTurn(goal, { reminder: true, failed: false, toolCalls: 2 }).idleReminders).toBe(0);
    expect(afterTurn(goal, { reminder: true, failed: false, toolCalls: 0 })).toMatchObject({ state: 'paused', outcome: expect.stringMatching(/^3 reminders in a row/) });

    let failing = on();
    for (let i = 0; i < MAX_FAILED_TURNS; i += 1) failing = afterTurn(failing, { reminder: true, failed: true, toolCalls: 0, error: '402 no credit' });
    expect(failing).toMatchObject({ state: 'paused', outcome: expect.stringContaining('402 no credit') });
    const stopped = on({ stoppedAt: NOW.toISOString() });
    expect(afterTurn(stopped, { reminder: false, failed: true, toolCalls: 0 })).toBe(stopped);
  });

  it('backs reminders off after failures', () => {
    expect(reminderDelay(on())).toBe(15_000);
    expect([1, 2, 3, 6].map((failedTurns) => reminderDelay(on({ failedTurns })))).toEqual([60_000, 180_000, 540_000, 1_800_000]);
  });

  it('tells the model to decide rather than ask, and keeps goal_unreachable for hard blockers', async () => {
    const prompt = goalPromptBlock(on());
    expect(prompt).toContain('"Ship the MMQ kernel"');
    expect(prompt).toMatch(/only for a hard blocker/);
    expect(prompt).toMatch(/make your best-informed decision yourself \(consult subagents, or add a short planning step/);
    expect(prompt).toMatch(/Do not stop to ask the user/);
    expect(goalPromptBlock(on({ state: 'paused' }))).toBe('');
    expect(goalReminder(on())).toMatch(/^Goal reminder: "Ship the MMQ kernel"/);

    const report = vi.fn(async () => null);
    const [met, unreachable] = goalTools(report);
    expect(await unreachable.executor({ description: 'No GPU' })).toMatchObject({ endsTurn: false });
    expect(report).not.toHaveBeenCalled();
    expect(await unreachable.executor({ description: 'The board was returned.', alternatives: 'Asked for another; none exists.' })).toMatchObject({ endsTurn: true });
    expect(report).toHaveBeenCalledWith('aborted', 'The board was returned.\n\nAlternatives considered: Asked for another; none exists.');
    expect(await met.executor({ description: 'Merged as abc123; 9% faster.' })).toMatchObject({ endsTurn: true });
    expect(report).toHaveBeenLastCalledWith('realized', 'Merged as abc123; 9% faster.');
  });
});

/** An executor with a real tool list; each turn can call tools by name. */
function executor(turns: Array<string[]> = []) {
  let tools: Tool[] = [];
  const prompts: string[] = [];
  let systemPrompt = '';
  let instrumentation: { emit(e: unknown): void } | undefined;
  const exec = {
    tools: () => tools.map((t) => t.name),
    prompts,
    systemPrompts: [] as string[],
    addTool: (tool: Tool) => { tools.push(tool); },
    getTool: (name: string) => tools.find((t) => t.name === name),
    removeTool: (name: string) => { const before = tools.length; tools = tools.filter((t) => t.name !== name); return tools.length < before; },
    listTools: () => tools,
    setSystemPrompt: (p: string) => { systemPrompt = p; },
    getSystemPrompt: () => systemPrompt,
    setInstrumentation: (i: typeof instrumentation) => { instrumentation = i; },
    interrupt: vi.fn(),
    clearInterrupt: vi.fn(),
    getMessages: () => [],
    executeStreaming: vi.fn(async (prompt: string) => {
      prompts.push(prompt);
      exec.systemPrompts.push(systemPrompt);
      for (const name of turns.shift() ?? []) {
        const id = `${name}-${prompts.length}`;
        instrumentation?.emit({ type: 'tool_call_requested', data: { id, name, arguments: {} } });
        const tool = tools.find((t) => t.name === name);
        const result = tool ? await tool.executor({ description: 'Done: merged.', alternatives: 'none' }) : 'ok';
        instrumentation?.emit({ type: 'tool_call_finished', data: { toolCall: { id, name }, result } });
      }
      return { content: 'ok' };
    }),
  };
  return exec;
}

function chat(id: string, exec: ReturnType<typeof executor>, options: ConstructorParameters<typeof ChatSession>[3] = {}) {
  return new ChatSession(id, exec as never, new SSEStreamInstrumentation(), { historyStore: store, agentConfig: {}, ...options });
}

describe('a chat with a goal', () => {
  it('has the goal tools and the goal in its prompt exactly while the goal is on', async () => {
    const exec = executor();
    const session = chat('c1', exec);
    expect(exec.tools()).toEqual([]);
    await session.setGoal({ state: 'on', text: 'Ship it' });
    expect(exec.tools()).toEqual(['goal_met', 'goal_unreachable']);
    await session.sendMessage('go');
    expect(exec.systemPrompts.at(-1)).toContain('## Your goal');
    await session.setGoal({ state: 'paused' });
    expect(exec.tools()).toEqual([]);
    await session.sendMessage('again');
    expect(exec.systemPrompts.at(-1)).not.toContain('## Your goal');
    expect(session.getSnapshot().metadata?.goal).toMatchObject({ state: 'paused', text: 'Ship it' });
  });

  it('goal_met ends the goal, says so in the transcript, and the goal survives a reload', async () => {
    const exec = executor([['goal_met']]);
    const session = chat('c2', exec);
    await session.setGoal({ state: 'on', text: 'Ship it' });
    await session.sendMessage('go');
    expect(session.goal).toMatchObject({ state: 'realized', outcome: 'Done: merged.' });
    expect(exec.tools()).toEqual([]);
    const updates = session.sseInstrumentation.getRecentEvents(100).filter((e) => e.type === 'goal_updated').map((e) => (e.data as { goal: ChatGoal | null; by: string }));
    expect(updates.map((u) => [u.goal?.state, u.by])).toEqual([['on', 'user'], ['realized', 'agent']]);
    expect((await store.getHistory('c2')).goal).toMatchObject({ state: 'realized', outcome: 'Done: merged.' });
  });

  it('only a top-level chat has one', async () => {
    await expect(chat('child', executor(), { parentSessionId: 'p' }).setGoal({ state: 'on', text: 'x' })).rejects.toThrow(/top-level/);
  });

  it('a stop holds the reminders until the next turn', async () => {
    const session = chat('c3', executor());
    await session.setGoal({ state: 'on', text: 'Ship it' });
    session.interrupt('Stop');
    await vi.waitFor(() => expect(session.goal?.stoppedAt).toBeDefined());
    expect(await session.remindGoal()).toBe(false);
    await session.sendMessage('carry on');
    expect(session.goal?.stoppedAt).toBeUndefined();
  });
});

describe('the reminders', () => {
  function port(sessions: ChatSession[], paused: string[] = [], extra: Array<{ id: string; status: string; parent?: string }> = []) {
    const byId = new Map(sessions.map((s) => [s.id, s]));
    return {
      getSession: (id: string) => byId.get(id) ?? null,
      getOrResumeSession: async (id: string) => byId.get(id) ?? null,
      listSessions: () => [
        ...sessions.map((s) => s.getSnapshot()),
        ...extra.map((e) => ({ id: e.id, type: 'chat', status: e.status, createdAt: '', updatedAt: '', metadata: { parentSessionId: e.parent } })),
      ] as never,
      isTaskPaused: async (id: string) => paused.includes(id),
    };
  }

  it('a chat that comes to rest with its goal on is reminded, and the reminder is a turn of its own', async () => {
    const exec = executor([['shell_exec']]);
    let driver!: GoalDriver;
    const session = chat('r1', exec, { onIdle: (s) => driver.schedule(s.id, s.goal) });
    driver = new GoalDriver(port([session]), store, 5);
    await session.setGoal({ state: 'on', text: 'Ship it' });
    await vi.waitFor(() => expect(exec.prompts.length).toBeGreaterThan(0));
    driver.stop();
    expect(exec.prompts[0]).toMatch(/^Goal reminder: "Ship it"/);
    await vi.waitFor(() => expect(session.isQuiescent()).toBe(true));
    expect(session.goal?.reminders).toBeGreaterThan(0);
  });

  it('three reminders answered with nothing pause the goal', async () => {
    const exec = executor();
    let driver!: GoalDriver;
    const session = chat('r2', exec, { onIdle: (s) => driver.schedule(s.id, s.goal) });
    driver = new GoalDriver(port([session]), store, 5);
    await session.setGoal({ state: 'on', text: 'Ship it' });
    await vi.waitFor(() => expect(session.goal?.state).toBe('paused'));
    expect(exec.prompts).toHaveLength(MAX_IDLE_REMINDERS);
    expect(session.goal?.outcome).toMatch(/^3 reminders in a row/);
    driver.stop();
    await vi.waitFor(() => expect(session.isQuiescent()).toBe(true));
  });

  it('not while the task is paused, something it started still runs, or its goal is off', async () => {
    const session = chat('r3', executor());
    await session.setGoal({ state: 'on', text: 'Ship it' });
    const drivers = [
      new GoalDriver(port([session], ['r3']), store),
      new GoalDriver(port([session], [], [{ id: 'kid', status: 'running', parent: 'grandkid' }, { id: 'grandkid', status: 'idle', parent: 'r3' }]), store),
      new GoalDriver(port([session]), store),
    ];
    expect(await drivers[0].fire('r3')).toBe(false);
    expect(await drivers[1].fire('r3')).toBe(false);
    await session.setGoal({ state: 'off' });
    expect(await drivers[2].fire('r3')).toBe(false);
    for (const d of drivers) d.stop();
  });

  it('a sweep picks up stored goals nothing is watching (after a restart)', async () => {
    const exec = executor([['shell_exec']]);
    const session = chat('r4', exec);
    await session.setGoal({ state: 'on', text: 'Ship it' });
    const driver = new GoalDriver(port([session]), store, 5);
    await driver.sweepOnce();
    await vi.waitFor(() => expect(exec.prompts).toHaveLength(1));
    driver.stop();
    await vi.waitFor(() => expect(session.isQuiescent()).toBe(true));
  });
});
