/**
 * The goal of a Claude Code or Codex chat is the CLI's own /goal. Claude
 * Code's is set and cleared with `/goal` messages and read back from the
 * session transcript; Codex's is its thread goal, changed through the
 * app-server that owns the thread while a run is live (a short-lived one
 * otherwise), and a goal turned on starts a run that Codex continues itself.
 */
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChatGoal, CodingSessionParams, SessionEvent } from '@syndatis-agent/session-view';
import { goalMoves } from '@syndatis-agent/session-view';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import type { CodexRunControl } from '../../../src/services/coding/codex-app-server-run.js';
import { stopFeedback, type CodingRun, type CodingRunner } from '../../../src/services/coding/runner.js';
import { GoalDriver } from '../../../src/services/goal-driver.js';
import { MAX_IDLE_REMINDERS } from '../../../src/sessions/chat-goal.js';
import {
  claudeGoalFromStatus, claudeTranscriptPath, codexGoalFromThread, goalCheckReason, parseGoalCommand, readClaudeGoalStatus,
} from '../../../src/sessions/coding-goal.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';
import { SessionConflictError } from '../../../src/sessions/Session.js';

let dir: string;
let store: ChatHistoryStore;
const sessions: CodingSession[] = [];
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'coding-goal-'));
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(sessions.splice(0).map((s) => s.shutdown()));
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date('2026-11-17T10:00:00.000Z');
const goal = (over: Partial<ChatGoal> = {}): ChatGoal => ({
  text: 'count.txt has three lines', state: 'on', setAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
  reminders: 0, idleReminders: 0, failedTurns: 0, ...over,
});
const status = (attachment: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'attachment', isSidechain: false, ...extra, attachment: { type: 'goal_status', ...attachment } }) + '\n';

async function make(id: string, provider: CodingSessionParams['provider'], runner: CodingRunner, seed?: { providerSessionId?: string; goal?: ChatGoal }) {
  const session = new CodingSession(id, { provider, projectDirectory: dir, projectId: 'general', taskId: 'general:default', access: 'workspace-write' }, store,
    seed ? { messages: [], state: { providerSessionId: seed.providerSessionId, status: 'completed' }, goal: seed.goal ?? null } : undefined, runner);
  sessions.push(session);
  await session.persist();
  return session;
}
function eventsOf(session: CodingSession): SessionEvent[] {
  const seen: SessionEvent[] = [];
  session.sseInstrumentation.setOnEventCallback((event) => { seen.push(event as SessionEvent); });
  return seen;
}
// Its run over: quiescent, and the run's promise settled (the chat takes a message again).
const rest = (session: CodingSession) => vi.waitFor(() =>
  expect(session.isQuiescent() && session.status !== 'running' && (session as unknown as { active?: unknown }).active === undefined).toBe(true));

describe("Claude Code's transcript", () => {
  it('the last goal_status of the main conversation wins, across chunk boundaries', async () => {
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, status({ met: false, sentinel: true, condition: 'old' }));
    // Over a megabyte of unrelated lines, so the record spans chunks.
    for (let i = 0; i < 40; i++) appendFileSync(file, JSON.stringify({ type: 'assistant', text: 'x'.repeat(40_000) }) + '\n');
    appendFileSync(file, status({ met: false, condition: 'count.txt has three lines', reason: 'no file yet' }));
    appendFileSync(file, JSON.stringify({ type: 'assistant', text: 'y'.repeat(1_500_000) }) + '\n');
    appendFileSync(file, status({ met: true, condition: 'from a subagent' }, { isSidechain: true }));
    expect(await readClaudeGoalStatus(file)).toEqual({ condition: 'count.txt has three lines', met: false, reason: 'no file yet' });
    writeFileSync(join(dir, 'empty.jsonl'), JSON.stringify({ type: 'user' }) + '\n');
    expect(await readClaudeGoalStatus(join(dir, 'empty.jsonl'))).toBe('none');
    expect(await readClaudeGoalStatus(join(dir, 'missing.jsonl'))).toBe('unknown');
  });

  it('is read the way the CLI restores a goal', () => {
    const condition = 'count.txt has three lines';
    expect(claudeGoalFromStatus(null, { condition, met: false, sentinel: true }, NOW)).toMatchObject({ text: condition, state: 'on', agent: 'claude-code' });
    expect(claudeGoalFromStatus(goal(), { condition, met: true, reason: 'It does.' }, NOW)).toMatchObject({ state: 'realized', outcome: 'It does.', setAt: NOW.toISOString() });
    expect(claudeGoalFromStatus(goal(), { condition, met: false, failed: true, reason: 'No disk.' }, NOW)).toMatchObject({ state: 'aborted', outcome: 'No disk.' });
    // `/goal clear` writes a met sentinel.
    expect(claudeGoalFromStatus(goal(), { condition, met: true, sentinel: true }, NOW)).toBeNull();
    expect(claudeGoalFromStatus(goal(), 'none', NOW)).toBeNull();
    // Cleared after the CLI had ended it: the old verdict does not bring it back.
    expect(claudeGoalFromStatus(null, { condition, met: true, reason: 'It does.' }, NOW)).toBeNull();
    expect(claudeGoalFromStatus(null, { condition, met: false, failed: true }, NOW)).toBeNull();
    const current = goal({ agent: 'claude-code' });
    expect(claudeGoalFromStatus(current, { condition, met: false, reason: 'not yet' }, NOW)).toBe(current);
    expect(claudeTranscriptPath('/work/x.y/z', 'abc')).toMatch(/projects\/-work-x-y-z\/abc\.jsonl$/);
  });

  it('a stop check sending the agent back is told apart from other messages', () => {
    expect(stopFeedback([{ type: 'text', text: 'Stop hook feedback:\n[count.txt has three lines]: no file yet' }])).toBe('[count.txt has three lines]: no file yet');
    expect(stopFeedback('Stop hook feedback:\n[a]: b')).toBe('[a]: b');
    expect(stopFeedback([{ type: 'tool_result', content: 'Stop hook feedback:\nx' }])).toBeUndefined();
    expect(goalCheckReason('[count.txt has three lines]: no file yet', 'count.txt has three lines')).toBe('no file yet');
    expect(goalCheckReason('[another hook]: no', 'count.txt has three lines')).toBeUndefined();
  });
});

describe('the moves a goal panel offers', () => {
  it('Claude Code: set and clear only; Codex: no abort', () => {
    expect(goalMoves(null, 'claude-code')).toEqual(['start']);
    expect(goalMoves(goal(), 'claude-code')).toEqual(['edit', 'off']);
    expect(goalMoves(goal({ state: 'realized' }), 'claude-code')).toEqual(['on', 'off']);
    expect(goalMoves(goal(), 'codex')).toEqual(['edit', 'paused', 'realized', 'off']);
    expect(goalMoves(goal({ state: 'paused' }), 'codex')).toEqual(['on', 'edit', 'off']);
    expect(goalMoves(goal())).toEqual(['edit', 'paused', 'realized', 'aborted', 'off']);
  });
});

describe('a Claude Code chat', () => {
  const condition = 'count.txt has three lines';
  function claude(prompts: string[], transcript: string, gate?: Promise<void>): CodingRunner {
    return async (run, emit) => {
      prompts.push(run.prompt);
      emit({ type: 'provider_session', data: { id: 'cc-1' } });
      if (run.prompt === `/goal ${condition}`) {
        appendFileSync(transcript, status({ met: false, sentinel: true, condition }));
        emit({ type: 'message_assistant', data: { content: `Goal set: ${condition}` } });
        appendFileSync(transcript, status({ met: false, condition, reason: 'no file yet' }));
        emit({ type: 'coding_stop_feedback', data: { text: `[${condition}]: no file yet`, transcriptPath: transcript } });
        await gate;
        appendFileSync(transcript, status({ met: true, condition, reason: 'count.txt holds one, two, three.' }));
      }
      // `/goal clear` after the CLI ended the goal writes nothing ("No goal set").
      emit({ type: 'coding_result', data: { text: 'Done.', transcriptPath: transcript } });
    };
  }

  it('sets the goal with /goal as written, notes each failed check, and ends it when the CLI records it met', async () => {
    const prompts: string[] = [];
    const session = await make('cc-goal', 'claude-code', claude(prompts, join(dir, 'cc.jsonl')));
    const events = eventsOf(session);
    const set = await session.setGoal({ state: 'on', text: `  ${condition} ` });
    expect(set).toMatchObject({ text: condition, state: 'on', agent: 'claude-code' });
    expect(session.getHead().metadata?.goal).toMatchObject({ state: 'on', agent: 'claude-code' });
    await vi.waitFor(() => expect(session.goal?.state).toBe('realized'));
    expect(prompts).toEqual([`/goal ${condition}`]);
    expect(session.goal?.outcome).toBe('count.txt holds one, two, three.');
    const notices = events.filter((e) => e.type === 'notice').map((e) => (e.data as { message: string }).message);
    expect(notices).toContain('Goal not met yet: no file yet');
    expect(events.filter((e) => e.type === 'goal_updated').map((e) => (e.data as { goal: ChatGoal | null }).goal?.state)).toEqual(['on', 'realized']);
    expect((await store.getHistory('cc-goal')).goal).toMatchObject({ state: 'realized', agent: 'claude-code' });
  });

  it('refuses /goal mid-turn, has no pause, and clears with /goal clear', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const prompts: string[] = [];
    const session = await make('cc-clear', 'claude-code', claude(prompts, join(dir, 'cc2.jsonl'), gate));
    await session.setGoal({ state: 'on', text: condition });
    await expect(session.setGoal({ state: 'off' })).rejects.toBeInstanceOf(SessionConflictError);
    await expect(session.setGoal({ state: 'paused' })).rejects.toThrow(/only set or cleared/);
    release();
    await rest(session);
    await vi.waitFor(() => expect(session.goal?.state).toBe('realized'));
    await session.setGoal({ state: 'on' });
    await rest(session);
    expect(await session.setGoal({ state: 'off' })).toBeNull();
    await vi.waitFor(() => expect(prompts.at(-1)).toBe('/goal clear'));
    await rest(session);
    await vi.waitFor(() => expect(session.goal).toBeNull());
  });

  it('a goal the user typed as /goal is taken up from the transcript', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const prompts: string[] = [];
    const session = await make('cc-typed', 'claude-code', claude(prompts, join(dir, 'cc3.jsonl'), gate));
    void session.sendMessage(`/goal ${condition}`);
    // Taken up while the CLI still works on it, not only when the run ends.
    await vi.waitFor(() => expect(session.goal).toMatchObject({ text: condition, state: 'on', agent: 'claude-code' }));
    expect(session.status).toBe('running');
    release();
    await vi.waitFor(() => expect(session.goal?.state).toBe('realized'));
  });

  it('a delegate has none', async () => {
    const session = new CodingSession('cc-child', { provider: 'claude-code', projectDirectory: dir, parentSessionId: 'parent' }, store, undefined, async () => {});
    sessions.push(session);
    await expect(session.setGoal({ state: 'on', text: 'x' })).rejects.toThrow('Only a top-level chat');
  });
});

describe('a Codex chat', () => {
  let log: string;
  let goals: string;
  let slow: string;
  beforeEach(() => {
    // Codex's app-server, keeping thread goals in a file; every request is logged.
    log = join(dir, 'app-server.log');
    goals = join(dir, 'goals.json');
    slow = join(dir, 'slow-get');
    const bin = join(dir, 'codex.cjs');
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const read = () => { try { return JSON.parse(fs.readFileSync(${JSON.stringify(goals)}, 'utf8')); } catch { return {}; } };
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialized') return;
  if (m.method === 'initialize') { console.log(JSON.stringify({ id: m.id, result: {} })); return; }
  // A test that leaves this file makes reading the goal take a while.
  if (m.method === 'thread/goal/get' && fs.existsSync(${JSON.stringify(slow)})) setTimeout(() => answer(m), 400);
  else answer(m);
});
function answer(m) {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method: m.method, params: m.params }) + '\\n');
  const all = read(); const p = m.params || {}; let result = {};
  if (m.method === 'thread/goal/get') result = { goal: all[p.threadId] || null };
  if (m.method === 'thread/goal/set') {
    all[p.threadId] = { ...(all[p.threadId] || { objective: '', status: 'active' }), ...(p.objective ? { objective: p.objective } : {}), ...(p.status ? { status: p.status } : {}) };
    result = { goal: all[p.threadId] };
  }
  if (m.method === 'thread/goal/clear') { result = { cleared: !!all[p.threadId] }; delete all[p.threadId]; }
  if (m.method !== 'thread/goal/get') fs.writeFileSync(${JSON.stringify(goals)}, JSON.stringify(all));
  console.log(JSON.stringify({ id: m.id, result }));
}
`, { mode: 0o700 });
    vi.stubEnv('SYNDATIS_CODEX_BIN', bin);
  });
  const requests = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> });
  const stored = () => JSON.parse(readFileSync(goals, 'utf8')) as Record<string, { objective: string; status: string }>;
  // What the real runner does with a goal run: the goal is set active on the thread it loaded.
  const setOnThread = (thread: string, run: CodingRun) => {
    let all: Record<string, { objective: string; status: string }> = {};
    try { all = stored(); } catch { /* no goals yet */ }
    all[thread] = { objective: run.goal?.objective ?? all[thread]?.objective ?? '', status: 'active' };
    writeFileSync(goals, JSON.stringify(all));
  };

  it('in a new chat a goal starts a run that opens the thread and sets it there', async () => {
    const runs: CodingRun[] = [];
    const session = await make('cx-new', 'codex', async (run, emit) => {
      runs.push(run);
      emit({ type: 'provider_session', data: { id: 'thread-1' } });
      setOnThread('thread-1', run);
      emit({ type: 'coding_goal', data: { goal: { objective: 'Ship the parser', status: 'active' } } });
    });
    await session.setGoal({ state: 'on', text: 'Ship the parser' });
    await rest(session);
    expect(runs.map((r) => [r.prompt, r.goal])).toEqual([['', { status: 'active', objective: 'Ship the parser' }]]);
    expect(session.getSnapshot().metadata?.providerSessionId).toBe('thread-1');
    expect(session.goal).toMatchObject({ text: 'Ship the parser', state: 'on', agent: 'codex' });
    // No `/goal` text ever went to the model.
    expect(session.recentMessages(10).filter((m) => m.role === 'user')).toEqual([]);
  });

  it('with no run live it is paused, marked complete and cleared on the unloaded thread; turning it on starts a goal run', async () => {
    const runs: CodingRun[] = [];
    const session = await make('cx-thread', 'codex', async (run) => { runs.push(run); setOnThread('thread-2', run); }, { providerSessionId: 'thread-2' });
    await session.setGoal({ state: 'on', text: 'Ship the parser' });
    await rest(session);
    expect(runs.map((r) => r.goal)).toEqual([{ status: 'active', objective: 'Ship the parser' }]);
    expect(await session.setGoal({ state: 'paused' })).toMatchObject({ state: 'paused' });
    expect(stored()['thread-2'].status).toBe('paused');
    await expect(session.setGoal({ state: 'aborted' })).rejects.toThrow(/no aborted state/);
    // Resumed: a run is started on the goal, its objective unchanged.
    await session.setGoal({ state: 'on' });
    await rest(session);
    expect(runs.at(-1)?.goal).toEqual({ status: 'active' });
    expect(await session.setGoal({ state: 'realized' })).toMatchObject({ state: 'realized', outcome: 'Codex marked the goal complete.' });
    expect(await session.setGoal({ state: 'off' })).toBeNull();
    expect(stored()['thread-2']).toBeUndefined();
    expect(requests().at(-1)).toEqual({ method: 'thread/goal/clear', params: { threadId: 'thread-2', origin: 'user' } });
  });

  it('while a run is live every change goes through the process that owns the thread, mid-turn included', async () => {
    const asked: Array<{ method: string; params: Record<string, unknown> }> = [];
    let status: string = 'active';
    let release!: () => void;
    const control: CodexRunControl = {
      turnActive: true,
      goal: async (method, params) => {
        asked.push({ method, params });
        if (method === 'thread/goal/clear') return { cleared: true };
        if (typeof params.status === 'string') status = params.status;
        return { goal: { objective: 'Ship the parser', status: status as 'active' } };
      },
    };
    const session = await make('cx-live', 'codex', async (run, emit) => {
      run.input!.codex = control;
      emit({ type: 'coding_goal', data: { goal: { objective: 'Ship the parser', status: 'active' } } });
      await new Promise<void>((resolve) => { release = resolve; });
    }, { providerSessionId: 'thread-5', goal: goal({ text: 'Ship the parser', agent: 'codex' }) });
    const running = session.sendMessage('Work on it');
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(await session.setGoal({ state: 'paused' })).toMatchObject({ state: 'paused' });
    expect(await session.setGoal({ state: 'on' })).toMatchObject({ state: 'on' });
    expect(await session.setGoal({ state: 'off' })).toBeNull();
    expect(asked.map((a) => [a.method, a.params.status])).toEqual([
      ['thread/goal/set', 'paused'], ['thread/goal/set', 'active'], ['thread/goal/clear', undefined],
    ]);
    // None went to a second app-server, which Codex would refuse while the run writes.
    expect(() => requests()).toThrow();
    release();
    await running;
  });

  it("follows Codex's own changes while it runs, and the driver starts the goal again when a run ends with it on", async () => {
    writeFileSync(goals, JSON.stringify({ 'thread-3': { objective: 'Ship the parser', status: 'active' } }));
    const runs: CodingRun[] = [];
    let driver!: GoalDriver;
    const session = await make('cx-continue', 'codex', async (run, emit) => {
      runs.push(run);
      emit({ type: 'tool_call', data: { id: `t${runs.length}`, name: 'command_execution', arguments: 'make' } });
      // Codex completes it on the second run, and says so on the stream.
      if (runs.length === 2) {
        writeFileSync(goals, JSON.stringify({ 'thread-3': { objective: 'Ship the parser', status: 'complete' } }));
        emit({ type: 'coding_goal', data: { goal: { objective: 'Ship the parser', status: 'complete' } } });
      }
    }, { providerSessionId: 'thread-3', goal: goal({ text: 'Ship the parser', agent: 'codex' }) });
    session.onGoalIdle = (s) => driver.schedule(s.id, s.goal);
    driver = new GoalDriver({
      getSession: () => session, getOrResumeSession: async () => session,
      listSessions: () => [session.getSnapshot()], isTaskPaused: async () => false,
    }, store, 5);
    expect(await driver.fire('cx-continue')).toBe(true);
    await vi.waitFor(() => expect(session.goal?.state).toBe('realized'));
    driver.stop();
    expect(runs.map((r) => [r.prompt, r.goal])).toEqual([['', { status: 'active' }], ['', { status: 'active' }]]);
    expect(session.goal?.reminders).toBe(2);
  });

  it('a /goal typed into a Codex chat changes the thread goal instead of reaching the model', async () => {
    expect(parseGoalCommand('/goal Ship it')).toEqual({ state: 'on', text: 'Ship it' });
    expect(parseGoalCommand('/goal clear')).toEqual({ state: 'off' });
    expect(parseGoalCommand('/goal pause')).toEqual({ state: 'paused' });
    expect(parseGoalCommand('/goal resume')).toEqual({ state: 'on' });
    const runs: CodingRun[] = [];
    const session = await make('cx-typed', 'codex', async (run) => { runs.push(run); setOnThread('thread-6', run); }, { providerSessionId: 'thread-6' });
    await session.sendMessage('/goal Ship the parser');
    await rest(session);
    expect(runs.map((r) => [r.prompt, r.goal])).toEqual([['', { status: 'active', objective: 'Ship the parser' }]]);
  });

  it('shutdown waits for the goal read-back a finished run leaves running', async () => {
    // The read-back starts a short-lived app-server after the run has ended;
    // closing without it let that process write into a directory being removed.
    let ran = false;
    const session = await make('cx-shut', 'codex', async (run) => {
      setOnThread('thread-7', run);
      writeFileSync(slow, '');
      ran = true;
    }, { providerSessionId: 'thread-7' });
    await session.sendMessage('/goal Ship the parser');
    // Closed as soon as the run is over, without waiting for the session's save timer as `rest` does.
    await vi.waitFor(() => expect(ran && (session as unknown as { active?: unknown }).active === undefined).toBe(true));
    await session.shutdown();
    expect(requests().map((r) => r.method)).toContain('thread/goal/get');
  });

  it('continuations answered with nothing pause the goal, on the thread too', async () => {
    writeFileSync(goals, JSON.stringify({ 'thread-4': { objective: 'Ship the parser', status: 'active' } }));
    const prompts: string[] = [];
    let driver!: GoalDriver;
    const session = await make('cx-idle', 'codex', async (run) => { prompts.push(String(run.goal?.status)); },
      { providerSessionId: 'thread-4', goal: goal({ text: 'Ship the parser', agent: 'codex' }) });
    session.onGoalIdle = (s) => driver.schedule(s.id, s.goal);
    driver = new GoalDriver({
      getSession: () => session, getOrResumeSession: async () => session,
      listSessions: () => [session.getSnapshot()], isTaskPaused: async () => false,
    }, store, 5);
    await driver.fire('cx-idle');
    await vi.waitFor(() => expect(session.goal?.state).toBe('paused'));
    driver.stop();
    expect(prompts).toHaveLength(MAX_IDLE_REMINDERS);
    expect(session.goal?.outcome).toMatch(/^3 reminders in a row/);
    expect(stored()['thread-4'].status).toBe('paused');
  });

  it('a Claude Code goal is never reminded: the CLI keeps it working', async () => {
    const session = await make('cc-driver', 'claude-code', async () => {}, { providerSessionId: 'cc', goal: goal({ agent: 'claude-code' }) });
    expect(await session.remindGoal()).toBe(false);
    const driver = new GoalDriver({
      getSession: () => session, getOrResumeSession: async () => session,
      listSessions: () => [session.getSnapshot()], isTaskPaused: async () => false,
    }, store, 5);
    driver.schedule(session.id, session.goal);
    expect((driver as unknown as { timers: Map<string, unknown> }).timers.size).toBe(0);
    driver.stop();
  });
});

describe("Codex's goal states", () => {
  it('are mapped onto ours, keeping counters while the objective stays', () => {
    const current = goal({ text: 'Ship', agent: 'codex', reminders: 4, idleReminders: 1 });
    expect(codexGoalFromThread(current, { objective: 'Ship', status: 'active' }, NOW)).toBe(current);
    expect(codexGoalFromThread(current, { objective: 'Ship', status: 'blocked' }, NOW)).toMatchObject({ state: 'paused', reminders: 4, idleReminders: 0, outcome: expect.stringMatching(/blocked/) });
    expect(codexGoalFromThread(current, { objective: 'Ship', status: 'complete' }, NOW)).toMatchObject({ state: 'realized' });
    expect(codexGoalFromThread(current, { objective: 'Ship more', status: 'active' }, NOW)).toMatchObject({ text: 'Ship more', reminders: 0, setAt: NOW.toISOString() });
    expect(codexGoalFromThread(current, null, NOW)).toBeNull();
    // A pause of ours keeps its reason while Codex gives none.
    const paused = goal({ text: 'Ship', agent: 'codex', state: 'paused', outcome: '3 reminders in a row…' });
    expect(codexGoalFromThread(paused, { objective: 'Ship', status: 'paused' }, NOW)).toBe(paused);
  });
});
