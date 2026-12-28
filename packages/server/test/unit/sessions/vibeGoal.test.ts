/**
 * The goal of a Mistral Agents chat is the server's: `vibe-acp` offers no way
 * to set Vibe's own. A goal turned on starts a run told about it, the run ends
 * it with goal_met / goal_unreachable, and the GoalDriver starts the next run
 * while it is on.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { ChatGoal, SessionEvent } from '@syndatis-agent/session-view';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { createCodingRunner, type CodingRun, type CodingRunner } from '../../../src/services/coding/runner.js';
import { GoalDriver } from '../../../src/services/goal-driver.js';
import { MAX_IDLE_REMINDERS } from '../../../src/sessions/chat-goal.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';
import { fakeVibe } from '../../fixtures/vibe-test.js';

let fake: ReturnType<typeof fakeVibe>;
let project: string;
let store: ChatHistoryStore;
const sessions: CodingSession[] = [];
const drivers: GoalDriver[] = [];

beforeEach(async () => {
  fake = fakeVibe();
  project = join(fake.dir, 'project');
  mkdirSync(project);
  store = new ChatHistoryStore(join(fake.dir, 'chat.db'));
  await store.initialize();
});
afterEach(async () => {
  for (const driver of drivers.splice(0)) driver.stop();
  await Promise.all(sessions.splice(0).map((s) => s.shutdown()));
  await store.close();
  fake.close();
  rmSync(fake.dir, { recursive: true, force: true });
});

const onGoal = (over: Partial<ChatGoal> = {}): ChatGoal => ({
  text: 'Ship the parser', state: 'on', setAt: '2026-12-25T10:00:00.000Z', updatedAt: '2026-12-25T10:00:00.000Z',
  reminders: 0, idleReminders: 0, failedTurns: 0, ...over,
});

async function make(runner: CodingRunner, options: { goal?: ChatGoal; parentSessionId?: string } = {}) {
  const session = new CodingSession(`vibe-goal-${sessions.length}`, {
    provider: 'mistral-agents', projectDirectory: project, projectId: 'general', taskId: 'general:default', access: 'workspace-write',
    ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
  }, store, { messages: [], state: { status: 'completed', providerSessionId: 'vibe-1' }, goal: options.goal ?? null }, runner);
  sessions.push(session);
  await session.persist();
  const events: SessionEvent[] = [];
  session.sseInstrumentation.setOnEventCallback((event) => { events.push(event as SessionEvent); });
  return { session, events };
}
/** Drives the session's goal as SessionManager does, without the 15 s wait. */
function drive(session: CodingSession): GoalDriver {
  const driver = new GoalDriver({
    getSession: () => session, getOrResumeSession: async () => session,
    listSessions: () => [session.getSnapshot()], isTaskPaused: async () => false,
  }, store, 5);
  drivers.push(driver);
  session.onGoalIdle = (s) => driver.schedule(s.id, s.goal);
  return driver;
}
const report = async (run: CodingRun, name: string, args: Record<string, unknown>) => {
  const result = await run.goalTools!.find((tool) => tool.name === name)!.executor(args);
  return JSON.parse(typeof result === 'string' ? result : String(result.content)) as { ok: boolean; error?: string };
};
const work = (emit: (event: SessionEvent) => void, id: string) => emit({ type: 'tool_call', data: { id, name: 'bash', arguments: { command: 'make' } } });
const rest = (session: CodingSession) => vi.waitFor(() =>
  expect(session.isQuiescent() && (session as unknown as { active?: unknown }).active === undefined).toBe(true), { timeout: 10_000 });

describe('the goal of a Mistral Agents chat', () => {
  it('starts a run told about it, is reminded when the run ends, and ends with goal_met', async () => {
    const runs: CodingRun[] = [];
    const { session, events } = await make(async (run, emit) => {
      runs.push(run);
      work(emit, `t${runs.length}`);
      if (runs.length === 2) expect(await report(run, 'goal_met', { description: 'The parser passes its tests.' })).toMatchObject({ ok: true });
    });
    drive(session);
    // Typed into the chat: read by the server, never sent to Vibe as text.
    await session.sendMessage('/goal Ship the parser');
    await vi.waitFor(() => expect(session.goal?.state).toBe('realized'));
    await rest(session);

    expect(runs).toHaveLength(2);
    expect(runs[0].prompt).toContain('The user has set this chat a goal: "Ship the parser"');
    expect(runs[1].prompt).toMatch(/^Goal reminder: "Ship the parser"/);
    for (const { prompt } of runs) expect(prompt).toContain('do not use create_goal, get_goal or update_goal');
    // The transcript shows the command, not the instructions sent for it.
    expect(session.recentMessages(5)[0]).toMatchObject({ role: 'user', content: '/goal Ship the parser' });
    expect(session.goal).toMatchObject({ outcome: 'The parser passes its tests.', reminders: 1 });
    expect(events.filter((e) => e.type === 'goal_updated').map((e) => [(e.data as { goal: ChatGoal }).goal.state, (e.data as { by: string }).by]))
      .toEqual([['on', 'user'], ['realized', 'agent']]);
    expect(await store.listGoalSessions()).toEqual([]);
  });

  it('is changed mid-turn without starting a second run, and a report on what it was is refused', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const runs: CodingRun[] = [];
    const { session } = await make(async (run) => { runs.push(run); if (runs.length === 1) await gate; });
    await session.setGoal({ state: 'on', text: 'Ship the parser' });
    await vi.waitFor(() => expect(runs).toHaveLength(1));

    await session.setGoal({ state: 'on', text: 'Ship the parser and its docs' });
    const stale = await report(runs[0], 'goal_met', { description: 'Done.' });
    expect(stale).toMatchObject({ ok: false });
    expect(stale.error).toContain('It is now: "Ship the parser and its docs"');
    await session.setGoal({ state: 'paused' });
    expect((await report(runs[0], 'goal_met', { description: 'Done.' })).error).toContain('no longer on (it is paused)');
    expect(session.goal).toMatchObject({ state: 'paused', text: 'Ship the parser and its docs' });
    release();
    await rest(session);
    expect(runs).toHaveLength(1);

    // Resumed at rest: work starts again at once.
    await session.setGoal({ state: 'on' });
    await rest(session);
    expect(runs).toHaveLength(2);
    expect(runs[1].prompt).toContain('Ship the parser and its docs');
    expect(await session.setGoal({ state: 'off' })).toBeNull();
    await session.sendMessage('Hello');
    expect(runs[2].goalTools).toBeUndefined();
  });

  it('a stop holds it until the next turn', async () => {
    const { session } = await make((_run, _emit, _permission, signal) => new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true });
    }));
    const driver = drive(session);
    await session.setGoal({ state: 'on', text: 'Ship the parser' });
    await vi.waitFor(() => expect(session.status).toBe('running'));
    session.interrupt();
    await rest(session);
    expect(session.goal).toMatchObject({ state: 'on', stoppedAt: expect.any(String) });
    expect(await driver.fire(session.id)).toBe(false);
  });

  it('is paused after reminders answered with nothing', async () => {
    let runs = 0;
    const { session } = await make(async () => { runs += 1; }, { goal: onGoal() });
    await drive(session).fire(session.id);
    await vi.waitFor(() => expect(session.goal?.state).toBe('paused'));
    expect(runs).toBe(MAX_IDLE_REMINDERS);
    expect(session.goal?.outcome).toMatch(/^3 reminders in a row/);
  });

  it('is paused at once when Vibe refuses the run for its allowance, instead of being asked again', async () => {
    const { session } = await make(createCodingRunner());
    drive(session);
    await session.setGoal({ state: 'on', text: 'use up the quota' });
    await vi.waitFor(() => expect(session.goal?.state).toBe('paused'), { timeout: 10_000 });
    expect(session.goal?.outcome).toContain("You're out of Vibe allowance.");
    expect(fake.requests().filter(({ method }) => method === 'session/prompt')).toHaveLength(1);
  });

  it('is not for a delegate', async () => {
    const { session } = await make(async () => {}, { parentSessionId: 'caller' });
    await expect(session.setGoal({ state: 'on', text: 'x' })).rejects.toThrow('Only a top-level chat can have a goal.');
  });
});
