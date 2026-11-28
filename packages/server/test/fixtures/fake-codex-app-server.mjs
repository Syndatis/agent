#!/usr/bin/env node
// A stand-in for `codex app-server` (JSON-RPC over stdio) for the runner's
// tests: threads, turns that take FAKE_TURN_MS, turn/steer, thread goals that
// continue by themselves while active (completing after FAKE_GOAL_TURNS turns),
// and an approval request when a turn's input says "needs approval".
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const log = process.env.FAKE_LOG;
const turnMs = Number(process.env.FAKE_TURN_MS || 50);
const goalTurns = Number(process.env.FAKE_GOAL_TURNS || 1);
let seq = 0, turn, goal = null, goalTurnsDone = 0, serverReq = 1000;
const loaded = new Set();
const pendingServer = new Map();
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const note = (method, params) => out({ method, params });
const record = (m) => { if (log) fs.appendFileSync(log, JSON.stringify({ method: m.method, params: m.params }) + '\n'); };
const textOf = (input) => (input || []).map((i) => i.text || '').join('\n');

function startTurn(threadId, text) {
  const id = `turn-${++seq}`;
  turn = { id, threadId, steers: [] };
  note('turn/started', { threadId, turn: { id, status: 'inProgress' } });
  note('item/started', { threadId, turnId: id, item: { type: 'commandExecution', id: `cmd-${id}`, command: 'make', status: 'inProgress' } });
  const finish = () => {
    note('item/completed', { threadId, turnId: id, item: { type: 'commandExecution', id: `cmd-${id}`, command: 'make', aggregatedOutput: 'built', exitCode: 0, status: 'completed' } });
    const said = [text, ...turn.steers].filter(Boolean).join(' + ');
    note('item/completed', { threadId, turnId: id, item: { type: 'agentMessage', id: `msg-${id}`, text: `did: ${said}` } });
    if (goal && goal.status === 'active') {
      goalTurnsDone += 1;
      if (goalTurnsDone >= goalTurns) { goal = { ...goal, status: 'complete' }; note('thread/goal/updated', { threadId, goal }); }
    }
    turn = undefined;
    note('turn/completed', { threadId, turn: { id, status: 'completed', error: null } });
    // The app-server's own continuation while the goal is active.
    if (goal && goal.status === 'active') startTurn(threadId, '');
  };
  if (/asks asynchronously/.test(text) && seq === 1) {
    const item = { type: 'agentMessage', id: `ask-${id}`, text: 'Which limits?\n- Uncapped\n- Capped', delivery: 'async', questions: [
      { title: 'Which limits?', options: /freeform/.test(text) ? null : ['Uncapped', 'Capped'] },
    ] };
    note('item/started', { threadId, turnId: id, item });
    note('item/completed', { threadId, turnId: id, item });
    if (/duplicate/.test(text)) note('item/completed', { threadId, turnId: id, item });
    if (/Codex asks asynchronously and exits/.test(text)) { setTimeout(() => process.exit(2), turnMs); return; }
  }
  if (/needs input/.test(text)) {
    const reqId = ++serverReq;
    pendingServer.set(reqId, (result) => { note('item/completed', { threadId, turnId: id, item: { type: 'agentMessage', id: `answer-${id}`, text: `answers: ${JSON.stringify(result)}` } }); setTimeout(finish, turnMs); });
    out({ id: reqId, method: 'item/tool/requestUserInput', params: { threadId, turnId: id, itemId: `input-${id}`, isBlocking: true, autoResolutionMs: null, questions: [
      { id: 'limits', header: 'Protocol', question: 'Which limits?', isOther: true, isSecret: false, options: [{ label: 'Uncapped', description: 'No deadline' }, { label: 'Capped', description: 'Ten minutes' }] },
      { id: 'notes', header: 'Notes', question: 'Any constraints?', isOther: true, isSecret: false, options: null },
    ] } });
    return;
  }
  if (/needs approval/.test(text)) {
    const reqId = ++serverReq;
    pendingServer.set(reqId, (result) => { note('item/completed', { threadId, turnId: id, item: { type: 'agentMessage', id: `ap-${id}`, text: `approval: ${result.decision}` } }); setTimeout(finish, turnMs); });
    // The legacy request carries the command as an argv array.
    if (/legacy/.test(text)) out({ id: reqId, method: 'execCommandApproval', params: { conversationId: threadId, callId: 'x', command: ['rm', '-rf', 'build'], cwd: '/w' } });
    else out({ id: reqId, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: id, itemId: 'x', command: 'rm -rf build', cwd: '/w' } });
  } else setTimeout(finish, turnMs);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id !== undefined && m.method === undefined) { const done = pendingServer.get(m.id); pendingServer.delete(m.id); done && done(m.result); return; }
  if (m.method === 'initialized') return;
  record(m);
  const p = m.params || {};
  const reply = (result) => out({ id: m.id, result });
  switch (m.method) {
    case 'initialize': return reply({});
    case 'thread/start': loaded.add('th-new'); return reply({ thread: { id: 'th-new' } });
    // Resuming takes a moment, as it does for real: a turn asked for before it answers finds no thread.
    case 'thread/resume': return setTimeout(() => { loaded.add(p.threadId); reply({ thread: { id: p.threadId } }); }, 100);
    case 'turn/start':
      if (!loaded.has(p.threadId)) return out({ id: m.id, error: { code: -32600, message: `thread not found: ${p.threadId}` } });
      if (turn) { turn.steers.push(textOf(p.input)); return reply({ turn: { id: turn.id } }); }
      reply({ turn: { id: `turn-${seq + 1}` } });
      return startTurn(p.threadId, textOf(p.input));
    case 'turn/steer':
      if (!turn || turn.id !== p.expectedTurnId) return out({ id: m.id, error: { code: -32600, message: 'no active turn' } });
      turn.steers.push(textOf(p.input));
      return reply({ turnId: turn.id });
    case 'turn/interrupt':
      if (turn) { const id = turn.id; turn = undefined; note('turn/completed', { threadId: p.threadId, turn: { id, status: 'interrupted' } }); }
      return reply({});
    case 'thread/goal/get': return reply({ goal });
    case 'thread/goal/set': {
      goal = { threadId: p.threadId, objective: p.objective || (goal && goal.objective) || '', status: p.status || 'active' };
      reply({ goal });
      note('thread/goal/updated', { threadId: p.threadId, goal });
      if (goal.status === 'active' && !turn) { goalTurnsDone = 0; startTurn(p.threadId, ''); }
      return;
    }
    case 'thread/goal/clear': goal = null; reply({ cleared: true }); return note('thread/goal/cleared', { threadId: p.threadId });
    default: return out({ id: m.id, error: { code: -32601, message: `unknown ${m.method}` } });
  }
});
