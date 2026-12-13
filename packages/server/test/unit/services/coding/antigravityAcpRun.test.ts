/**
 * Antigravity runs through `agy acp` (antigravity-acp-run.ts), against a fake
 * that speaks ACP over stdio: a streamed reply, a tool call with a permission
 * request answered both ways, a message steered into the running turn and one
 * queued behind it, a stop, a resumed conversation, a CLI that wants a sign-in,
 * a binary that is missing, and a read-only run. `agy` itself is not needed and
 * the live CLI is not exercised here.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';

import { supportsParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import { describeToolCall, type SessionEvent } from '@syndatis-agent/session-view';

import { antigravityAcpArgs, bridgeToolNames, runAntigravityAcp } from '../../../../src/services/coding/antigravity-acp-run.js';
import { CodingInput, type CodingLease, type CodingRun, type PermissionRequest } from '../../../../src/services/coding/runner.js';

const FAKE = resolve(__dirname, '../../../fixtures/fake-acp-agent.mjs');
const SCRATCH = resolve(__dirname, '../../../../../../.synagent/scratch/coding-providers/antigravity');
const TOKEN = 'lease-token-0123456789';
let dir: string;
let logFile: string;

/** A stand-in for the knowledge bridge that answers tools/list the way its Streamable HTTP transport does. */
let bridge: Server;
let bridgeMode: 'sse' | 'json' | 'denied' = 'sse';
const bridgeAsked: Array<{ authorization?: string; method?: string }> = [];

beforeAll(async () => {
  supportsParentDeathSignal();
  bridge = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const message = JSON.parse(body || '{}');
      bridgeAsked.push({ authorization: req.headers.authorization, method: message.method });
      if (bridgeMode === 'denied') { res.writeHead(401).end('{}'); return; }
      const answer = JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'kb_query' }, { name: 'todo_list' }] } });
      if (bridgeMode === 'json') res.writeHead(200, { 'content-type': 'application/json' }).end(answer);
      else res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: message\ndata: ${answer}\n\n`);
    });
  });
  await new Promise<void>((done) => bridge.listen(0, '127.0.0.1', done));
  lease.url = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}/api/mcp/knowledge`;
});
afterAll(() => new Promise<void>((done) => bridge.close(() => done())));
beforeEach(() => {
  bridgeMode = 'sse';
  bridgeAsked.length = 0;
  mkdirSync(SCRATCH, { recursive: true });
  dir = mkdtempSync(join(SCRATCH, 'run-'));
  logFile = join(dir, 'requests.log');
  vi.stubEnv('SYNDATIS_AGY_BIN', FAKE);
  vi.stubEnv('FAKE_LOG', logFile);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

// `url` is the stand-in bridge's, set once it listens; never the machine's own server.
const lease = { instructions: 'KNOWLEDGE', token: TOKEN, url: '', close: async () => {} } as unknown as CodingLease;
interface Logged { method?: string; params?: Record<string, any>; argv?: string[]; env?: Record<string, boolean>; response?: number; result?: any; error?: any }
const logged = (): Logged[] => readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const requests = () => logged().filter((entry) => entry.method !== undefined).map((entry) => ({ method: entry.method!, params: entry.params ?? {} }));
/** The model and effort calls: the mode every writable run sets is checked on its own. */
const optionCalls = () => requests().filter((r) => r.method === 'session/set_config_option' && r.params.configId !== 'mode');
const modeCalls = () => requests().filter((r) => r.method === 'session/set_config_option' && r.params.configId === 'mode').map((r) => r.params);
const prompts = () => requests().filter((r) => r.method === 'session/prompt').map((r) => r.params.prompt[0].text as string);
const typed = (events: SessionEvent[], type: string) => events.filter((e) => e.type === type).map((e) => e.data as Record<string, any>);

function start(prompt: string | undefined, extra: Partial<CodingRun> = {}, permission: PermissionRequest = async () => true) {
  const input = new CodingInput();
  if (prompt) input.push(prompt);
  const events: SessionEvent[] = [];
  const controller = new AbortController();
  const run = runAntigravityAcp({ provider: 'antigravity', projectDirectory: dir, prompt: prompt ?? '', input, access: 'workspace-write', ...extra } as CodingRun,
    (event) => { events.push(event); }, permission, controller.signal, lease);
  return { input, events, controller, run };
}

describe('an Antigravity run through agy acp', () => {
  it('runs a turn: the session, the knowledge bridge, the reply, then ends once nothing follows', async () => {
    const { events, input, run } = start('Build it');
    await run;
    expect(typed(events, 'provider_session')).toEqual([{ id: 'sess-new' }]);
    expect(typed(events, 'message_assistant')).toEqual([{ content: 'did: Build it' }]);
    expect(typed(events, 'coding_result')).toEqual([{ text: 'did: Build it' }]);
    expect(requests().map((r) => r.method)).toEqual(['initialize', 'session/new', 'session/set_config_option', 'session/prompt', 'session/close']);
    expect(requests()[0].params).toMatchObject({ protocolVersion: 1, clientCapabilities: {} });
    expect(requests()[1].params).toMatchObject({
      cwd: dir,
      mcpServers: [{ type: 'http', name: 'syndatis_knowledge', url: lease.url, headers: [{ name: 'Authorization', value: `Bearer ${TOKEN}` }] }],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'KNOWLEDGE' }] },
    });
    // The instructions went into the system prompt, so the prompt is the user's own words.
    expect(prompts()).toEqual(['Build it']);
    expect(input.isClosed).toBe(true);
    // The bearer token reaches the agent only, never the transcript.
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });

  it('starts only the stock binary, with its own permission flow: never --dangerously-skip-permissions or --add-dir', async () => {
    const { run } = start('Build it');
    await run;
    expect(logged()[0].argv).toEqual(['acp', '--process-per-session']);
    expect(antigravityAcpArgs({ access: 'read-only' })).toEqual(['acp', '--process-per-session', '--sandbox']);
    for (const access of ['read-only', 'workspace-write'] as const) {
      expect(antigravityAcpArgs({ access }).join(' ')).not.toMatch(/dangerously|add-dir/);
    }
  });

  it('sends attached images as ACP image blocks ahead of the text when the agent takes them', async () => {
    vi.stubEnv('FAKE_IMAGES', '1');
    const input = new CodingInput();
    input.push('What is in it?', { images: [{ data: 'iVBORw0KGgo=', mimeType: 'image/png', name: 'shot.png' }] });
    const { events, run } = start(undefined, { input });
    await run;
    const prompt = requests().find((r) => r.method === 'session/prompt')!.params.prompt;
    expect(prompt).toEqual([{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }, { type: 'text', text: 'What is in it?' }]);
    expect(typed(events, 'notice')).toEqual([]);
  });

  it('tells the agent and the user when the agent takes no images', async () => {
    const input = new CodingInput();
    input.push('What is in it?', { images: [{ data: 'iVBORw0KGgo=', mimeType: 'image/png' }] });
    const { events, run } = start(undefined, { input });
    await run;
    const prompt = requests().find((r) => r.method === 'session/prompt')!.params.prompt;
    expect(prompt).toEqual([{ type: 'text', text: expect.stringMatching(/^What is in it\?\n\n\[The user attached an image, which Antigravity cannot receive here: not sent\.\]$/) }]);
    expect(typed(events, 'notice').map((n) => n.message)).toContain('This Antigravity build takes no images in a prompt: they were not sent.');
  });

  it('runs a read-only chat in agy’s sandbox', async () => {
    const { run } = start('Look around', { access: 'read-only' });
    await run;
    expect(logged()[0].argv).toEqual(['acp', '--process-per-session', '--sandbox']);
  });

  it('keeps the server’s own secrets and other vendors’ keys out of the CLI’s environment, and leaves agy’s own', async () => {
    const withheld = ['SESSION_SECRET', 'SIDECAR_AUTH_TOKEN', 'SYNDATIS_KB_MCP_TOKEN', 'MISTRAL_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];
    for (const name of [...withheld, 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) vi.stubEnv(name, 'x'.repeat(40));
    const { run } = start('Build it');
    await run;
    // What the fake agent itself saw in its environment.
    expect(logged()[0].env).toEqual({ ...Object.fromEntries(withheld.map((name) => [name, false])), GEMINI_API_KEY: true, GOOGLE_API_KEY: true });
  });

  it('puts what the agent has no system prompt for ahead of the first prompt', async () => {
    vi.stubEnv('FAKE_SYSTEM_PROMPT', '0');
    const { run } = start('Build it');
    await run;
    expect(requests().find((r) => r.method === 'session/new')!.params).not.toHaveProperty('systemPrompt');
    expect(prompts()).toEqual(['KNOWLEDGE\n\n---\n\nUser assignment:\nBuild it']);
  });

  it('gives the instructions to agy the way it advertises, under _meta.antigravity.systemPrompt.append', async () => {
    vi.stubEnv('FAKE_SYSTEM_PROMPT', 'meta');
    const { run } = start('Build it');
    await run;
    const created = requests().find((r) => r.method === 'session/new')!.params;
    expect(created._meta).toEqual({ antigravity: { systemPrompt: { append: 'KNOWLEDGE' } } });
    // agy accepts the protocol's own field and ignores it, so it is not sent as well.
    expect(created).not.toHaveProperty('systemPrompt');
    expect(prompts()).toEqual(['Build it']);
  });

  it('asks again without the system prompt when the agent refuses it, and puts the instructions ahead of the prompt', async () => {
    vi.stubEnv('FAKE_SYSTEM_PROMPT_REFUSED', '1');
    const { events, run } = start('Build it');
    await run;
    const created = requests().filter((r) => r.method === 'session/new');
    expect(created).toHaveLength(2);
    expect(created[0].params).toHaveProperty('systemPrompt');
    expect(created[1].params).not.toHaveProperty('systemPrompt');
    expect(prompts()).toEqual(['KNOWLEDGE\n\n---\n\nUser assignment:\nBuild it']);
    expect(typed(events, 'coding_result')).toHaveLength(1);
  });

  it('says so when the agent takes no HTTP MCP servers, and still runs', async () => {
    vi.stubEnv('FAKE_HTTP_MCP', '0');
    const { events, run } = start('Build it');
    await run;
    expect(requests().find((r) => r.method === 'session/new')!.params.mcpServers).toEqual([]);
    expect(typed(events, 'notice').map((n) => n.message)).toEqual([expect.stringContaining('no HTTP MCP servers')]);
  });

  it('shows each streamed message once it has ended, and the last one as the result', async () => {
    const { events, run } = start('two messages');
    await run;
    expect(typed(events, 'message_assistant')).toEqual([{ content: 'first part' }, { content: 'second' }]);
    expect(typed(events, 'coding_result')).toEqual([{ text: 'second' }]);
  });

  it('relays a tool call, asks the session before it runs, and reports its result', async () => {
    const asked: Array<[string, Record<string, unknown>]> = [];
    const { events, run } = start('run a tool', {}, async (tool, args) => { asked.push([tool, args]); return true; });
    await run;
    expect(asked).toEqual([['execute', { title: 'Run execute', command: 'ls -la' }]]);
    // The text before the call is flushed ahead of it.
    expect(events.map((e) => e.type).filter((t) => ['message_assistant', 'tool_call', 'tool_result', 'coding_result'].includes(t)))
      .toEqual(['message_assistant', 'tool_call', 'tool_result', 'message_assistant', 'coding_result']);
    expect(typed(events, 'tool_call')).toEqual([{ id: 'tc-1', name: 'execute', arguments: { command: 'ls -la' } }]);
    expect(typed(events, 'tool_result')).toEqual([{ id: 'tc-1', name: 'execute', result: { stdout: 'a.txt\n' } }]);
    // allow_once, not the always-allow option that is listed first.
    expect(logged().find((l) => l.response !== undefined)!.result).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
  });

  it('passes agy’s own one-line summary of a tool call through, and the shared label shows it as the caption', async () => {
    const { events, run } = start('run a tool with summary');
    await run;
    const [call] = typed(events, 'tool_call');
    expect(call.arguments).toEqual({ command: 'ls -la', toolSummary: 'List the files' });
    expect(describeToolCall(call.name, call.arguments)).toBe('List the files');
  });

  it('reports what a write did from its content when agy’s rawOutput is empty', async () => {
    const { events, run } = start('run a tool kind=edit with empty output');
    await run;
    expect(typed(events, 'tool_result')).toEqual([{ id: 'tc-1', name: 'edit', result: 'Changed /w/a.txt' }]);
  });

  it('answers a refused permission with the reject option, and shows the call as failed', async () => {
    const { events, run } = start('run a tool', {}, async () => false);
    await run;
    expect(logged().find((l) => l.response !== undefined)!.result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
    expect(typed(events, 'tool_result')).toEqual([{ id: 'tc-1', name: 'execute', error: 'rejected by the user' }]);
  });

  it('says a refused call was refused, not that it changed what its diff showed', async () => {
    const { events, run } = start('run a tool kind=edit silent deny', {}, async () => false);
    await run;
    expect(typed(events, 'tool_result')).toEqual([{ id: 'tc-1', name: 'edit', error: 'Refused: the user did not allow it.' }]);
  });

  it('treats a failing permission gate as a refusal', async () => {
    const { run } = start('run a tool', {}, async () => { throw new Error('gate down'); });
    await run;
    expect(logged().find((l) => l.response !== undefined)!.result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
  });

  describe('the tools of our own knowledge bridge', () => {
    const asked = async (prompt: string, access: 'read-only' | 'workspace-write' = 'workspace-write') => {
      const gate: string[] = [];
      const { run } = start(prompt, { access }, async (tool) => { gate.push(tool); return false; });
      await run;
      return { gate, answer: logged().find((l) => l.response !== undefined)!.result.outcome.optionId as string };
    };

    it('go through without asking, in any run, when agy’s name for them is exactly mcp_syndatis_knowledge_<a tool the bridge has>', async () => {
      for (const access of ['read-only', 'workspace-write'] as const) {
        const { gate, answer } = await asked('run own tool', access);
        expect({ gate, answer }).toEqual({ gate: [], answer: 'allow-once' });
        rmSync(logFile);
      }
      // The list came from the bridge itself, with the run's own token.
      expect(bridgeAsked[0]).toEqual({ authorization: `Bearer ${TOKEN}`, method: 'tools/list' });
    });

    it('read a bridge that answers as plain JSON, and ask the bridge once per run', async () => {
      bridgeMode = 'json';
      const { gate } = await asked('run own tool');
      expect(gate).toEqual([]);
      expect(bridgeAsked).toHaveLength(1);
    });

    it.each([
      ['a tool the bridge does not have', 'mcp_syndatis_knowledge_made_up'],
      ['a longer name that merely starts like one', 'mcp_syndatis_knowledge_kb_query_x'],
      ['another MCP server’s tool with the same name', 'mcp_other_kb_query'],
      ['the bare name', 'kb_query'],
      ['the other spelling of the prefix', 'mcp__syndatis_knowledge__kb_query'],
    ])('go to the session’s gate for %s', async (_label, name) => {
      const { gate, answer } = await asked(`run a tool name=${name}`);
      expect(gate).toEqual([name]);
      expect(answer).toBe('reject-once');
    });

    it('go through without asking, in any run, when called lazily via call_mcp_tool for syndatis_knowledge', async () => {
      for (const access of ['read-only', 'workspace-write'] as const) {
        const { gate, answer } = await asked('run lazy own tool', access);
        expect({ gate, answer }).toEqual({ gate: [], answer: 'allow-once' });
        rmSync(logFile);
      }
      expect(bridgeAsked[0]).toEqual({ authorization: `Bearer ${TOKEN}`, method: 'tools/list' });
    });

    it.each([
      ['a lazy call for a tool the bridge does not have', 'call_mcp_tool', { ServerName: 'syndatis_knowledge', ToolName: 'made_up', Arguments: {} }],
      ['a lazy call for another MCP server', 'call_mcp_tool', { ServerName: 'other', ToolName: 'kb_query', Arguments: {} }],
      ['a lazy call with lowercase field names', 'call_mcp_tool', { serverName: 'syndatis_knowledge', toolName: 'kb_query', arguments: {} }],
      ['a lazy call missing ToolName', 'call_mcp_tool', { ServerName: 'syndatis_knowledge', Arguments: {} }],
      ['another wrapper tool naming the knowledge server', 'other_mcp_tool', { ServerName: 'syndatis_knowledge', ToolName: 'kb_query' }],
    ])('go to the session’s gate for %s', async (_label, name, input) => {
      const { gate, answer } = await asked(`run a tool name=${name} input=${JSON.stringify(input)}`);
      expect(gate).toEqual([name]);
      expect(answer).toBe('reject-once');
    });

    it('all go to the gate when the bridge cannot be asked', async () => {
      bridgeMode = 'denied';
      const { gate } = await asked('run own tool');
      expect(gate).toEqual(['mcp_syndatis_knowledge_kb_query']);
      rmSync(logFile);
      const lazy = await asked('run lazy own tool');
      expect(lazy.gate).toEqual(['call_mcp_tool']);
    });

    it('can be listed from a bridge through its lease', async () => {
      expect([...await bridgeToolNames(lease)].sort()).toEqual(['kb_query', 'todo_list']);
      expect([...await bridgeToolNames({ url: '', token: 'x' })]).toEqual([]);
      bridgeMode = 'denied';
      expect([...await bridgeToolNames(lease)]).toEqual([]);
    });
  });

  describe('in a read-only run', () => {
    it('refuses edits and commands without asking, once with a notice, and allows reading without asking', async () => {
      const asked: string[] = [];
      const gate: PermissionRequest = async (tool) => { asked.push(tool); return true; };
      for (const kind of ['edit', 'execute', 'delete', 'move']) {
        const { events, run } = start(`run a tool kind=${kind}`, { access: 'read-only' }, gate);
        await run;
        expect(logged().filter((l) => l.response !== undefined).at(-1)!.result.outcome.optionId).toBe('reject-once');
        expect(typed(events, 'notice').filter((n) => /read-only/.test(n.message))).toHaveLength(1);
        rmSync(logFile);
      }
      for (const kind of ['read', 'search', 'think']) {
        const { events, run } = start(`run a tool kind=${kind}`, { access: 'read-only' }, gate);
        await run;
        expect(logged().filter((l) => l.response !== undefined).at(-1)!.result.outcome.optionId).toBe('allow-once');
        expect(typed(events, 'notice')).toEqual([]);
        rmSync(logFile);
      }
      expect(asked).toEqual([]);
    });

    describe('reading', () => {
      const attempt = async (prompt: string, allow = true) => {
        const asked: Array<[string, Record<string, unknown>]> = [];
        const { run } = start(prompt, { access: 'read-only' }, async (tool, args) => { asked.push([tool, args]); return allow; });
        await run;
        return { asked, answer: logged().find((l) => l.response !== undefined)!.result.outcome.optionId as string };
      };

      it('inside the working directory goes through without asking', async () => {
        for (const kind of ['read', 'search', 'think']) {
          const { asked, answer } = await attempt(`run a tool kind=${kind} at=${dir}/src/a.txt at=notes.txt at=${dir}`);
          expect({ asked, answer }).toEqual({ asked: [], answer: 'allow-once' });
          rmSync(logFile);
        }
      });

      it.each([
        ['a path elsewhere', '/etc/hosts'],
        ['a relative path that leaves the directory', '../elsewhere.txt'],
        ['a path that only starts like the directory', 'DIR-sibling/x.txt'],
      ])('goes to the session’s gate for %s', async (_label, location) => {
        const { asked, answer } = await attempt(`run a tool kind=read at=${location.replace('DIR', dir)}`);
        expect(asked.map(([tool]) => tool)).toEqual(['read']);
        expect(answer).toBe('allow-once');
      });

      it('goes to the gate when any one of several locations is outside, and a refusal there is final', async () => {
        const { asked, answer } = await attempt(`run a tool kind=search at=${dir}/a.txt at=/etc/hosts`, false);
        expect(asked).toHaveLength(1);
        expect(answer).toBe('reject-once');
      });

      it('goes to the gate through a link that leaves the directory', async () => {
        symlinkSync('/etc', join(dir, 'out'));
        const { asked } = await attempt(`run a tool kind=read at=${dir}/out/hosts`);
        expect(asked).toHaveLength(1);
      });

      it('goes to the gate for a fetch, whatever it names', async () => {
        const { asked, answer } = await attempt(`run a tool kind=fetch at=${dir}/a.txt`, false);
        expect(asked.map(([tool]) => tool)).toEqual(['fetch']);
        expect(answer).toBe('reject-once');
      });
    });

    it('asks the session about a kind it has no rule for', async () => {
      const asked: string[] = [];
      const { run } = start('run a tool kind=other', { access: 'read-only' }, async (tool) => { asked.push(tool); return true; });
      await run;
      expect(asked).toEqual(['other']);
    });

    it('does not auto-refuse in a workspace-write run', async () => {
      const asked: string[] = [];
      const { run } = start('run a tool kind=edit', {}, async (tool) => { asked.push(tool); return true; });
      await run;
      expect(asked).toEqual(['edit']);
    });
  });

  it('shows the agent’s plan as the todo_list step Codex’s plan is shown as', async () => {
    const { events, run } = start('make a plan');
    await run;
    const list = { type: 'todo_list', items: [{ text: 'Read', completed: true }, { text: 'Write', completed: false }] };
    expect(typed(events, 'tool_call')).toEqual([{ id: 'plan_1', name: 'todo_list', arguments: list }]);
    expect(typed(events, 'tool_result')).toEqual([{ id: 'plan_1', name: 'todo_list', result: list }]);
  });

  it('says so when a turn ends in a refusal', async () => {
    const { events, run } = start('please refuse');
    await run;
    expect(typed(events, 'notice').map((n) => n.message)).toEqual([expect.stringContaining('declined')]);
    expect(typed(events, 'coding_result')).toHaveLength(1);
  });

  describe.each([['at once', undefined], ['when the turn ends', 'end'], ['as agy 1.5.22 does, by answering the running prompt at once and the steer at the real end', 'supersede']])('a message sent while a turn runs (the agent answers a steer %s)', (_label, steerAnswer) => {
    it('steers into the turn with priority next, and starts a queued one when the turn ends', async () => {
      if (steerAnswer) vi.stubEnv('FAKE_STEER', steerAnswer);
      vi.stubEnv('FAKE_TURN_MS', '400');
      const { input, events, run } = start('First');
      await vi.waitFor(() => expect(prompts()).toEqual(['First']));
      input.push('also this', { priority: 'next', id: 's1' });
      input.push('and then that', { priority: 'later', id: 'q1' });
      await run;
      expect(typed(events, 'coding_delivered')).toEqual([{ ids: ['s1'], mode: 'steer' }, { ids: ['q1'], mode: 'queue' }]);
      expect(prompts()).toEqual(['First', 'also this', 'and then that']);
      expect(typed(events, 'message_assistant').map((m) => m.content)).toEqual(['did: First + also this', 'did: and then that']);
      expect(typed(events, 'coding_result').map((r) => r.text)).toEqual(['did: First + also this', 'did: and then that']);
    });
  });

  it('runs a steered message the agent would not take as the next turn', async () => {
    vi.stubEnv('FAKE_STEER_ERROR', '1');
    vi.stubEnv('FAKE_TURN_MS', '300');
    const { input, events, run } = start('First');
    await vi.waitFor(() => expect(prompts()).toEqual(['First']));
    input.push('also this', { priority: 'next', id: 's1' });
    await run;
    expect(typed(events, 'notice').map((n) => n.message)).toEqual([expect.stringContaining('did not take a message')]);
    expect(typed(events, 'message_assistant').map((m) => m.content)).toEqual(['did: First', 'did: also this']);
  });

  describe.each([
    ['at once, while the running turn goes on', 'quota', undefined],
    ['at the turn’s real end, where agy’s steer prompt carries it', 'quota-end', 'supersede'],
  ])('a quota refusal of a steered message (%s)', (_label, steerError, steerAnswer) => {
    it('fails the turn, sends nothing again, and hands back what waited with the reason', async () => {
      vi.stubEnv('FAKE_STEER_ERROR', steerError);
      if (steerAnswer) vi.stubEnv('FAKE_STEER', steerAnswer);
      vi.stubEnv('FAKE_TURN_MS', '400');
      const { input, events, run } = start('First');
      await vi.waitFor(() => expect(prompts()).toEqual(['First']));
      input.push('steer it', { priority: 'next', id: 's1' });
      input.push('and then that', { priority: 'later', id: 'q1' });
      await expect(run).rejects.toThrow('Quota exhausted');
      // The steer went out once; the queued message and a second try of the steer never did.
      expect(prompts()).toEqual(['First', 'steer it']);
      expect(typed(events, 'coding_result')).toEqual([expect.objectContaining({ failed: true })]);
      expect(typed(events, 'coding_undelivered')).toEqual([{ ids: ['q1'], error: 'Quota exhausted' }]);
      expect(typed(events, 'coding_delivered').flatMap((d) => d.ids)).toEqual(['s1']);
      expect(typed(events, 'notice').map((n) => n.message)).not.toContainEqual(expect.stringContaining('next turn'));
    });
  });

  it('does not start a queued message after a turn that a quota refusal ended, and hands it back', async () => {
    vi.stubEnv('FAKE_TURN_MS', '300');
    const { input, events, run } = start('over the quota');
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    input.push('and then that', { priority: 'later', id: 'q1' });
    await expect(run).rejects.toThrow('Quota exhausted');
    expect(prompts()).toHaveLength(1);
    expect(typed(events, 'coding_undelivered')).toEqual([{ ids: ['q1'], error: 'Quota exhausted' }]);
    expect(typed(events, 'coding_delivered')).toEqual([]);
  });

  it.each([['rate limit', 'rate limit reached'], ['a 429', 'HTTP 429 from the model'], ['resource exhausted', 'RESOURCE_EXHAUSTED']])('treats %s like a quota refusal', async (_label, wording) => {
    const { refusesRetry } = await import('../../../../src/services/coding/antigravity-acp-run.js');
    const { AcpError } = await import('../../../../src/services/agent/acp-peer.js');
    expect(refusesRetry(new AcpError(wording, -32603))).toBe(true);
    expect(refusesRetry(new AcpError('Anything', -32000))).toBe(true);
    expect(refusesRetry(new AcpError('cannot steer', -32603))).toBe(false);
  });

  it('keeps going after a turn that failed for another reason, with what waited', async () => {
    vi.stubEnv('FAKE_TURN_MS', '300');
    const { input, events, run } = start('please fail');
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    input.push('then this', { priority: 'later', id: 'q1' });
    await run;
    expect(prompts()).toEqual(['please fail', 'then this']);
    expect(typed(events, 'coding_result')).toEqual([expect.objectContaining({ failed: true }), { text: 'did: then this' }]);
  });

  it('a queued message taken back before its turn never goes out', async () => {
    vi.stubEnv('FAKE_TURN_MS', '300');
    const { input, events, run } = start('First');
    await vi.waitFor(() => expect(prompts()).toEqual(['First']));
    input.push('not this', { priority: 'later', id: 'q1' });
    input.cancel('q1');
    await run;
    expect(prompts()).toEqual(['First']);
    expect(typed(events, 'coding_delivered')).toEqual([]);
    expect(typed(events, 'coding_undelivered')).toEqual([]);
  });

  describe('a stop', () => {
    it('cancels the turn, hands back what was queued, and ends without an error', async () => {
      vi.stubEnv('FAKE_TURN_MS', '10000');
      const { input, events, controller, run } = start('First');
      await vi.waitFor(() => expect(prompts()).toEqual(['First']));
      input.push('later one', { priority: 'later', id: 'q1' });
      await new Promise((resolve) => setTimeout(resolve, 100));
      controller.abort();
      await run;
      expect(requests().map((r) => r.method)).toContain('session/cancel');
      expect(requests().find((r) => r.method === 'session/cancel')!.params).toEqual({ sessionId: 'sess-new' });
      expect(typed(events, 'coding_undelivered')).toEqual([{ ids: ['q1'], error: 'stopped' }]);
      expect(prompts()).toEqual(['First']);
    });

    it('answers a permission request that waits as cancelled', async () => {
      const { events, controller, run } = start('run a tool', {}, () => new Promise<boolean>(() => {}));
      await vi.waitFor(() => expect(typed(events, 'tool_call')).toHaveLength(1));
      controller.abort();
      await run;
      expect(logged().find((l) => l.response !== undefined)!.result).toEqual({ outcome: { outcome: 'cancelled' } });
      expect(requests().map((r) => r.method)).toContain('session/cancel');
    });

    it('does nothing when it is already stopped', async () => {
      const controller = new AbortController();
      controller.abort();
      const input = new CodingInput();
      input.push('never');
      await runAntigravityAcp({ provider: 'antigravity', projectDirectory: dir, prompt: 'never', input } as CodingRun, () => {}, async () => true, controller.signal, lease);
      expect(() => readFileSync(logFile)).toThrow();
    });
  });

  describe('a chat that has a session already', () => {
    it('resumes it, with the new run’s token, and puts the instructions ahead of the prompt', async () => {
      const { events, run } = start('Again', { providerSessionId: 'sess-old' });
      await run;
      expect(requests().map((r) => r.method)).toEqual(['initialize', 'session/resume', 'session/set_config_option', 'session/prompt', 'session/close']);
      expect(requests()[1].params).toMatchObject({ sessionId: 'sess-old', cwd: dir, mcpServers: [{ headers: [{ name: 'Authorization', value: `Bearer ${TOKEN}` }] }] });
      expect(typed(events, 'provider_session')).toEqual([{ id: 'sess-old' }]);
      expect(prompts()).toEqual(['KNOWLEDGE\n\n---\n\nUser assignment:\nAgain']);
    });

    it('loads it when the agent cannot resume, and drops the history the agent replays', async () => {
      vi.stubEnv('FAKE_RESUME', '0');
      vi.stubEnv('FAKE_LOAD', '1');
      const { events, run } = start('Again', { providerSessionId: 'sess-old' });
      await run;
      expect(requests().map((r) => r.method)).toContain('session/load');
      expect(typed(events, 'message_assistant').map((m) => m.content)).toEqual(['did: KNOWLEDGE\n\n---\n\nUser assignment:\nAgain']);
      expect(typed(events, 'message_user')).toEqual([]);
    });

    it('starts a new session, and says so, when the agent can neither resume nor load', async () => {
      vi.stubEnv('FAKE_RESUME', '0');
      const { events, run } = start('Again', { providerSessionId: 'sess-old' });
      await run;
      expect(requests().map((r) => r.method)).toContain('session/new');
      expect(typed(events, 'notice').map((n) => n.message)).toEqual([expect.stringContaining('no way to reopen')]);
      expect(typed(events, 'provider_session')).toEqual([{ id: 'sess-new' }]);
    });

    it('starts a new session, and says so, when the agent no longer has the old one', async () => {
      vi.stubEnv('FAKE_RESUME_FAIL', '1');
      const { events, run } = start('Again', { providerSessionId: 'sess-old' });
      await run;
      expect(typed(events, 'notice').map((n) => n.message)).toEqual([expect.stringContaining('could not reopen')]);
      expect(typed(events, 'provider_session')).toEqual([{ id: 'sess-new' }]);
    });
  });

  describe('the mode', () => {
    it('is auto for a run that may change files, as the other agents run: agy approves edits and commands itself', async () => {
      const { events, run } = start('Build it');
      await run;
      expect(modeCalls()).toEqual([{ sessionId: 'sess-new', configId: 'mode', value: 'auto' }]);
      expect(requests().map((r) => r.method)).not.toContain('session/set_mode');
      expect(typed(events, 'notice')).toEqual([]);
    });

    it('is set again on a resumed session: agy forgets a session’s mode when its process ends', async () => {
      const { run } = start('Again', { providerSessionId: 'sess-old' });
      await run;
      expect(requests().map((r) => r.method)).toEqual(['initialize', 'session/resume', 'session/set_config_option', 'session/prompt', 'session/close']);
      expect(modeCalls()).toEqual([{ sessionId: 'sess-old', configId: 'mode', value: 'auto' }]);
    });

    it('is left in default for a read-only run, where agy asks about every edit and the handler refuses it', async () => {
      const { events, run } = start('Look around', { access: 'read-only' });
      await run;
      expect(modeCalls()).toEqual([]);
      expect(typed(events, 'notice')).toEqual([]);
    });

    it('comes before the first prompt, so the first turn already runs in it', async () => {
      const { run } = start('Build it');
      await run;
      const methods = requests().map((r) => r.method);
      expect(methods.indexOf('session/set_config_option')).toBeLessThan(methods.indexOf('session/prompt'));
    });

    it('still sends the permission requests agy raises in auto mode through the session’s gate', async () => {
      const asked: string[] = [];
      const { run } = start('run a tool kind=execute', {}, async (tool) => { asked.push(tool); return false; });
      await run;
      expect(modeCalls()).toHaveLength(1);
      expect(asked).toHaveLength(1);
    });

    it('is a notice, never a failure, when agy offers no mode or will not take auto', async () => {
      vi.stubEnv('FAKE_NO_MODE', '1');
      const missing = start('Build it');
      await missing.run;
      expect(typed(missing.events, 'notice').map((n) => n.message)).toEqual([expect.stringContaining('offers no auto mode')]);
      expect(typed(missing.events, 'coding_result')).toHaveLength(1);
      expect(modeCalls()).toEqual([]);

      vi.stubEnv('FAKE_NO_MODE', '0');
      vi.stubEnv('FAKE_MODE_REFUSE', '1');
      const refused = start('Build it');
      await refused.run;
      expect(typed(refused.events, 'notice').map((n) => n.message)).toEqual([expect.stringContaining('did not take its auto mode')]);
      expect(typed(refused.events, 'coding_result')).toHaveLength(1);
    });

    it('says nothing for a read-only run when agy has no mode option', async () => {
      vi.stubEnv('FAKE_NO_MODE', '1');
      const { events, run } = start('Look around', { access: 'read-only' });
      await run;
      expect(typed(events, 'notice')).toEqual([]);
    });
  });

  describe('the model and the effort', () => {
    it('are set through the agent’s own configuration options, found by category and matched by name', async () => {
      const { run } = start('Build it', { model: 'agy-pro', effort: 'High' });
      await run;
      expect(optionCalls().map((r) => r.params))
        .toEqual([{ sessionId: 'sess-new', configId: 'model', value: 'agy-pro' }, { sessionId: 'sess-new', configId: 'thought_level', value: 'high' }]);
    });

    it('split a model id that carries its effort the way agy names them (gemini-4-neon-high)', async () => {
      const { events, run } = start('Build it', { model: 'agy-pro-high' });
      await run;
      expect(optionCalls().map((r) => r.params))
        .toEqual([{ sessionId: 'sess-new', configId: 'model', value: 'agy-pro' }, { sessionId: 'sess-new', configId: 'thought_level', value: 'high' }]);
      expect(typed(events, 'notice')).toEqual([]);
    });

    it('take an effort that was asked for over the one a model id carries', async () => {
      const { run } = start('Build it', { model: 'agy-pro-high', effort: 'low' });
      await run;
      expect(optionCalls().map((r) => r.params.value)).toEqual(['agy-pro', 'low']);
    });

    it('send nothing when unset, or when already the agent’s value', async () => {
      const { run } = start('Build it', { model: '', effort: 'medium' });
      await run;
      expect(optionCalls()).toEqual([]);
    });

    it('a value the agent does not list is a notice, not a failure', async () => {
      const { events, run } = start('Build it', { model: 'gemini-9', effort: 'ludicrous' });
      await run;
      const notices = typed(events, 'notice').map((n) => n.message);
      expect(notices).toEqual([expect.stringContaining('does not list the model “gemini-9” (it offers: agy-flash, agy-pro)'), expect.stringContaining('does not list the effort “ludicrous”')]);
      expect(optionCalls()).toEqual([]);
      expect(typed(events, 'coding_result')).toHaveLength(1);
    });

    it('say so when the agent has no such setting', async () => {
      vi.stubEnv('FAKE_NO_CONFIG', '1');
      const { events, run } = start('Build it', { model: 'agy-pro' });
      await run;
      expect(typed(events, 'notice').map((n) => n.message)).toEqual([expect.stringContaining('offers no model setting'), expect.stringContaining('offers no auto mode')]);
    });
  });

  describe('when it cannot run', () => {
    it('is a failed run telling the user to sign in when the agent asks for authentication', async () => {
      vi.stubEnv('FAKE_AUTH_FAIL', '1');
      const { run } = start('Build it');
      await expect(run).rejects.toThrow(/agy acp --login/);
    });

    it('says the same for a chat resuming a session', async () => {
      vi.stubEnv('FAKE_AUTH_FAIL', '1');
      const { run } = start('Build it', { providerSessionId: 'sess-old' });
      await expect(run).rejects.toThrow(/agy acp --login/);
    });

    it('is a failed run, not an uncaught exception, when the binary is missing', async () => {
      vi.stubEnv('SYNDATIS_AGY_BIN', join(dir, 'no-such-agy'));
      const { run } = start('Build it');
      await expect(run).rejects.toThrow(`The Antigravity CLI at ${join(dir, 'no-such-agy')} was not found.`);
    });

    it('names agy when it is not on PATH', async () => {
      vi.stubEnv('SYNDATIS_AGY_BIN', '');
      vi.stubEnv('PATH', dir);
      const { run } = start('Build it');
      await expect(run).rejects.toThrow('Antigravity CLI (agy) is not on PATH.');
    });

    it('is a failed run naming the directory when the working directory is gone', async () => {
      const { run } = start('Build it', { projectDirectory: join(dir, 'gone') });
      await expect(run).rejects.toThrow(`The working directory ${join(dir, 'gone')} does not exist.`);
    });

    it('fails with the agent’s own message when a turn fails, and does not try again', async () => {
      const { events, run } = start('please fail');
      await expect(run).rejects.toThrow('internal failure');
      expect(typed(events, 'coding_result')).toEqual([{ text: 'did: please fail', failed: true }]);
      expect(prompts()).toHaveLength(1);
    });

    it('fails with the quota message as it is, with one request and no retry', async () => {
      const { run } = start('over the quota');
      await expect(run).rejects.toThrow('Quota exhausted');
      expect(prompts()).toHaveLength(1);
    });

    it('reports the exit of an agent that dies mid-turn, with what it said, and no credential in it', async () => {
      const { run } = start('crash now');
      const failure = await run.then(() => undefined, (error: Error) => error);
      expect(failure?.message).toContain('Antigravity exited (3)');
      expect(failure?.message).toContain('boom');
      expect(failure?.message).not.toContain('abc123def456ghi');
    });
  });

  it('takes its one prompt from the run when it has no live input', async () => {
    const events: SessionEvent[] = [];
    await runAntigravityAcp({ provider: 'antigravity', projectDirectory: dir, prompt: 'Just this', access: 'workspace-write' } as CodingRun,
      (event) => { events.push(event); }, async () => true, new AbortController().signal, lease);
    expect(prompts()).toEqual(['Just this']);
    expect(typed(events, 'coding_result')).toEqual([{ text: 'did: Just this' }]);
  });

  it('does not close a session the agent cannot close', async () => {
    vi.stubEnv('FAKE_CLOSE', '0');
    const { run } = start('Build it');
    await run;
    expect(requests().map((r) => r.method)).not.toContain('session/close');
  });
});
