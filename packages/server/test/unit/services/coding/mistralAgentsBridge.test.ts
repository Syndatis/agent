/**
 * The real Python bridge and the real Mistral Agents SDK behind `runMistralAgents`,
 * with the SDK's model replaced by the bridge's scripted one, so no request goes
 * to Mistral and no key is used: client tools run in the project behind the
 * permission gate, the SDK's own approval, the knowledge MCP server reached over
 * loopback, a resumed conversation and a stop.
 *
 * Off unless the SDK is at hand (the unit suite must not need Python or the network):
 *   SYNDATIS_MISTRAL_BRIDGE_PYTHON=<a python with mistralai-agents==1.1.0>, or
 *   SYNDATIS_MISTRAL_BRIDGE_UV=1, which runs the default `uv run ...` command from uv's cache (UV_OFFLINE).
 * To prove nothing leaves the machine, run it in a network namespace with only loopback:
 *   unshare -rn sh -c 'ip link set lo up; pnpm vitest run test/unit/services/coding/mistralAgentsBridge.test.ts'
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WorkspaceRegistry, setWorkspaceRegistry } from '@syndatis-agent/core/services/workspace/index';
import type { SessionEvent } from '@syndatis-agent/session-view';
import express from 'express';

import { mistralAgentsBridgePath } from '../../../../src/services/agent/mistral-agents.js';
import { runMistralAgents } from '../../../../src/services/coding/mistral-agents-run.js';
import { CodingInput, type CodingRun, type PermissionRequest } from '../../../../src/services/coding/runner.js';
import { KnowledgeMcpBridge, KNOWLEDGE_MCP_PATH } from '../../../../src/services/KnowledgeMcpBridge.js';

const python = process.env.SYNDATIS_MISTRAL_BRIDGE_PYTHON;
const viaUv = process.env.SYNDATIS_MISTRAL_BRIDGE_UV === '1';
const live = (python || viaUv) ? describe : describe.skip;

live('the Python bridge with the Mistral Agents SDK and a scripted model', () => {
  let dir: string;
  let project: string;
  let script: string;
  let server: HttpServer;
  let endpoint: string;
  let knowledge: KnowledgeMcpBridge;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mistral-bridge-'));
    project = join(dir, 'project');
    mkdirSync(project);
    writeFileSync(join(project, 'note.txt'), 'hello from the note\n');
    script = join(dir, 'script.json');
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_DIR', join(dir, 'home'));
    vi.stubEnv('SYNDATIS_MISTRAL_BRIDGE_TEST', '1');
    vi.stubEnv('SYNDATIS_MISTRAL_BRIDGE_SCRIPT', script);
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_GRACE_MS', '100');
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_IDLE_MS', '200');
    // The scripted bridge never uses it; the default command needs one to start.
    vi.stubEnv('MISTRAL_API_KEY', 'sk-not-a-real-key-for-the-scripted-model');
    if (python) vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', `"${python}" "${mistralAgentsBridgePath()}"`);
    else { vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', ''); vi.stubEnv('UV_OFFLINE', '1'); }
    const registry = new WorkspaceRegistry(join(dir, 'workspace.json'));
    registry.ensureDefaults();
    setWorkspaceRegistry(registry);
    knowledge = new KnowledgeMcpBridge(() => endpoint);
    const app = express();
    app.use(express.json());
    app.use(KNOWLEDGE_MCP_PATH, knowledge.router());
    server = await new Promise<HttpServer>((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}${KNOWLEDGE_MCP_PATH}`;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await knowledge.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const steps = (list: Array<Record<string, unknown>>) => writeFileSync(script, JSON.stringify(list));
  function start(prompt: string, extra: Partial<CodingRun> = {}, permission: PermissionRequest = async () => true) {
    const lease = knowledge.issue({ sessionId: 's1', provider: 'mistral-agents', projectDirectory: project, projectId: 'general', taskId: 'general:default', readOnly: extra.access !== 'workspace-write' });
    const input = new CodingInput();
    input.push(prompt);
    const events: SessionEvent[] = [];
    const controller = new AbortController();
    const run = runMistralAgents({ provider: 'mistral-agents', projectDirectory: project, prompt, input, access: 'workspace-write', ...extra } as CodingRun,
      (event) => { events.push(event); }, permission, controller.signal, { ...lease, instructions: 'KNOWLEDGE' }).finally(() => lease.close());
    return { input, events, controller, run };
  }
  const typed = (events: SessionEvent[], type: string) => events.filter((e) => e.type === type).map((e) => e.data as Record<string, any>);

  it('runs file tools in the project, asks once for a change, reaches the knowledge server, and answers', async () => {
    steps([
      { call: 'fs_read', args: { path: 'note.txt' } },
      { call: 'fs_write', args: { path: 'out.txt', content: 'written by the agent' } },
      { call: 'syndatis_knowledge_deliverable_list', args: {} },
      { reply: 'All three worked.', reasoning: 'checking' },
    ]);
    const asked: string[] = [];
    const { events, run } = start('Do the three things', {}, async (tool) => { asked.push(tool); return true; });
    await run;
    expect(asked).toEqual(['fs_write']);
    expect(readFileSync(join(project, 'out.txt'), 'utf8')).toBe('written by the agent');
    expect(typed(events, 'tool_call').map((c) => c.name)).toEqual(['fs_read', 'fs_write', 'deliverable_list']);
    const results = typed(events, 'tool_result');
    expect(results.map((r) => r.name)).toEqual(['fs_read', 'fs_write', 'deliverable_list']);
    expect(results[0].result).toContain('hello from the note');
    expect(results[1].result).toContain('"ok": true');
    expect(results[2].error).toBeUndefined();
    expect(results[2].result).toContain('deliverables');
    expect(typed(events, 'message_assistant').map((m) => m.content)).toEqual(['All three worked.']);
    expect(typed(events, 'coding_result')).toEqual([{ text: 'All three worked.' }]);
    expect(typed(events, 'coding_turn_end')).toEqual([{ background: [] }]);
  }, 60_000);

  it('a refusal reaches the model as the tool result, and nothing is written', async () => {
    steps([{ call: 'fs_write', args: { path: 'out.txt', content: 'x' } }, { reply: 'Understood.' }]);
    const { events, run } = start('Write it', {}, async () => false);
    await run;
    expect(existsSync(join(project, 'out.txt'))).toBe(false);
    expect(typed(events, 'tool_result')[0].error).toBeTruthy();
    expect(typed(events, 'message_assistant').map((m) => m.content)).toEqual(['Understood.']);
  }, 60_000);

  it('a read-only run has no write tool for the model to call', async () => {
    steps([{ call: 'fs_write', args: { path: 'out.txt', content: 'x' } }, { reply: 'It was refused.' }]);
    const { events, run } = start('Write it', { access: 'read-only' });
    await run;
    expect(existsSync(join(project, 'out.txt'))).toBe(false);
    expect(typed(events, 'tool_result')[0].error).toBeTruthy();
  }, 60_000);

  it('replays the saved conversation into a later run, and a stop interrupts a turn the model never finishes', async () => {
    steps([{ reply: 'First answer.' }]);
    const first = start('First question');
    await first.run;
    const id = typed(first.events, 'provider_session')[0].id as string;

    steps([{ echo: true }]);
    const second = start('Second question', { providerSessionId: id });
    await second.run;
    // system prompt, the first exchange (user, assistant) and the new question.
    expect(typed(second.events, 'message_assistant').map((m) => m.content)).toEqual(['system,user,assistant,user']);

    steps([{ hold: true }]);
    const third = start('Never answered', { providerSessionId: id });
    await vi.waitFor(() => expect(typed(third.events, 'provider_session')).toHaveLength(1), { timeout: 30_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    third.controller.abort();
    await expect(third.run).resolves.toBeUndefined();
  }, 120_000);

  it('replays tool calls and their results too, and the model sees them in order', async () => {
    steps([{ call: 'fs_read', args: { path: 'note.txt' } }, { reply: 'It says hello.' }]);
    const first = start('Read the note');
    await first.run;
    const id = typed(first.events, 'provider_session')[0].id as string;
    steps([{ echo: true }]);
    const second = start('What did it say?', { providerSessionId: id });
    await second.run;
    expect(typed(second.events, 'message_assistant').map((m) => m.content)).toEqual(['system,user,assistant,tool,assistant,user']);
  }, 90_000);

  it('steers a message into the running turn, and a stop kills the command a call is running', async () => {
    steps([{ delay: 2 }, { reply: 'first reply' }, { echo: true }]);
    const steered = start('Start');
    await vi.waitFor(() => expect(typed(steered.events, 'notice').length + typed(steered.events, 'tool_call').length).toBeGreaterThan(0), { timeout: 40_000 });
    steered.input.push('and also this', { priority: 'next', id: 'steer-1' });
    await steered.run;
    expect(typed(steered.events, 'coding_delivered')).toEqual([{ ids: ['steer-1'], mode: 'steer' }]);
    // The call in flight finished as it was; the steered message came with the next one.
    expect(typed(steered.events, 'message_assistant').map((m) => m.content)).toEqual(['first reply', 'system,user,assistant,user']);

    steps([{ call: 'shell_exec', args: { command: 'sleep 30', timeout_ms: 60_000 } }, { reply: 'never' }]);
    const stopped = start('Run it', {}, async () => true);
    await vi.waitFor(() => expect(typed(stopped.events, 'tool_call')).toHaveLength(1), { timeout: 40_000 });
    const began = Date.now();
    stopped.controller.abort();
    await expect(stopped.run).resolves.toBeUndefined();
    expect(Date.now() - began).toBeLessThan(10_000);
  }, 150_000);

  it('a failed model call fails the run with its reason', async () => {
    steps([{ fail: 'the model is out of credit' }]);
    const { run } = start('Anything');
    await expect(run).rejects.toThrow('the model is out of credit');
  }, 60_000);
});
