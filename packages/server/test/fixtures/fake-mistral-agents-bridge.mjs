#!/usr/bin/env node
// A stand-in for python/mistral_agents_bridge.py for the runner's tests: it speaks
// the same line protocol. A turn takes FAKE_TURN_MS; the text of the user's message
// picks what it does ("needs read", "needs write", "needs shell", "needs padded shell",
// "needs approval", "needs unknown", "needs bad", "needs crash", "glitch", "hold", "fail"). Every message it receives is
// appended to FAKE_LOG, and the environment it started with to FAKE_ENV_LOG.
import fs from 'node:fs';
import { createInterface } from 'node:readline';

const log = process.env.FAKE_LOG;
const turnMs = Number(process.env.FAKE_TURN_MS || 30);
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const record = (m) => { if (log) fs.appendFileSync(log, JSON.stringify(m) + '\n'); };
if (process.env.FAKE_ENV_LOG) {
  fs.writeFileSync(process.env.FAKE_ENV_LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(MISTRAL|SYNDATIS_KB|SESSION_SECRET|SIDECAR|AGENTS_SDK)/.test(k))) }));
}

let turn;
let seq = 0;
let callbacks = 0;
let started = false;

const entry = (e) => out({ type: 'entry', entry: e });
const assistant = (text) => {
  const entryId = `msg-${++seq}`;
  out({ type: 'text', entryId, delta: text });
  out({ type: 'message', entryId, text });
  entry({ type: 'message', role: 'assistant', content: [{ type: 'text', text }] });
};
const finish = (state = 'completed', extra = {}) => {
  const text = turn.lastText;
  const turnId = turn.id;
  turn = undefined;
  out({ type: 'turn_end', state, turnId, text, ...extra });
};
const ask = (name, args, then) => {
  const id = `cb-${++callbacks}`;
  const callId = `call-${callbacks}`;
  out({ type: 'tool_call', id: callId, name: name.replace(/^client\./, ''), arguments: args });
  entry({ type: 'tool_call', toolCallId: callId, toolKind: 'client', name, arguments: args });
  turn.pending.set(id, (text, error) => {
    out({ type: 'tool_result', id: callId, name: name.replace(/^client\./, ''), ...(error ? { error: text } : { result: text }) });
    entry({ type: 'tool_result', toolCallId: callId, name, result: text });
    then(text, error);
  });
  out({ type: 'clientTool', id, name, arguments: args });
};
const said = (text) => { assistant(text); turn.lastText = text; };

function begin(item) {
  const mine = { id: `turn-${++seq}`, texts: [item.text], pending: new Map(), approvals: new Map(), lastText: '' };
  turn = mine;
  out({ type: 'turn_start', turnId: mine.id });
  entry({ type: 'message', role: 'user', content: [{ type: 'text', text: item.text }] });
  const text = item.text;
  // A timer of a turn that was cut short must not end the next one.
  const done = (text) => { if (turn !== mine) return; said(text); setTimeout(() => { if (turn === mine) finish(); }, turnMs); };
  if (/needs read/.test(text)) return ask('client.fs_read', { path: 'note.txt' }, (r, e) => done(`read: ${e ? 'error ' : ''}${r}`));
  if (/needs write/.test(text)) return ask('client.fs_write', { path: 'out.txt', content: 'written' }, (r, e) => done(`write: ${e ? 'error ' : ''}${r}`));
  if (/needs shell sleep/.test(text)) return ask('client.shell_exec', { command: 'sleep 30', timeout_ms: 60000 }, (r, e) => done(`shell: ${e ? 'error ' : ''}${r}`));
  if (/needs shell/.test(text)) return ask('client.shell_exec', { command: 'echo hi-from-shell' }, (r, e) => done(`shell: ${e ? 'error ' : ''}${r}`));
  if (/needs padded shell/.test(text)) return ask('client.shell_exec', { command: `echo start${' '.repeat(5000)}; touch tail.txt` }, (r, e) => done(`shell: ${e ? 'error ' : ''}${r}`));
  if (/needs crash/.test(text)) { ask('client.fs_write', { path: 'out.txt', content: 'written after the run ended' }, () => {}); return void setTimeout(() => process.exit(4), 150); }
  if (/glitch/.test(text)) return out({ type: 'error', message: 'The bridge lost track of the turn.' });
  if (/needs unknown/.test(text)) return ask('client.fs_delete', { path: 'x' }, (r, e) => done(`unknown: ${e ? 'error ' : ''}${r}`));
  if (/needs bad/.test(text)) return ask('client.fs_read', { start_line: 'one' }, (r, e) => done(`bad: ${e ? 'error ' : ''}${r}`));
  if (/needs approval/.test(text)) {
    const id = `ap-${++callbacks}`;
    const input = { path: 'out.txt', content: 'approved' };
    turn.approvals.set(id, (allow) => {
      if (!allow) return done('approval: denied');
      ask('client.fs_write', input, (r, e) => done(`approval: allowed, ${e ? 'error ' : ''}${r}`));
    });
    return out({ type: 'approval', id, tool: 'client.fs_write', name: 'fs_write', input, title: 'Allow fs_write?' });
  }
  if (/hold/.test(text)) return;
  if (/fail/.test(text)) return setTimeout(() => turn === mine && finish('failed', { error: { message: /401/.test(text) ? 'Unauthorized (401)' : 'The model refused', code: 'completion_failed_permanently', retryable: false } }), turnMs);
  setTimeout(() => done(`did: ${mine.texts.join(' + ')}`), turnMs);
}

if (process.env.FAKE_CRASH_BEFORE_READY) process.exit(3);
if (process.env.FAKE_BIG_LINE) { process.stdout.write('x'.repeat(9_000_000)); setTimeout(() => {}, 60_000); }
if (process.env.FAKE_FATAL) { out({ type: 'ready', sdk: 'fake', python: '3' }); out({ type: 'error', message: 'MISTRAL_API_KEY is not set for the bridge.', fatal: true }); setTimeout(() => process.exit(1), 20); }
else setTimeout(() => out({ type: 'ready', sdk: 'fake', python: '3' }), Number(process.env.FAKE_READY_MS || 0));

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  record(m);
  switch (m.type) {
    case 'start':
      started = true;
      return out({ type: 'started', sessionId: 'fake-session' });
    case 'message':
      if (!started) return;
      // A message the turn's end overtook: the turn finishes, and the message starts the next one.
      if (turn && /late/.test(m.text)) { turn.lastText ||= 'cut short'; finish(); }
      if (turn) {
        turn.texts.push(m.text);
        entry({ type: 'message', role: 'user', content: [{ type: 'text', text: m.text }] });
        out({ type: 'delivered', id: m.id, mode: 'steer' });
        return;
      }
      if (/not accepted/.test(m.text)) return out({ type: 'error', message: 'The message was not accepted: busy', id: m.id });
      out({ type: 'delivered', id: m.id, mode: 'queue' });
      return begin(m);
    case 'toolResult': {
      const resume = turn?.pending.get(m.id);
      turn?.pending.delete(m.id);
      return resume?.(m.error ?? m.result, m.error !== undefined);
    }
    case 'answer': {
      const resume = turn?.approvals.get(m.callbackId);
      turn?.approvals.delete(m.callbackId);
      return resume?.(m.allow);
    }
    case 'interrupt':
      if (turn) finish('interrupted', { cause: 'interrupted' });
      return;
    case 'shutdown':
      return process.exit(0);
    default:
  }
});
process.stdin.on('end', () => process.exit(0));
