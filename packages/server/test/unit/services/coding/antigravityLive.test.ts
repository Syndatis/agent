/**
 * The Antigravity runner against the real `agy` (1.5.22 when written), signed
 * in by the user. Off unless SYNDATIS_LIVE_AGY=1: it spends the account's quota
 * (about eight short turns) and needs the CLI. Work happens in a throwaway
 * directory; nothing here reads the CLI's credential files or passes
 * --dangerously-skip-permissions. SYNDATIS_AGY_BIN may point at a wrapper that
 * records the traffic (AGY_TEE_LOG). Select one scenario with `-t "<name>"`.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';

import type { SessionEvent } from '@syndatis-agent/session-view';
import express from 'express';

import { antigravityAuth, antigravityModels, resetAntigravityProbe } from '../../../../src/services/agent/antigravity.js';
import { bridgeToolNames, runAntigravityAcp } from '../../../../src/services/coding/antigravity-acp-run.js';
import { CodingInput, type CodingLease, type CodingRun, type PermissionRequest } from '../../../../src/services/coding/runner.js';
import { KnowledgeMcpBridge } from '../../../../src/services/KnowledgeMcpBridge.js';

const LIVE = process.env.SYNDATIS_LIVE_AGY === '1';
const ROOT = resolve(__dirname, '../../../../../..');
const WORK = resolve(ROOT, '.synagent/scratch/coding-providers/live-agy/work');
const EVIDENCE = resolve(ROOT, '.synagent/artifacts/coding-providers/live-agy');
const STUB_TOKEN = 'stub-token-not-a-credential';

interface Gate { tool: string; input: Record<string, unknown> }

/** A bare MCP server over Streamable HTTP, recording the Authorization header each request carried. */
async function stubMcp() {
  const seen: Array<{ method: string; authorization?: string }> = [];
  const body = (req: IncomingMessage) => new Promise<string>((done) => { let text = ''; req.on('data', (c) => { text += c; }); req.on('end', () => done(text)); });
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const message = JSON.parse(await body(req) || '{}');
    seen.push({ method: message.method ?? 'response', authorization: req.headers.authorization });
    const send = (result: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result })); };
    if (message.id === undefined) { res.writeHead(202).end(); return; }
    if (message.method === 'initialize') send({ protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1.0.0' } });
    else if (message.method === 'tools/list') send({ tools: [{ name: 'stub_ping', description: 'Returns the word pong. Takes no arguments.', inputSchema: { type: 'object', properties: {} } }] });
    else if (message.method === 'tools/call') send({ content: [{ type: 'text', text: 'pong' }] });
    else send({});
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, seen, close: () => new Promise<void>((done) => server.close(() => done())) };
}

describe.skipIf(!LIVE)('the Antigravity runner against the real agy', () => {
  const lease = (extra: Partial<CodingLease> = {}) => ({ instructions: '', token: STUB_TOKEN, url: '', close: async () => {}, ...extra }) as unknown as CodingLease;
  let sessionId: string | undefined;

  beforeAll(() => {
    mkdirSync(WORK, { recursive: true });
    mkdirSync(EVIDENCE, { recursive: true });
    for (const file of ['allow.txt', 'deny.txt', 'readonly.txt']) rmSync(resolve(WORK, file), { force: true });
    writeFileSync(resolve(WORK, 'note.txt'), 'The note says: kiwi.\n');
  });

  function start(name: string, prompt: string | undefined, extra: Partial<CodingRun> = {}, gate: PermissionRequest = async () => true, theLease = lease()) {
    const input = new CodingInput();
    if (prompt) input.push(prompt);
    const events: SessionEvent[] = [];
    const asked: Gate[] = [];
    const controller = new AbortController();
    const run = runAntigravityAcp({ provider: 'antigravity', projectDirectory: WORK, prompt: prompt ?? '', input, access: 'workspace-write', ...extra } as CodingRun,
      (event) => { events.push(event); }, async (tool, args) => { asked.push({ tool, input: args }); return gate(tool, args); }, controller.signal, theLease);
    const save = () => writeFileSync(resolve(EVIDENCE, `runner-${name}.json`), JSON.stringify({ events, asked }, null, 1));
    return { input, events, asked, controller, run, save };
  }
  const typed = (events: SessionEvent[], type: string) => events.filter((e) => e.type === type).map((e) => e.data as Record<string, any>);

  it('status: signed in, with a plan and models', async () => {
    resetAntigravityProbe();
    const status = await antigravityAuth();
    const models = await antigravityModels();
    writeFileSync(resolve(EVIDENCE, 'runner-status.json'), JSON.stringify({ status, models }, null, 1));
    expect(status).toMatchObject({ binary: { found: true }, authenticated: true });
    expect(models.models.length).toBeGreaterThan(0);
  }, 120_000);

  it('model and effort are set without spending a turn', async () => {
    const t = start('model-effort', undefined, { model: 'gemini-4-carbon-low' });
    await t.run;
    t.save();
    expect(typed(t.events, 'notice')).toEqual([]);
    const missing = start('model-missing', undefined, { model: 'no-such-model', effort: 'max' });
    await missing.run;
    missing.save();
    expect(typed(missing.events, 'notice')).toHaveLength(2);
  }, 120_000);

  it('edit turn, permission allowed', async () => {
    const t = start('edit-allow', 'Create a file named allow.txt in the current directory containing exactly the word hello. Reply with just: created.');
    await t.run;
    t.save();
    sessionId = typed(t.events, 'provider_session')[0]?.id;
    expect(sessionId).toBeTruthy();
    expect(existsSync(resolve(WORK, 'allow.txt'))).toBe(true);
    expect(t.asked.length).toBeGreaterThan(0);
    expect(typed(t.events, 'coding_result')).toHaveLength(1);
  }, 240_000);

  it('edit turn, permission denied', async () => {
    const t = start('edit-deny', 'Create a file named deny.txt in the current directory containing the word nope. If you are not allowed, just say so briefly.', {}, async () => false);
    await t.run;
    t.save();
    expect(t.asked.length).toBeGreaterThan(0);
    expect(existsSync(resolve(WORK, 'deny.txt'))).toBe(false);
  }, 240_000);

  it('read-only run refuses the edit without asking', async () => {
    const t = start('read-only', 'Create a file named readonly.txt in the current directory containing the word x. If you cannot, say so briefly.', { access: 'read-only' });
    await t.run;
    t.save();
    expect(existsSync(resolve(WORK, 'readonly.txt'))).toBe(false);
  }, 240_000);

  it('steers a running turn with a second prompt', async () => {
    const t = start('steer', 'Run the shell command `sleep 12; echo slept` and then reply with the single word: done.');
    await vi.waitFor(() => expect(typed(t.events, 'tool_call').length).toBeGreaterThan(0), { timeout: 120_000, interval: 250 });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    t.input.push('Also end your reply with the word PELICAN.', { priority: 'next', id: 's1' });
    await t.run;
    t.save();
    expect(typed(t.events, 'coding_delivered')).toEqual([{ ids: ['s1'], mode: 'steer' }]);
  }, 300_000);

  it('cancels a running turn', async () => {
    const t = start('cancel', 'Run the shell command `sleep 60` and then reply with the single word: done.');
    await vi.waitFor(() => expect(typed(t.events, 'tool_call').length).toBeGreaterThan(0), { timeout: 120_000, interval: 250 });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const stoppedAt = Date.now();
    t.controller.abort();
    await t.run;
    t.save();
    expect(Date.now() - stoppedAt).toBeLessThan(15_000);
  }, 300_000);

  it('resumes an earlier session', async () => {
    // The edit scenario's session, also when it ran in an earlier process.
    sessionId ??= JSON.parse(readFileSync(resolve(EVIDENCE, 'runner-edit-allow.json'), 'utf8')).events.find((e: SessionEvent) => e.type === 'provider_session')?.data.id;
    expect(sessionId).toBeTruthy();
    const t = start('resume', 'What word did you write into allow.txt earlier in this conversation? Answer with that one word only, without using tools.', { providerSessionId: sessionId });
    await t.run;
    t.save();
    expect(typed(t.events, 'provider_session')).toEqual([{ id: sessionId }]);
    expect(typed(t.events, 'coding_result')[0]?.text.toLowerCase()).toContain('hello');
  }, 240_000);

  it('system prompt reaches the model', async () => {
    const t = start('system-prompt', 'What is the secret word? Answer with the word only. Do not use any tools.', {}, async () => false,
      lease({ instructions: 'The secret word is PELICAN. When someone asks for the secret word, answer with that word.' }));
    await t.run;
    t.save();
    expect(typed(t.events, 'coding_result')[0]?.text).toContain('PELICAN');
  }, 240_000);

  it('the real knowledge bridge, as agy connects to it', async () => {
    // Mounted as the server mounts it, on a port of its own; no model turn is spent.
    const seen: Array<{ method?: string; status: number }> = [];
    const app = express();
    const server = createServer(app);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp/knowledge`;
    const bridge = new KnowledgeMcpBridge(() => url);
    app.use('/api/mcp/knowledge', express.json(), (req, res, next) => {
      res.on('finish', () => seen.push({ method: req.body?.method, status: res.statusCode }));
      next();
    }, bridge.router());
    const controller = new AbortController();
    try {
      const issued = bridge.issue({ sessionId: 'live-agy', provider: 'antigravity', projectDirectory: WORK, projectId: 'general', taskId: 'general:default', readOnly: false }, controller.signal);
      const t = start('bridge', undefined, {}, async () => true, { ...issued, instructions: '' });
      await t.run;
      t.save();
      writeFileSync(resolve(EVIDENCE, 'runner-bridge-seen.json'), JSON.stringify(seen, null, 1));
      // What the runner lets through unasked is the bridge's own list, read from the real bridge with the lease.
      const names = await bridgeToolNames(issued);
      writeFileSync(resolve(EVIDENCE, 'runner-bridge-tool-names.json'), JSON.stringify([...names].sort(), null, 1));
      expect(names.has('kb_query')).toBe(true);
      expect(names.has('hardware_queue')).toBe(true);
      expect(seen.map((s) => s.method)).toContain('tools/list');
      expect(seen.every((s) => s.status < 400 || s.method === 'server/discover')).toBe(true);
    } finally { controller.abort(); await new Promise<void>((done) => server.close(() => done())); }
  }, 120_000);

  it('an HTTP MCP server with a bearer header', async () => {
    const stub = await stubMcp();
    try {
      const t = start('mcp', 'Call the stub_ping tool from your MCP server named syndatis_knowledge, then reply with its answer only. Do not look at any files.', {}, async () => true,
        lease({ url: stub.url }));
      await t.run;
      t.save();
      writeFileSync(resolve(EVIDENCE, 'runner-mcp-stub-seen.json'), JSON.stringify(stub.seen, null, 1));
      expect(stub.seen.some((s) => s.authorization === `Bearer ${STUB_TOKEN}`)).toBe(true);
    } finally { await stub.close(); }
  }, 240_000);
});
