import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import type { SessionEvent } from '@syndatis-agent/session-view';

import { resolveCodingModel } from '../../../../src/services/coding/models.js';
import { CodingInput, type CodingLease, type CodingRun, type PermissionRequest } from '../../../../src/services/coding/runner.js';
import { runVibeAcp } from '../../../../src/services/coding/vibe-acp-run.js';
import { fakeVibe } from '../../../fixtures/vibe-test.js';

const token = 'test-vibe-lease';
const bridge = createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'kb_query' }] },
  }));
});
const lease: CodingLease = { instructions: 'Project instructions', token, url: '', close: async () => {} };
let fake: ReturnType<typeof fakeVibe>;

beforeAll(async () => {
  await new Promise<void>((done, fail) => bridge.once('error', fail).listen(0, '127.0.0.1', done));
  lease.url = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}/mcp`;
});
afterAll(() => new Promise<void>((done) => bridge.close(() => done())));
beforeEach(() => { fake = fakeVibe(); });
afterEach(() => {
  let chosen: string[] = [];
  let methods: string[] = [];
  try {
    chosen = fake.logged().flatMap((entry) => entry.result?.outcome?.optionId ? [entry.result.outcome.optionId as string] : []);
    methods = fake.requests().map(({ method }) => method);
  } catch { /* a test whose binary never started writes no log */ }
  fake.close();
  // A permission answer never selects `allow_always` (a remembered allow the agent stops asking about),
  // and selects only Vibe's real option ids; a run never sends `authenticate` (sign-in is the login flow's).
  expect(chosen).not.toContain('allow_always');
  for (const optionId of chosen) expect(['allow_once', 'reject_once']).toContain(optionId);
  expect(methods).not.toContain('authenticate');
});

function start(prompt: string, extra: Partial<CodingRun> = {}, permission: PermissionRequest = async () => false) {
  const events: SessionEvent[] = [];
  const input = new CodingInput();
  input.push(prompt, { images: extra.images });
  const controller = new AbortController();
  const run = runVibeAcp({ provider: 'mistral-agents', model: '', projectDirectory: fake.dir, prompt, input, access: 'workspace-write', ...extra },
    (event) => events.push(event), permission, controller.signal, lease);
  return { run, input, events, controller };
}

const paramsOf = (method: string) => fake.requests().filter((entry) => entry.method === method).map((entry) => entry.params);
const outcomes = () => fake.logged().flatMap((entry) => entry.result?.outcome ? [entry.result.outcome] : []);
const messages = (events: SessionEvent[], type: string) => events.filter((event) => event.type === type).map((event) => event.data);
const mcpServers = () => [{ type: 'http', name: 'syndatis_knowledge', url: lease.url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }];

it('opens an HTTP MCP session, applies ask and the configured model and effort, and prefaces its first prompt', async () => {
  vi.stubEnv('FAKE_USAGE_UPDATE', '1');
  const { run, events } = start('plan the work', { model: 'devstral-small-latest', effort: 'high' });
  await run;
  expect(fake.logged().find(({ argv }) => argv)?.argv).toEqual([]);
  expect(paramsOf('initialize')[0]).toMatchObject({ protocolVersion: 1 });
  // A run is not the login flow: it offers no delegated browser-auth capability.
  expect(paramsOf('initialize')[0].clientCapabilities).toEqual({});
  expect(paramsOf('session/new')).toEqual([{ cwd: fake.dir, mcpServers: mcpServers() }]);
  expect(paramsOf('session/set_config_option')).toEqual([
    { sessionId: 'sess-new', configId: 'model', value: 'small' },
    { sessionId: 'sess-new', configId: 'thinking', value: 'high' },
    { sessionId: 'sess-new', configId: 'mode', value: 'ask' },
  ]);
  expect(paramsOf('session/prompt')[0].prompt).toEqual([{ type: 'text', text: 'Project instructions\n\n---\n\nUser assignment:\nplan the work' }]);
  expect(paramsOf('session/close')).toEqual([{ sessionId: 'sess-new' }]);
  expect(messages(events, 'tool_result')).toEqual([expect.objectContaining({ name: 'todo_list' })]);
  expect(messages(events, 'coding_result')).toEqual([{ text: 'did: plan the work' }]);
  expect(fake.requests().some(({ method }) => /usage|account/.test(method))).toBe(false);
  expect(JSON.stringify(events)).not.toContain(token);
  for (const pid of fake.pids()) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
  expect(existsSync(join(fake.dir, 'conversations'))).toBe(false);
  expect(existsSync(join(fake.dir, '.synagent'))).toBe(false);
});

it.each([
  ['read', 'at=inside.txt effect=file_read', 'allow_once'], ['search', 'search-path=. effect=file_search', 'allow_once'],
  ['edit', '', 'reject_once'], ['execute', '', 'reject_once'], ['delete', '', 'reject_once'], ['move', '', 'reject_once'],
])('answers a read-only %s request %s from the earlier tool update', async (kind, location, optionId) => {
  const gate = vi.fn(async () => false);
  await start(`tool kind=${kind} ${location}`, { access: 'read-only' }, gate).run;
  expect(gate).not.toHaveBeenCalled();
  expect(outcomes()).toEqual([{ outcome: 'selected', optionId }]);
});

it.each([
  'kind=read effect=file_read at=../outside.txt', 'kind=search effect=file_search search-path=..',
  'kind=search effect=web_search at=inside.txt', 'kind=read effect=file_read',
  'kind=read at=inside.txt', 'kind=think effect=file_read at=inside.txt',
  // Vibe expands a leading `~` to a home directory in its own permission check but
  // not in the `locations` it streams, so a `~` path never auto-allows.
  'kind=read effect=file_read at=~/notes.txt', 'kind=read effect=file_read at=~',
  'kind=read effect=file_read at=~user/notes.txt', 'kind=search effect=file_search search-path=~/notes',
  'kind=search effect=file_search at=inside.txt search-path=~/notes',
])('asks the gate for %s in read-only mode', async (call) => {
  const gate = vi.fn(async () => false);
  await start(`tool ${call}`, { access: 'read-only' }, gate).run;
  expect(gate).toHaveBeenCalledOnce();
  expect(outcomes()).toEqual([{ outcome: 'selected', optionId: 'reject_once' }]);
});

it('gates a sub-agent read with no locations whose path is outside the working directory', async () => {
  const gate = vi.fn(async () => false);
  const { run, events } = start('subagent kind=read effect=file_read input={"filePath":"/etc/passwd"}', { access: 'read-only' }, gate);
  await run;
  expect(gate).toHaveBeenCalledWith('read_file', expect.objectContaining({ filePath: '/etc/passwd' }));
  expect(outcomes()).toEqual([{ outcome: 'selected', optionId: 'reject_once' }]);
  expect(messages(events, 'tool_call')).toEqual([]);
  expect(messages(events, 'tool_result')).toEqual([]);
});

it.each([
  ['read', 'subagent kind=read effect=file_read input={"filePath":"~/notes.txt"}'],
  ['search', 'subagent kind=search effect=file_search input={"path":"~/notes"}'],
])('gates a sub-agent %s with a tilde path instead of auto-allowing it', async (_kind, prompt) => {
  const gate = vi.fn(async () => false);
  await start(prompt, { access: 'read-only' }, gate).run;
  expect(gate).toHaveBeenCalledOnce();
  expect(outcomes()).toEqual([{ outcome: 'selected', optionId: 'reject_once' }]);
});


it('allows a sub-agent read in read-only mode when its effect is file_read and its path is inside', async () => {
  const gate = vi.fn(async () => false);
  const { run, events } = start('subagent kind=read effect=file_read input={"filePath":"inside.txt"}', { access: 'read-only' }, gate);
  await run;
  expect(gate).not.toHaveBeenCalled();
  expect(outcomes()).toEqual([{ outcome: 'selected', optionId: 'allow_once' }]);
  expect(messages(events, 'tool_call')).toEqual([]);
  expect(messages(events, 'tool_result')).toEqual([]);
});

it('lets the gate allow a read outside the working directory in read-only mode', async () => {
  const gate = vi.fn(async () => true);
  await start('tool kind=read effect=file_read at=../outside.txt', { access: 'read-only' }, gate).run;
  expect(gate).toHaveBeenCalledWith('Run read', expect.objectContaining({ locations: [{ path: '../outside.txt' }] }));
  expect(outcomes()).toEqual([{ outcome: 'selected', optionId: 'allow_once' }]);
});

it('refuses repeated read-only edits with a single notice', async () => {
  const gate = vi.fn(async () => false);
  const { run, input, events } = start('tool kind=edit', { access: 'read-only' }, gate);
  input.push('tool kind=execute', { priority: 'later', id: 'second' });
  await run;
  expect(gate).not.toHaveBeenCalled();
  expect(outcomes()).toEqual([
    { outcome: 'selected', optionId: 'reject_once' }, { outcome: 'selected', optionId: 'reject_once' },
  ]);
  expect(messages(events, 'notice').filter((notice: any) => notice.message.includes('read-only'))).toHaveLength(1);
});

it.each([true, false])('uses the workspace gate’s decision (%s) once', async (decision) => {
  const gate = vi.fn(async () => decision);
  await start('tool name=bash', {}, gate).run;
  // A writable run's call goes to the permission packs as the native shell call.
  expect(gate).toHaveBeenCalledWith('bash', expect.objectContaining({ command: 'ls -la' }), {
    gate: expect.objectContaining({ name: 'shell_exec', arguments: expect.objectContaining({ command: 'ls -la', vibeTool: 'bash' }) }),
  });
  expect(gate).toHaveBeenCalledTimes(1);
  expect(outcomes()).toEqual([{ outcome: 'selected', optionId: decision ? 'allow_once' : 'reject_once' }]);
});

it('cancels an approval when the CLI offers only remembered decisions, never allow_always', async () => {
  vi.stubEnv('FAKE_ONLY_ALWAYS', '1');
  await start('tool name=bash', {}, async () => true).run;
  expect(outcomes()).toEqual([{ outcome: 'cancelled' }]);
});

it('denies with reject_once when allow_once is not offered', async () => {
  vi.stubEnv('FAKE_ONLY_ALWAYS', '1');
  await start('tool name=bash', {}, async () => false).run;
  expect(outcomes()).toEqual([{ outcome: 'selected', optionId: 'reject_once' }]);
});

it('cancels a denial when the CLI offers no reject_once option', async () => {
  vi.stubEnv('FAKE_NO_REJECT', '1');
  await start('tool name=bash', {}, async () => false).run;
  expect(outcomes()).toEqual([{ outcome: 'cancelled' }]);
});

it.each([
  'tool kind=other name=syndatis_knowledge.kb_query', 'tool kind=other name=syndatis_knowledge_kb_query',
  'tool kind=other name=mcp_syndatis_knowledge.kb_query', 'tool kind=other name=mcp_syndatis_knowledge_kb_query',
  'tool kind=other name=mcp__syndatis_knowledge__kb_query', 'lazy own tool kind=other', 'tool kind=other name=kb_query',
])('allows a listed tool from the knowledge bridge (%s)', async (prompt) => {
  const gate = vi.fn(async () => false);
  await start(prompt, {}, gate).run;
  expect(gate).not.toHaveBeenCalled();
  expect(outcomes()).toEqual([{ outcome: 'selected', optionId: 'allow_once' }]);
});

it.each(['syndatis_knowledge.unknown', 'syndatis_knowledge_unknown', 'mcp_syndatis_knowledge.unknown', 'mcp__other__kb_query'])('asks about a tool outside the bridge allowlist (%s)', async (name) => {
  const gate = vi.fn(async () => false);
  await start(`tool kind=other name=${name}`, {}, gate).run;
  expect(gate).toHaveBeenCalledWith(name, expect.anything(), { gate: expect.objectContaining({ name }) });
  expect(outcomes()).toEqual([{ outcome: 'selected', optionId: 'reject_once' }]);
});

it('asks the gate about a lazy bridge-shaped call naming another server', async () => {
  const gate = vi.fn(async () => false);
  await start('tool kind=other name=call_mcp_tool input={"ServerName":"other","ToolName":"kb_query"}', {}, gate).run;
  expect(gate).toHaveBeenCalledWith('call_mcp_tool', expect.objectContaining({ ServerName: 'other' }), { gate: expect.objectContaining({ name: 'call_mcp_tool' }) });
  expect(outcomes()).toEqual([{ outcome: 'selected', optionId: 'reject_once' }]);
});

it('does not auto-approve bridge-shaped names when the HTTP bridge was not attached', async () => {
  vi.stubEnv('FAKE_HTTP_MCP', '0');
  const gate = vi.fn(async () => false);
  const { run, events } = start('own tool kind=other', {}, gate);
  await run;
  expect(gate).toHaveBeenCalledOnce();
  expect(paramsOf('session/new')[0].mcpServers).toEqual([]);
  expect(messages(events, 'notice')).toContainEqual(expect.objectContaining({ message: expect.stringContaining('HTTP MCP') }));
});

it.each(['FAKE_NO_MODE', 'FAKE_NO_ASK', 'FAKE_MODE_REFUSE'])('stops a read-only run before prompting when %s prevents setting ask', async (flag) => {
  vi.stubEnv(flag, '1');
  const { run } = start('Look around', { access: 'read-only' });
  await expect(run).rejects.toThrow('A read-only session needs ask mode');
  expect(paramsOf('session/prompt')).toEqual([]);
  expect(paramsOf('session/close')).toHaveLength(1);
});

it('warns a workspace-write run when ask mode is unavailable and omits an empty model', async () => {
  vi.stubEnv('FAKE_NO_ASK', '1');
  const { run, events } = start('Look around');
  await run;
  expect(messages(events, 'notice')).toContainEqual(expect.objectContaining({ message: expect.stringContaining('does not offer ask mode') }));
  expect(paramsOf('session/set_config_option')).toEqual([]);
  expect(paramsOf('session/prompt')).toHaveLength(1);
});

it('sends no model override when the connection has no model', async () => {
  const { run } = start('Look around', { model: '' });
  await run;
  expect(paramsOf('session/set_config_option')).toEqual([{ sessionId: 'sess-new', configId: 'mode', value: 'ask' }]);
  expect(paramsOf('session/prompt')).toHaveLength(1);
});

it('rejects an invalid effort at resolution and, if unlisted, warns before the prompt', async () => {
  const catalog = async () => ({ models: [], efforts: ['medium', 'high'] });
  expect(await resolveCodingModel('mistral-agents', undefined, 'invalid', catalog)).toMatchObject({ ok: false });
  const { run, events } = start('Look around', { effort: 'invalid' });
  await run;
  expect(paramsOf('session/set_config_option')).toEqual([{ sessionId: 'sess-new', configId: 'mode', value: 'ask' }]);
  const warned = events.findIndex((event) => event.type === 'notice'
    && String((event.data as { message?: unknown }).message).includes('does not list the effort'));
  const answered = events.findIndex((event) => event.type === 'coding_result');
  expect(warned).toBeGreaterThanOrEqual(0);
  expect(warned).toBeLessThan(answered);
  expect(paramsOf('session/prompt')).toHaveLength(1);
});

it.each([
  ['1', 'session/resume'], ['0', 'session/load'],
])('opens an existing session with resume=%s through %s', async (resume, method) => {
  vi.stubEnv('FAKE_RESUME', resume);
  const { run, events } = start('Continue', { providerSessionId: 'sess-new' });
  await run;
  expect(paramsOf(method)).toEqual([{ cwd: fake.dir, mcpServers: mcpServers(), sessionId: 'sess-new' }]);
  expect(paramsOf('session/set_config_option')).toEqual([{ sessionId: 'sess-new', configId: 'mode', value: 'ask' }]);
  expect(paramsOf('session/prompt')[0].prompt[0].text).toContain('Project instructions');
  expect(messages(events, 'message_assistant')).toEqual([{ content: 'did: Continue' }]);
});

it('advertises loadSession and opens an existing session through session/load', async () => {
  vi.stubEnv('FAKE_LOAD', '0');
  vi.stubEnv('FAKE_RESUME', '0');
  const { run } = start('Continue', { providerSessionId: 'sess-new' });
  await run;
  // loadSession is advertised even when FAKE_LOAD=0, so session/load is chosen.
  expect(paramsOf('session/load')).toEqual([{ sessionId: 'sess-new', cwd: fake.dir, mcpServers: mcpServers() }]);
  expect(paramsOf('session/new')).toEqual([]);
});

it.each([['1', 'session/resume'], ['0', 'session/load']])('falls back to a new session when Vibe answers resume=%s through %s with -32602 Session not found', async (resume, method) => {
  vi.stubEnv('FAKE_RESUME', resume);
  const { run, events } = start('Continue', { providerSessionId: 'old-bridge-id' });
  await run;
  expect(fake.requests().map(({ method: called }) => called).slice(0, 3)).toEqual(['initialize', method, 'session/new']);
  expect(messages(events, 'notice')).toContainEqual(expect.objectContaining({ message: expect.stringContaining('Session not found') }));
});

it.each(['0', '1'])('sends image blocks only when advertised (%s)', async (capability) => {
  vi.stubEnv('FAKE_IMAGES', capability);
  const { run, events } = start('What is in it?', { images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }] });
  await run;
  const prompt = paramsOf('session/prompt')[0].prompt;
  if (capability === '1') expect(prompt[0]).toEqual({ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' });
  else {
    expect(prompt).toEqual([{ type: 'text', text: expect.stringContaining('which Mistral Agents cannot receive') }]);
    expect(messages(events, 'notice')).toHaveLength(1);
  }
});

it('queues a message sent during a turn and delivers it as its own turn after that one ends', async () => {
  vi.stubEnv('FAKE_TURN_MS', '500');
  const { input, events, run } = start('First');
  await vi.waitFor(() => expect(paramsOf('session/prompt')).toHaveLength(1));
  input.push('also this', { priority: 'next', id: 's1' });
  input.push('and then that', { priority: 'later', id: 'q1' });
  await new Promise((resolve) => setTimeout(resolve, 150));
  // Still one prompt in flight: no concurrent session/prompt is ever sent.
  expect(paramsOf('session/prompt')).toHaveLength(1);
  expect(messages(events, 'coding_delivered')).toEqual([]);
  await run;
  expect(messages(events, 'coding_delivered')).toEqual([
    { ids: ['s1'], mode: 'queue' }, { ids: ['q1'], mode: 'queue' },
  ]);
  const firstResult = events.findIndex((event) => event.type === 'coding_result');
  const firstDelivered = events.findIndex((event) => event.type === 'coding_delivered');
  expect(firstDelivered).toBeGreaterThan(firstResult);
  expect(paramsOf('session/prompt').map(({ prompt }) => prompt[prompt.length - 1].text)).toEqual([
    expect.stringContaining('First'), 'also this', 'and then that',
  ]);
  expect(messages(events, 'message_assistant').map((m: any) => m.content)).toEqual([
    'did: First', 'did: also this', 'did: and then that',
  ]);
  expect(fake.logged().flatMap((entry) => entry.error?.code === undefined ? [] : [entry.error.code])).not.toContain(-31010);
});

it('fails the turn on Vibe’s allowance error (-31001), sends nothing again, and hands back what waited', async () => {
  vi.stubEnv('FAKE_TURN_MS', '300');
  const { input, events, run } = start('over the quota');
  await vi.waitFor(() => expect(paramsOf('session/prompt')).toHaveLength(1));
  input.push('then this', { priority: 'next', id: 'q1' });
  await expect(run).rejects.toThrow("You're out of Vibe allowance.");
  expect(paramsOf('session/prompt')).toHaveLength(1);
  expect(messages(events, 'coding_result')).toEqual([expect.objectContaining({ failed: true })]);
  expect(messages(events, 'coding_undelivered')).toEqual([{ ids: ['q1'], error: "You're out of Vibe allowance." }]);
});

it('fails the turn on Vibe’s plan-upgrade error (-31012), sends nothing again, and hands back what waited', async () => {
  vi.stubEnv('FAKE_TURN_MS', '300');
  const { input, events, run } = start('needs an upgrade');
  await vi.waitFor(() => expect(paramsOf('session/prompt')).toHaveLength(1));
  input.push('then this', { priority: 'later', id: 'q1' });
  await expect(run).rejects.toThrow('This model requires a plan upgrade');
  expect(paramsOf('session/prompt')).toHaveLength(1);
  expect(messages(events, 'coding_result')).toEqual([expect.objectContaining({ failed: true })]);
  expect(messages(events, 'coding_undelivered')).toEqual([{ ids: ['q1'], error: 'This model requires a plan upgrade. Pick another model.' }]);
});

it('refuses retry for Vibe allowance and plan-upgrade error codes', async () => {
  const { refusesRetry } = await import('../../../../src/services/coding/acp-run-support.js');
  const { AcpError } = await import('../../../../src/services/agent/acp-peer.js');
  expect(refusesRetry(new AcpError("You're out of Vibe allowance.", -31001))).toBe(true);
  expect(refusesRetry(new AcpError('This model requires a plan upgrade.', -31012))).toBe(true);
  expect(refusesRetry(new AcpError('internal failure', -32603))).toBe(false);
});

it('keeps going after a turn that failed for another reason, with what waited', async () => {
  vi.stubEnv('FAKE_TURN_MS', '300');
  const { input, events, run } = start('please fail');
  await vi.waitFor(() => expect(paramsOf('session/prompt')).toHaveLength(1));
  input.push('then this', { priority: 'later', id: 'q1' });
  await run;
  expect(paramsOf('session/prompt')).toHaveLength(2);
  expect(messages(events, 'coding_result')).toEqual([expect.objectContaining({ failed: true }), { text: 'did: then this' }]);
});

it('sends the preface only with the first turn after a message was queued', async () => {
  vi.stubEnv('FAKE_TURN_MS', '220');
  const { run, input, events } = start('First');
  input.push('Second', { priority: 'next', id: 'queued' });
  await run;
  expect(paramsOf('session/prompt').map(({ prompt }) => prompt[0].text)).toEqual([
    expect.stringContaining('Project instructions'), 'Second',
  ]);
  expect(messages(events, 'coding_delivered')).toEqual([{ ids: ['queued'], mode: 'queue' }]);
});

it('re-applies ask mode when Vibe pushes a config_option_update in a read-only run', async () => {
  vi.stubEnv('FAKE_TURN_MS', '300');
  const { run, events } = start('config-update', { access: 'read-only' });
  await run;
  expect(paramsOf('session/set_config_option').filter((params: any) => params.configId === 'mode')).toEqual([
    { sessionId: 'sess-new', configId: 'mode', value: 'ask' },
    { sessionId: 'sess-new', configId: 'mode', value: 'ask' },
  ]);
  expect(messages(events, 'coding_result')).toEqual([{ text: 'did: config-update' }]);
});

it('waits until setup finishes before enforcing ask on config_option_update', async () => {
  vi.stubEnv('FAKE_CONFIG_UPDATE_ON_MODEL', '1');
  const { run, events } = start('Look around', { access: 'read-only', model: 'small' });
  await run;
  expect(paramsOf('session/set_config_option').filter((params: any) => params.configId === 'mode')).toEqual([
    { sessionId: 'sess-new', configId: 'mode', value: 'ask' },
  ]);
  expect(messages(events, 'notice')).toEqual([]);
});

it('re-applies ask when another mode drift arrives in the same chunk as the set_config_option reply', async () => {
  vi.stubEnv('FAKE_TURN_MS', '400');
  vi.stubEnv('FAKE_CONFIG_UPDATE_BATCH', '1');
  const { run, events } = start('config-update', { access: 'read-only' });
  await run;
  expect(paramsOf('session/set_config_option').filter((params: any) => params.configId === 'mode')).toEqual([
    { sessionId: 'sess-new', configId: 'mode', value: 'ask' },
    { sessionId: 'sess-new', configId: 'mode', value: 'ask' },
    { sessionId: 'sess-new', configId: 'mode', value: 'ask' },
  ]);
  expect(messages(events, 'coding_result')).toEqual([{ text: 'did: config-update' }]);
});

it('re-applies ask mode when Vibe pushes a config_option_update in workspace-write, and warns once if locked', async () => {
  vi.stubEnv('FAKE_TURN_MS', '300');
  const { run, events } = start('config-update', { access: 'workspace-write' });
  await run;
  expect(paramsOf('session/set_config_option').filter((params: any) => params.configId === 'mode')).toHaveLength(2);
  expect(messages(events, 'notice')).toEqual([]);

  const locked = start('config-update-locked', { access: 'workspace-write' });
  await locked.run;
  expect(messages(locked.events, 'notice').filter((n: any) => String(n.message).includes('without asking Syndatis'))).toHaveLength(1);
});

it('ends a read-only run when ask mode cannot be re-applied after a config_option_update', async () => {
  const { run, events } = start('config-update-locked', { access: 'read-only' });
  await expect(run).rejects.toThrow('A read-only session needs ask mode.');
  expect(paramsOf('session/set_config_option').filter((params: any) => params.configId === 'mode')).toHaveLength(2);
  expect(messages(events, 'notice')).toContainEqual(expect.objectContaining({ level: 'error', message: expect.stringContaining('ask mode') }));
});

it('reports a Vibe refusal error (-31005) as declined, not a failed turn', async () => {
  vi.stubEnv('FAKE_REFUSAL', '1');
  const { run, events } = start('Try this');
  await run;
  expect(messages(events, 'notice')).toContainEqual(expect.objectContaining({ message: 'Mistral Vibe declined to continue this turn.' }));
  expect(messages(events, 'coding_result')).toEqual([{ text: expect.stringContaining('Try this') }]);
});

it.each([
  ['stop=max_tokens', /output limit/],
  ['stop=max_turn_requests', /limit of model requests/],
])('reports the %s stop reason without failing the turn', async (word, message) => {
  const { run, events } = start(word);
  await run;
  expect(messages(events, 'notice')).toContainEqual(expect.objectContaining({ message: expect.stringMatching(message) }));
  expect(messages(events, 'coding_result')).toEqual([{ text: expect.stringContaining('did:') }]);
});

it('cancels a prompt, returns queued messages and closes and reaps the child', async () => {
  vi.stubEnv('FAKE_TURN_MS', '5000');
  const { run, controller, input, events } = start('Wait');
  await vi.waitFor(() => expect(paramsOf('session/prompt')).toHaveLength(1));
  input.push('Queued', { priority: 'next', id: 'queued' });
  controller.abort();
  await run;
  expect(paramsOf('session/cancel')).toEqual([{ sessionId: 'sess-new' }]);
  expect(paramsOf('session/close')).toEqual([{ sessionId: 'sess-new' }]);
  expect(messages(events, 'coding_undelivered')).toEqual([{ ids: ['queued'], error: 'stopped' }]);
  for (const pid of fake.pids()) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
});

it('reports signed-out status without authenticating or trying to create a fresh session after a signed-out resume', async () => {  vi.stubEnv('FAKE_AUTH_FAIL', '1');
  await expect(start('Continue', { providerSessionId: 'saved' }).run).rejects.toThrow('Sign in from the Mistral Agents connection');
  expect(fake.requests().map(({ method }) => method)).toEqual(['initialize', 'session/resume']);
});

it('reports signed-out status on a new session without authenticating', async () => {
  vi.stubEnv('FAKE_AUTH_FAIL', '1');
  await expect(start('Hello').run).rejects.toThrow('Sign in from the Mistral Agents connection');
  expect(fake.requests().map(({ method }) => method)).toEqual(['initialize', 'session/new']);
});

it('sends no session/close when Vibe does not advertise it', async () => {
  vi.stubEnv('FAKE_CLOSE', '0');
  const { run } = start('Hello');
  await run;
  expect(paramsOf('session/close')).toEqual([]);
  for (const pid of fake.pids()) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
});

it('reports a missing vibe-acp executable', async () => {
  vi.stubEnv('SYNDATIS_VIBE_BIN', join(fake.dir, 'missing'));
  await expect(start('Ask').run).rejects.toThrow(new Error(`The Mistral Vibe CLI (vibe-acp) at ${join(fake.dir, 'missing')} (SYNDATIS_VIBE_BIN) was not found.`));
});

it('keeps the bridge token out of the error the child leaves when it dies printing it', async () => {
  const { run, events } = start('leak token');
  await expect(run).rejects.toThrow('Mistral Vibe exited (3). auth was Bearer [hidden]');
  expect(JSON.stringify(events)).not.toContain(token);
  for (const pid of fake.pids()) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
});

it('cancels a permission request still waiting on the user when the run is stopped, and reaps the child', async () => {
  vi.stubEnv('FAKE_TURN_MS', '500');
  const gate = vi.fn(() => new Promise<boolean>(() => {}));
  const { run, controller } = start('tool name=bash', {}, gate);
  await vi.waitFor(() => expect(gate).toHaveBeenCalledOnce());
  controller.abort();
  await run;
  expect(outcomes()).toEqual([{ outcome: 'cancelled' }]);
  for (const pid of fake.pids()) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
});

it('joins the chunks of one streamed message and starts a new message when its id changes', async () => {
  const { run, events } = start('two messages');
  await run;
  expect(messages(events, 'message_assistant')).toEqual([{ content: 'first part' }, { content: 'second' }]);
});

it('warns and keeps going when Vibe refuses the model the connection names', async () => {
  vi.stubEnv('FAKE_MODEL_REFUSE', '1');
  const { run, events } = start('Look around', { model: 'retired-model' });
  await run;
  expect(paramsOf('session/set_config_option')).toEqual([
    { sessionId: 'sess-new', configId: 'model', value: 'retired-model' },
    { sessionId: 'sess-new', configId: 'mode', value: 'ask' },
  ]);
  expect(messages(events, 'notice')).toContainEqual(expect.objectContaining({
    message: 'Mistral Vibe did not take the model “retired-model”: Model not available',
  }));
  expect(messages(events, 'coding_result')).toEqual([{ text: 'did: Look around' }]);
});
