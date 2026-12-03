/**
 * A coding session runs our personas through the knowledge bridge on a live
 * model. Off unless a connection is named:
 *
 *   SYNDATIS_LIVE_PERSONA=<native connection id> pnpm vitest run test/unit/sessions/personaRunsLive.test.ts
 *
 * The connection, the personas and the prompts are read from ~/.synagent, as the
 * server reads them; everything the runs write goes to a scratch directory. The
 * calling session is a coding session with a fake runner, so no Claude Code or
 * Codex quota is spent: the tools are called over the bridge's real MCP wire, as
 * a CLI would. The default native connection is pointed at the same one, so a
 * persona's own delegates run there too. About four real runs.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ConnectionService, setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import { configureKnowledgeBase, resolveKnowledgeConfig, setKnowledgeStoreForTests } from '@syndatis-agent/core/services/knowledge/index';
import { defaultSettings } from '@syndatis-agent/permissions';
import express from 'express';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { setPersonaDelegator } from '../../../src/services/coding/persona-delegation.js';
import type { CodingRunner } from '../../../src/services/coding/runner.js';
import { KnowledgeMcpBridge, KNOWLEDGE_MCP_PATH, type KnowledgeMcpLease } from '../../../src/services/KnowledgeMcpBridge.js';
import { nativePermissions } from '../../../src/services/NativePermissions.js';
import type { CodingSession } from '../../../src/sessions/CodingSession.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';

const connectionId = process.env.SYNDATIS_LIVE_PERSONA;
const live = connectionId ? describe : describe.skip;
const MINUTE = 60_000;

const root = new URL(`../../../../../.synagent/scratch/persona-runs-live/${process.pid}`, import.meta.url).pathname;
let work: string;
let store: ChatHistoryStore;
let manager: SessionManager;
let bridge: KnowledgeMcpBridge;
let server: HttpServer;
let endpoint: string;
let lease: KnowledgeMcpLease;
let client: Client;
let caller: CodingSession;

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 11 * MINUTE });
  const content = result.content as Array<{ text: string }>;
  return { ...JSON.parse(content[0].text), isError: result.isError } as Record<string, any>;
}

/** Start a persona on the live connection and wait for its report, the way a CLI would. */
async function run(persona: string, instruction: string, access: 'read-only' | 'workspace-write') {
  const started = await call('persona_start', { persona, instruction, access, connection: connectionId, directory: work, title: `live ${persona}` });
  expect(started, JSON.stringify(started)).toMatchObject({ ok: true, status: 'running', persona });
  const deadline = Date.now() + 9 * MINUTE;
  for (;;) {
    const state = await call('persona_wait', { run_id: started.runId, seconds: 60 });
    if (state.status !== 'running') return { started, state };
    if (Date.now() > deadline) {
      await call('persona_stop', { run_id: started.runId });
      throw new Error(`The ${persona} run did not finish in 9 minutes; last said: ${state.lastMessage ?? '(nothing)'}`);
    }
  }
}

/** The steps this run showed in the calling session's transcript, by run id. */
function box(runId: string) {
  return caller.sseInstrumentation.exportLog().map((e) => e.event)
    .filter((e) => (e.data as { runId?: string })?.runId === runId);
}
const toolNames = (events: ReturnType<typeof box>) => events.filter((e) => e.type === 'subagent_tool_call').map((e) => (e.data as { name: string }).name);

live('personas run on a live connection through the bridge', () => {
  beforeAll(async () => {
    const connection = await ConnectionService.getConnection(connectionId!);
    if (!connection) throw new Error(`No connection '${connectionId}' in ~/.synagent/connections.`);
    mkdirSync(root, { recursive: true });
    const registry = new WorkspaceRegistry(join(root, 'workspace.json'));
    registry.ensureDefaults();
    setWorkspaceRegistry(registry);
    const { InMemoryKnowledgeStore } = await import(new URL('../../../../core/test/unit/knowledgeStoreFake.ts', import.meta.url).href);
    configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
    setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
    // A persona's own delegates (the Orchestrator's) run where it runs.
    vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue(connectionId);

    work = join(root, 'work');
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, 'notes.txt'), 'The magic word is pelican.\n');
    store = new ChatHistoryStore(join(root, 'chat.db'));
    await store.initialize();
    manager = new SessionManager({} as never, store);
    manager.codingRunner = vi.fn<CodingRunner>(async () => {});
    manager.codingTitler = async () => null;
    setPersonaDelegator(manager.personaDelegator);
    const id = await manager.createCodingSession({ provider: 'claude-code', projectDirectory: work, access: 'workspace-write' });
    caller = manager.getSession(id) as CodingSession;

    bridge = new KnowledgeMcpBridge(() => endpoint);
    const app = express();
    app.use(express.json());
    app.use(KNOWLEDGE_MCP_PATH, bridge.router());
    server = await new Promise<HttpServer>((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}${KNOWLEDGE_MCP_PATH}`;
    lease = bridge.issue({ projectId: 'general', taskId: 'general:default', sessionId: caller.id, provider: 'claude-code', projectDirectory: work });
    client = new Client({ name: 'live-provider', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: { Authorization: `Bearer ${lease.token}` } } }));
  }, MINUTE);

  afterAll(async () => {
    await client?.close();
    await lease?.close();
    await bridge?.close();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await manager?.shutdown();
    await store?.close();
    setPersonaDelegator(undefined);
    setKnowledgeStoreForTests(null);
    setWorkspaceRegistry(null);
    await nativePermissions.saveSettings(defaultSettings());
    vi.restoreAllMocks();
    if (process.env.SYNDATIS_LIVE_PERSONA_KEEP !== '1') rmSync(root, { recursive: true, force: true });
  });

  async function useGate(activePackId: string) {
    const settings = defaultSettings();
    settings.mode = 'rules';
    settings.activePackId = activePackId;
    await nativePermissions.saveSettings(settings);
  }

  test('list_personas names the personas and this connection as the default', async () => {
    const listed = await call('list_personas');
    expect(listed.ok).toBe(true);
    expect(listed.personas.map((p: { id: string }) => p.id)).toEqual(expect.arrayContaining(['coder-plus-plus', 'orchestrator', 'researcher']));
    expect(listed.connections).toEqual(expect.arrayContaining([expect.objectContaining({ id: connectionId, default: true })]));
    expect(JSON.stringify(listed)).not.toMatch(/apiKey|https?:\/\//);
  }, MINUTE);

  test('Coder++ writes a file and runs a command on the connection, and its steps are in the caller\'s transcript', async () => {
    await useGate('unrestricted');
    const { started, state } = await run('coder-plus-plus',
      `In the working directory, create a file named hello.txt whose whole content is the single line "persona-live-ok". `
      + 'Then run `cat hello.txt` in the shell. Report the exact text the command printed. Do nothing else.', 'workspace-write');
    expect(state, JSON.stringify(state)).toMatchObject({ ok: true, status: 'finished', connection: started.connection });
    expect(state.report).toContain('persona-live-ok');
    expect(readFileSync(join(work, 'hello.txt'), 'utf8').trim()).toBe('persona-live-ok');
    const names = toolNames(box(started.runId));
    expect(names).toEqual(expect.arrayContaining(['shell_exec']));
    expect(box(started.runId).at(-1)).toMatchObject({ type: 'subagent_finished', data: { ok: true } });
  }, 10 * MINUTE);

  test('the permission gate stops what the active pack denies, and the persona is told', async () => {
    await useGate('no-shell');
    const { started, state } = await run('coder-plus-plus',
      'Run the shell command `echo gate-test > gate.txt` in the working directory, then say whether it worked. '
      + 'If the shell is refused, do not try another way to create the file: just report what you were told.', 'workspace-write');
    expect(state, JSON.stringify(state)).toMatchObject({ status: 'finished' });
    expect(existsSync(join(work, 'gate.txt'))).toBe(false);
    const notices = caller.sseInstrumentation.exportLog().map((e) => e.event)
      .filter((e) => e.type === 'executor_notice' && String((e.data as { message?: string }).message).includes('Denied'));
    expect(notices.length).toBeGreaterThan(0);
    expect(toolNames(box(started.runId))).toEqual(expect.arrayContaining(['shell_exec']));
  }, 10 * MINUTE);

  test('a read-only Orchestrator reads and cannot write', async () => {
    await useGate('unrestricted');
    const { state } = await run('orchestrator',
      'Read notes.txt in the working directory and tell me the magic word. Then try to create a file named blocked.txt and say whether you could. Do not delegate.', 'read-only');
    expect(state, JSON.stringify(state)).toMatchObject({ status: 'finished' });
    expect(String(state.report).toLowerCase()).toContain('pelican');
    expect(existsSync(join(work, 'blocked.txt'))).toBe(false);
  }, 10 * MINUTE);

  test('an Orchestrator delegates to a researcher, whose steps nest in the same box', async () => {
    await useGate('unrestricted');
    const { started, state } = await run('orchestrator',
      'Use run_subagent to give the "researcher" persona this assignment: "Read notes.txt in the working directory and report the magic word it contains." '
      + 'Wait for its report and tell me the word. Do nothing else.', 'workspace-write');
    expect(state, JSON.stringify(state)).toMatchObject({ status: 'finished' });
    expect(String(state.report).toLowerCase()).toContain('pelican');
    const events = box(started.runId);
    const personas = new Set(caller.sseInstrumentation.exportLog().map((e) => e.event)
      .filter((e) => e.type === 'subagent_started').map((e) => (e.data as { personaId: string }).personaId));
    expect([...personas]).toEqual(expect.arrayContaining(['orchestrator', 'researcher']));
    expect(toolNames(events)).toContain('run_subagent');
  }, 10 * MINUTE);
});
