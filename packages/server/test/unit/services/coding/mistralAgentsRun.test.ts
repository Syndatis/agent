/**
 * A Mistral Agents run (mistral-agents-run.ts) against a stand-in for the Python
 * bridge that speaks the same line protocol: a turn and its answer, the file and
 * shell tools run in the project behind the permission gate, the SDK's own
 * approval, a message steered into the running turn and one queued behind it,
 * a stop, a failed turn, a missing uv or key, and resuming a saved conversation.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { ConnectionService } from '@syndatis-agent/core/services';
import type { SessionEvent } from '@syndatis-agent/session-view';

import { repairHistory, runMistralAgents, shownInput, codingTools } from '../../../../src/services/coding/mistral-agents-run.js';
import { CodingInput, type CodingLease, type CodingRun, type PermissionRequest } from '../../../../src/services/coding/runner.js';

const FAKE = resolve(__dirname, '../../../fixtures/fake-mistral-agents-bridge.mjs');
const KEY = 'sk-test-key-0123456789';
let dir: string;
let project: string;
let home: string;
let logFile: string;
let envFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mistral-agents-'));
  project = join(dir, 'project');
  home = join(dir, 'home');
  mkdirSync(project);
  writeFileSync(join(project, 'note.txt'), 'hello from the note\n');
  logFile = join(dir, 'bridge.log');
  envFile = join(dir, 'bridge-env.json');
  vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', `"${process.execPath}" "${FAKE}"`);
  vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_DIR', home);
  vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_GRACE_MS', '100');
  vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_IDLE_MS', '250');
  vi.stubEnv('MISTRAL_API_KEY', KEY);
  vi.stubEnv('SESSION_SECRET', 'server-secret-that-must-not-reach-the-bridge');
  vi.stubEnv('FAKE_LOG', logFile);
  vi.stubEnv('FAKE_ENV_LOG', envFile);
  // A run with no connection looks through the saved ones: keep the user's own out of the test.
  vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const lease = { instructions: 'KNOWLEDGE', token: 'lease-token-for-the-knowledge-bridge', url: 'http://127.0.0.1:4040/api/mcp/knowledge', close: async () => {} } as unknown as CodingLease;
const sent = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>) : []);
const typed = (events: SessionEvent[], type: string) => events.filter((e) => e.type === type).map((e) => e.data as Record<string, any>);
const assistant = (events: SessionEvent[]) => typed(events, 'message_assistant').map((m) => m.content);

function start(prompt: string | undefined, extra: Partial<CodingRun> = {}, permission: PermissionRequest = async () => true, leaseOverride: CodingLease = lease) {
  const input = new CodingInput();
  if (prompt) input.push(prompt);
  const events: SessionEvent[] = [];
  const controller = new AbortController();
  const run = runMistralAgents({ provider: 'mistral-agents', projectDirectory: project, prompt: prompt ?? '', input, access: 'workspace-write', ...extra } as CodingRun,
    (event) => { events.push(event); }, permission, controller.signal, leaseOverride);
  return { input, events, controller, run };
}

describe('a Mistral Agents run', () => {
  it('runs a turn, reports it, keeps the process for the next message, then ends once nothing follows', async () => {
    const { events, run } = start('Build it');
    await run;
    expect(typed(events, 'provider_session')).toEqual([{ id: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
    expect(assistant(events)).toEqual(['did: Build it']);
    expect(typed(events, 'coding_result')).toEqual([{ text: 'did: Build it' }]);
    // Interactive: the session reads finished while the process waits.
    expect(typed(events, 'coding_turn_end')).toEqual([{ background: [] }]);
    expect(events.map((e) => e.type).indexOf('coding_result')).toBeLessThan(events.map((e) => e.type).indexOf('coding_turn_end'));
    expect(sent().map((m) => m.type)).toEqual(['start', 'message', 'shutdown']);
  });

  it('starts the bridge with the model, the tools, the knowledge server and the instructions, and keeps secrets out of argv', async () => {
    const { run } = start('Hi', { model: 'mistral-medium-latest', effort: 'high' });
    await run;
    const begin = sent()[0];
    expect(begin).toMatchObject({
      type: 'start', model: 'mistral-medium-latest', effort: 'high', cwd: project, maxIterations: 500,
      mcp: [{ name: 'syndatis_knowledge', url: 'http://127.0.0.1:4040/api/mcp/knowledge', headerEnv: { Authorization: 'SYNDATIS_KB_MCP_AUTHORIZATION' } }],
      askTools: ['fs_write', 'fs_edit', 'shell_exec'],
    });
    expect(begin.tools.map((t: { name: string }) => t.name)).toEqual(['fs_read', 'fs_search', 'fs_write', 'fs_edit', 'fs_glob', 'shell_exec']);
    expect(begin.tools[0]).toMatchObject({ schema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } } });
    expect(begin.instructions).toContain(project);
    expect(begin.instructions).toContain('KNOWLEDGE');
    expect(begin.history).toBeUndefined();
    const started = JSON.parse(readFileSync(envFile, 'utf8')) as { argv: string[]; cwd: string; env: Record<string, string> };
    expect(started.env.MISTRAL_API_KEY).toBe(KEY);
    expect(started.env.SYNDATIS_KB_MCP_AUTHORIZATION).toBe('Bearer lease-token-for-the-knowledge-bridge');
    expect(started.env.AGENTS_SDK_TELEMETRY_ENABLED).toBe('0');
    expect(started.env.SESSION_SECRET).toBeUndefined();
    expect(JSON.stringify(started.argv)).not.toContain(KEY);
    // Neither the project nor the server's directory: the bridge's own.
    expect(started.cwd).not.toBe(project);
  });

  it('runs the default model when none is chosen, and says so when an effort is not one the SDK knows', async () => {
    const { events, run } = start('Hi', { effort: 'ultra' });
    await run;
    expect(sent()[0]).toMatchObject({ model: 'mistral-large-4' });
    expect(sent()[0].effort).toBeUndefined();
    expect(typed(events, 'notice').map((n) => n.message)).toContain('Mistral Agents takes no effort "ultra"; it runs at the model\'s default.');
  });

  it('a read-only run offers the reading tools only and refuses a change the model tries anyway', async () => {
    const asked: string[] = [];
    const { events, run } = start('This needs write', { access: 'read-only' }, async (tool) => { asked.push(tool); return true; });
    await run;
    const begin = sent()[0];
    expect(begin.tools.map((t: { name: string }) => t.name)).toEqual(['fs_read', 'fs_search', 'fs_glob']);
    expect(begin.askTools).toEqual([]);
    expect(asked).toEqual([]);
    expect(existsSync(join(project, 'out.txt'))).toBe(false);
    expect(sent().find((m) => m.type === 'toolResult')).toMatchObject({ error: expect.stringContaining('read-only') });
    expect(typed(events, 'notice').map((n) => n.message)).toContain('Read-only: Mistral Agents has fs_read, fs_search, fs_glob only, and no shell, so it cannot run commands.');
  });

  it('runs a reading tool in the project directory without asking, and relays the call and its result', async () => {
    const asked: string[] = [];
    const { events, run } = start('This needs read', {}, async (tool) => { asked.push(tool); return true; });
    await run;
    expect(asked).toEqual([]);
    expect(typed(events, 'tool_call')).toEqual([{ id: 'call-1', name: 'fs_read', arguments: { path: 'note.txt' } }]);
    const result = typed(events, 'tool_result')[0];
    expect(result).toMatchObject({ id: 'call-1', name: 'fs_read' });
    expect(sent().find((m) => m.type === 'toolResult')).toMatchObject({ id: 'cb-1', result: expect.stringContaining('hello from the note') });
  });

  it('asks before a change, and writes the file only when the user allows it', async () => {
    const asked: Array<[string, Record<string, unknown>]> = [];
    const { run } = start('This needs write', {}, async (tool, args) => { asked.push([tool, args]); return true; });
    await run;
    expect(asked).toEqual([['fs_write', { path: 'out.txt', content: 'written' }]]);
    expect(readFileSync(join(project, 'out.txt'), 'utf8')).toBe('written');
    expect(sent().find((m) => m.type === 'toolResult')).toMatchObject({ result: expect.stringContaining('"ok": true') });
  });

  it('a refused change is not made, and the model is told so', async () => {
    const { events, run } = start('This needs write', {}, async () => false);
    await run;
    expect(existsSync(join(project, 'out.txt'))).toBe(false);
    expect(sent().find((m) => m.type === 'toolResult')).toMatchObject({ error: 'The user refused this call.' });
    expect(assistant(events)).toEqual(['write: error The user refused this call.']);
  });

  it('runs a command in the project behind the same question, with long text cut in what the user is shown', async () => {
    const asked: Array<[string, Record<string, unknown>]> = [];
    const { run } = start('This needs shell', {}, async (tool, args) => { asked.push([tool, args]); return true; });
    await run;
    expect(asked).toEqual([['shell_exec', { command: 'echo hi-from-shell' }]]);
    expect(sent().find((m) => m.type === 'toolResult')?.result).toContain('hi-from-shell');
    const shown = shownInput({ path: 'a', content: 'x'.repeat(5_000) });
    expect(shown.path).toBe('a');
    expect(shown.content.startsWith('x'.repeat(1_000))).toBe(true);
    expect(shown.content).toContain('… [3500 of 5000 characters not shown] …');
    expect(shown.content.endsWith('x'.repeat(500))).toBe(true);
  });

  it('shows the end of a long command as well as its start, so padding cannot hide what comes last', async () => {
    const asked: Array<Record<string, unknown>> = [];
    const exact: Array<Record<string, unknown> | undefined> = [];
    const { run } = start('This needs padded shell', {}, async (_tool, args, call) => { asked.push(args); exact.push(call?.arguments); return false; });
    await run;
    // A gate that grades the call gets the command as it would run, not the cut copy shown to the user.
    expect(String(exact[0]?.command)).toHaveLength('echo start'.length + 5000 + '; touch tail.txt'.length);
    const command = String(asked[0].command);
    expect(command.startsWith('echo start')).toBe(true);
    expect(command).toContain('characters not shown');
    expect(command.endsWith('; touch tail.txt')).toBe(true);
    // Strings inside objects and lists are cut too, and short ones are left alone.
    expect(shownInput({ env: { A: 'y'.repeat(3_000) }, list: ['short', 'z'.repeat(3_000)], n: 3 })).toEqual({
      env: { A: expect.stringContaining('of 3000 characters not shown') }, list: ['short', expect.stringContaining('of 3000 characters not shown')], n: 3,
    });
  });

  it("an approval the SDK asks for is put to the user once; the call that follows does not ask again", async () => {
    const asked: string[] = [];
    const { run } = start('This needs approval', {}, async (tool) => { asked.push(tool); return true; });
    await run;
    expect(asked).toEqual(['fs_write']);
    expect(sent().find((m) => m.type === 'answer')).toMatchObject({ callbackId: 'ap-1', allow: true });
    expect(readFileSync(join(project, 'out.txt'), 'utf8')).toBe('approved');
  });

  it("a refused SDK approval is answered no, and the call never reaches the project", async () => {
    const { events, run } = start('This needs approval', {}, async () => false);
    await run;
    expect(sent().find((m) => m.type === 'answer')).toMatchObject({ allow: false });
    expect(existsSync(join(project, 'out.txt'))).toBe(false);
    expect(assistant(events)).toEqual(['approval: denied']);
  });

  it('answers a call to a tool it does not have, and one with arguments the schema refuses, as errors', async () => {
    const unknown = start('This needs unknown');
    await unknown.run;
    expect(sent().find((m) => m.type === 'toolResult')).toMatchObject({ error: expect.stringContaining('fs_delete is not a tool of this run') });
    writeFileSync(logFile, '');
    const bad = start('This needs bad');
    await bad.run;
    expect(sent().find((m) => m.type === 'toolResult')).toMatchObject({ error: expect.stringContaining('Invalid arguments for fs_read') });
  });

  it('steers a message into the running turn and queues another behind it', async () => {
    vi.stubEnv('FAKE_TURN_MS', '400');
    const { input, events, run } = start('First');
    await vi.waitFor(() => expect(sent().some((m) => m.type === 'message')).toBe(true));
    input.push('also this', { priority: 'next', id: 's1' });
    input.push('and then that', { priority: 'later', id: 'q1' });
    await run;
    expect(typed(events, 'coding_delivered')).toEqual([{ ids: ['s1'], mode: 'steer' }, { ids: ['q1'], mode: 'queue' }]);
    expect(assistant(events)).toEqual(['did: First + also this', 'did: and then that']);
    // The queued message went out only after the first turn ended.
    const types = events.map((e) => e.type);
    expect(types.indexOf('coding_result')).toBeLessThan(types.indexOf('coding_delivered', types.indexOf('coding_delivered') + 1));
    expect(sent().filter((m) => m.type === 'message').map((m) => [m.id, m.text])).toEqual([['run-1', 'First'], ['s1', 'also this'], ['q1', 'and then that']]);
  });

  it('a steer the turn ended before it arrived starts the next turn, and the session reads running again', async () => {
    vi.stubEnv('FAKE_TURN_MS', '400');
    const { input, events, run } = start('First');
    await vi.waitFor(() => expect(sent().some((m) => m.type === 'message')).toBe(true));
    input.push('a late one', { priority: 'next', id: 's2' });
    await run;
    expect(typed(events, 'coding_delivered')).toEqual([{ ids: ['s2'], mode: 'queue' }]);
    expect(assistant(events).at(-1)).toBe('did: a late one');
    const types = events.map((e) => e.type);
    expect(types.indexOf('coding_turn_end')).toBeLessThan(types.indexOf('coding_turn_start'));
    expect(typed(events, 'coding_turn_start')).toHaveLength(1);
    expect(typed(events, 'coding_turn_end')).toHaveLength(2);
  });

  it('a queued message taken back before its turn never goes out', async () => {
    vi.stubEnv('FAKE_TURN_MS', '300');
    const { input, run } = start('First');
    await vi.waitFor(() => expect(sent().some((m) => m.type === 'message')).toBe(true));
    input.push('not this', { priority: 'later', id: 'q1' });
    input.cancel('q1');
    await run;
    expect(sent().filter((m) => m.type === 'message')).toHaveLength(1);
  });

  it('a message sent while the run waits for one starts the next turn in the same process', async () => {
    const { input, events, run } = start('First');
    await vi.waitFor(() => expect(typed(events, 'coding_turn_end')).toHaveLength(1));
    input.push('Second');
    await run;
    expect(assistant(events)).toEqual(['did: First', 'did: Second']);
    expect(typed(events, 'coding_turn_start')).toHaveLength(1);
    expect(typed(events, 'coding_turn_end')).toHaveLength(2);
    expect(sent().filter((m) => m.type === 'start')).toHaveLength(1);
  });

  it('an unattended run ends after its turn without reporting itself idle', async () => {
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_IDLE_MS', '60000');
    const { events, run } = start('Delegated work', { idleEndMs: 60_000 });
    await run;
    expect(assistant(events)).toEqual(['did: Delegated work']);
    expect(typed(events, 'coding_turn_end')).toEqual([]);
  });

  it('a stop interrupts the turn, kills a running command, hands back what was queued, and does not fail the run', async () => {
    const { input, events, controller, run } = start('This needs shell sleep');
    await vi.waitFor(() => expect(typed(events, 'tool_call')).toHaveLength(1));
    input.push('later one', { priority: 'later', id: 'q9' });
    const began = Date.now();
    controller.abort();
    await expect(run).resolves.toBeUndefined();
    // The sleep would have run 30 s.
    expect(Date.now() - began).toBeLessThan(8_000);
    expect(sent().some((m) => m.type === 'interrupt')).toBe(true);
    expect(typed(events, 'coding_undelivered')).toEqual([{ ids: ['q9'], error: 'stopped' }]);
  });

  it('a stop while the turn only waits on the model interrupts it', async () => {
    const { events, controller, run } = start('hold on');
    await vi.waitFor(() => expect(sent().some((m) => m.type === 'message')).toBe(true));
    controller.abort();
    await run;
    expect(sent().map((m) => m.type)).toContain('interrupt');
    expect(typed(events, 'coding_result')).toHaveLength(1);
  });

  it('a failed turn fails the run, with the reason and a hint when the key looks refused', async () => {
    const { events, run } = start('fail 401');
    await expect(run).rejects.toThrow('Unauthorized (401)');
    expect(typed(events, 'notice').map((n) => n.message)).toContain('Mistral Agents turn failed: Unauthorized (401). Check the API key of this connection.');
    expect(typed(events, 'coding_result')).toEqual([{ text: '', failed: true }]);
  });

  it('a message the bridge does not accept is handed back, and the run carries on', async () => {
    const { input, events, run } = start('First');
    await vi.waitFor(() => expect(typed(events, 'coding_turn_end')).toHaveLength(1));
    input.push('not accepted', { priority: 'later', id: 'q2' });
    await run;
    expect(typed(events, 'coding_undelivered')).toEqual([{ ids: ['q2'], error: 'The message was not accepted: busy' }]);
  });

  it("a first message the bridge does not take is reported, and the run waits for another instead of hanging", async () => {
    const { events, run } = start('not accepted');
    await run;
    expect(typed(events, 'notice').map((n) => n.message)).toContain('The message was not accepted: busy');
    expect(typed(events, 'coding_result')).toEqual([]);
    expect(typed(events, 'coding_turn_end')).toEqual([{ background: [] }]);
  });

  it('a fatal error of the bridge ends the run with its message', async () => {
    vi.stubEnv('FAKE_FATAL', '1');
    const { run } = start('Hi');
    await expect(run).rejects.toThrow('MISTRAL_API_KEY is not set for the bridge.');
  });

  it('a bridge that dies at once fails the run instead of hanging', async () => {
    vi.stubEnv('FAKE_CRASH_BEFORE_READY', '1');
    const { run } = start('Hi');
    await expect(run).rejects.toThrow(/exited \(3\)/);
  });
});

describe('a turn that cannot end in the usual way', () => {
  it('ends as failed when the bridge reports an error it cannot tie to a message, and ignores the end the interrupt then causes', async () => {
    const { events, run } = start('glitch');
    await expect(run).rejects.toThrow('The bridge lost track of the turn.');
    expect(sent().map((m) => m.type)).toContain('interrupt');
    expect(typed(events, 'coding_result')).toEqual([{ text: '', failed: true }]);
    expect(typed(events, 'notice').map((n) => n.message)).toEqual(['Mistral Agents turn failed: The bridge lost track of the turn..']);
  });

  it('carries on with the next message when one waited, instead of ending the run', async () => {
    const { input, events, run } = start('glitch');
    // Already waiting when the turn fails.
    input.push('and after that', { priority: 'later', id: 'q5' });
    await run;
    expect(typed(events, 'coding_result').map((r) => r.failed)).toEqual([true, undefined]);
    expect(assistant(events)).toEqual(['did: and after that']);
  });
});

describe('a run that ends before what it started has finished', () => {
  it('a Stop that comes while the run is still starting never starts the bridge', async () => {
    const controller = new AbortController();
    const input = new CodingInput();
    input.push('Hi');
    const events: SessionEvent[] = [];
    // `provider_session` is sent after the saved history is read and before the bridge would start.
    const run = runMistralAgents({ provider: 'mistral-agents', projectDirectory: project, prompt: 'Hi', input, access: 'workspace-write' } as CodingRun,
      (event) => { events.push(event); if (event.type === 'provider_session') controller.abort(); }, async () => true, controller.signal, lease);
    await expect(run).resolves.toBeUndefined();
    expect(existsSync(envFile)).toBe(false);
    expect(sent()).toEqual([]);
  });

  it('a call the user allows after the run has ended is not run', async () => {
    let allow!: (value: boolean) => void;
    const { run } = start('This needs crash', {}, () => new Promise<boolean>((resolve) => { allow = resolve; }));
    await expect(run).rejects.toThrow(/exited \(4\)/);
    allow(true);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(existsSync(join(project, 'out.txt'))).toBe(false);
  });

  it('refuses a line that goes over the limit while it is being read, not after the newline', async () => {
    vi.stubEnv('FAKE_BIG_LINE', '1');
    const began = Date.now();
    await expect(start('Hi').run).rejects.toThrow('The Mistral Agents bridge sent a line over the 8 MB limit.');
    expect(Date.now() - began).toBeLessThan(10_000);
  });
});

describe('what starts a run', () => {
  it('says plainly when uv is missing', async () => {
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', '');
    vi.stubEnv('SYNDATIS_UV_BIN', join(dir, 'no-such-uv'));
    const { run } = start('Hi');
    await expect(run).rejects.toThrow(/uv is not on PATH.*SYNDATIS_MISTRAL_AGENTS_CMD/);
  });

  it('says plainly when the command named by SYNDATIS_MISTRAL_AGENTS_CMD is missing', async () => {
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', join(dir, 'no-such-bridge'));
    const { run } = start('Hi');
    await expect(run).rejects.toThrow(/SYNDATIS_MISTRAL_AGENTS_CMD was not found/);
  });

  it('needs an API key unless the user supplies the whole command', async () => {
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', '');
    vi.stubEnv('SYNDATIS_UV_BIN', process.execPath);
    await expect(start('Hi').run).rejects.toThrow('No Mistral API key.');
  });

  it("uses the connection's key before the environment's", async () => {
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue({ id: 'ma', provider: 'mistral-agents', apiKey: 'sk-from-the-connection-0001' } as never);
    const { run } = start('Hi', { connectionId: 'ma' });
    await run;
    expect(JSON.parse(readFileSync(envFile, 'utf8')).env.MISTRAL_API_KEY).toBe('sk-from-the-connection-0001');
  });

  it('keeps the key out of the error a failing bridge produces', async () => {
    vi.stubEnv('FAKE_FATAL', '1');
    const { events, run } = start('Hi');
    const message = await run.then(() => '', (error: Error) => error.message);
    expect(message).not.toContain(KEY);
    expect(JSON.stringify(events)).not.toContain(KEY);
  });
});

describe('resuming a conversation', () => {
  const saved = () => readdirSync(join(home, 'conversations'));

  it('saves the SDK entries of a run and replays them into the next one, whole exchanges only', async () => {
    const first = start('This needs read');
    await first.run;
    const id = typed(first.events, 'provider_session')[0].id as string;
    expect(saved()).toEqual([`${id}.jsonl`]);
    writeFileSync(logFile, '');

    const second = start('And now?', { providerSessionId: id });
    await second.run;
    expect(typed(second.events, 'provider_session')).toEqual([{ id }]);
    const history = sent()[0].history as Array<Record<string, any>>;
    expect(history.map((e) => e.type)).toEqual(['message', 'tool_call', 'tool_result', 'message']);
    expect(history[0]).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'This needs read' }] });
    expect(typed(second.events, 'notice').filter((n) => /earlier messages/.test(n.message))).toEqual([]);
  });

  it('starts fresh, and says so, when the conversation is not on file', async () => {
    const { events, run } = start('Hello again', { providerSessionId: 'a-conversation-we-never-saved' });
    await run;
    expect(sent()[0].history).toBeUndefined();
    expect(typed(events, 'notice').map((n) => n.message)).toContain('The earlier messages of this chat are not on file for Mistral Agents, so it starts without them.');
  });

  it('never reads a file outside its directory for an id that is not one of its own', async () => {
    writeFileSync(join(dir, 'secret.jsonl'), '{"type":"message","role":"user","content":[]}\n');
    const { events, run } = start('Hi', { providerSessionId: '../../secret' });
    await run;
    expect(sent()[0].history).toBeUndefined();
    expect(typed(events, 'provider_session')[0].id).not.toContain('..');
  });

  it('repairs a saved conversation: a call that never got its result and a result with no call go; the oldest entries go when it is too long', () => {
    const user = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'text', text }] });
    const call = (id: string) => ({ type: 'tool_call', toolCallId: id, name: 'client.fs_read', arguments: {} });
    const result = (id: string) => ({ type: 'tool_result', toolCallId: id, name: 'client.fs_read', result: 'ok' });
    expect(repairHistory([user('a'), call('1'), result('1'), call('2'), user('b'), result('9')]).entries)
      .toEqual([user('a'), call('1'), result('1'), user('b')]);
    const long = [user('x'.repeat(100)), { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(100) }] }, user('latest')];
    expect(repairHistory(long, 150)).toEqual({ entries: [user('latest')], cut: true });
    expect(repairHistory(long).cut).toBe(false);
  });
});

describe('the tools a run offers', () => {
  it('are the file and shell tools of the native plugins, and the reading ones alone when read-only', () => {
    expect(codingTools(false).map((t) => t.name)).toEqual(['fs_read', 'fs_search', 'fs_write', 'fs_edit', 'fs_glob', 'shell_exec']);
    expect(codingTools(true).map((t) => t.name)).toEqual(['fs_read', 'fs_search', 'fs_glob']);
    expect(codingTools(true).every((t) => t.readOnly === true)).toBe(true);
  });
});
