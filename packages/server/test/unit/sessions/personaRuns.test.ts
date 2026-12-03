/**
 * A Claude Code, Codex, Antigravity or Mistral Agents session runs one of our
 * personas on a native connection through the knowledge bridge: persona_start
 * returns at once, persona_wait collects the report, stopping the caller stops
 * the run, and the persona's tool calls pass the native permission gate.
 */
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { runPersonaSubagent, type RunPersonaSubagentOptions, type SubagentResult } from '@syndatis-agent/core/agents/persona-subagent';
import type { Tool, ToolCall } from '@syndatis-agent/core/classes/LLMExecutor';
import { runWithSessionContext } from '@syndatis-agent/core/lib/session-context';
import { getToolAbortSignal, runWithToolAbortSignal } from '@syndatis-agent/core/lib/tool-abort';
import { authorizeToolCall } from '@syndatis-agent/core/lib/tool-permissions';
import { ConnectionService, FileService, PersonaService, setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import { configureKnowledgeBase, resolveKnowledgeConfig, setKnowledgeStoreForTests } from '@syndatis-agent/core/services/knowledge/index';
import { defaultSettings, RISK_DIMENSIONS, type RiskScores } from '@syndatis-agent/permissions';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { createPersonaTools, setPersonaDelegator } from '../../../src/services/coding/persona-delegation.js';
import { MAX_RUNNING_PERSONA_RUNS } from '../../../src/services/coding/persona-runs.js';
import type { CodingRunner } from '../../../src/services/coding/runner.js';
import { NativePermissions, nativePermissions } from '../../../src/services/NativePermissions.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';

vi.mock('@syndatis-agent/core/agents/persona-subagent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@syndatis-agent/core/agents/persona-subagent')>()),
  runPersonaSubagent: vi.fn(),
}));

const root = new URL(`../../../../../.synagent/scratch/persona-runs/${process.pid}`, import.meta.url).pathname;
let dir: string;
let store: ChatHistoryStore;
let manager: SessionManager;
/** Lets a fake persona run finish; keyed by its run id. */
let gates: Map<string, () => void>;
/** The options each fake persona run was started with, by run id. */
let started: Map<string, RunPersonaSubagentOptions>;

const connections = [
  { id: 'qwen', name: 'Local Qwen', provider: 'openai-compatible', model: 'qwen-3', apiKey: 'sk-secret', baseUrl: 'http://127.0.0.1:1234/v1' },
  { id: 'fast', name: 'Fast', provider: 'openai-compatible', model: 'fast-1', maxParallel: 2 },
  { id: 'cc', name: 'Claude Code', provider: 'claude-code' },
  { id: 'off', name: 'Spent', provider: 'openai', active: false },
];
const personas = [
  { id: 'coder-plus-plus', name: 'Coder++', description: 'Writes code', connectionId: '', nativePlugins: ['file-system', 'shell-exec'] },
  { id: 'orchestrator', name: 'Orchestrator', description: 'Coordinates work', connectionId: '' },
  { id: 'pinned', name: 'Pinned', description: 'Lives on a CLI connection', connectionId: 'cc' },
];

function fakePersona(report = 'PERSONA REPORT') {
  vi.mocked(runPersonaSubagent).mockImplementation(async (options): Promise<SubagentResult> => {
    const runId = options.runId!;
    started.set(runId, options);
    options.host?.emit({ kind: 'started', runId, personaId: options.personaId, personaName: 'Persona', instruction: options.instruction });
    options.host?.emit({ kind: 'message', runId, personaId: options.personaId, content: 'Reading the parser.' });
    let cancelled = false;
    const unregister = options.host?.registerCancel?.(() => { cancelled = true; gates.get(runId)?.(); });
    await new Promise<void>((resolve) => { gates.set(runId, resolve); });
    unregister?.();
    const result: SubagentResult = cancelled
      ? { ok: false, persona: options.personaId, error: 'The parent session was interrupted.', partial: 'half', turns: 1 }
      : { ok: true, persona: options.personaId, report, turns: 2 };
    options.host?.emit(result.ok ? { kind: 'finished', runId, personaId: options.personaId, ok: true, report } : { kind: 'finished', runId, personaId: options.personaId, ok: false, error: result.error });
    return result;
  });
}

async function parent(extra: Record<string, unknown> = {}): Promise<CodingSession> {
  const id = await manager.createCodingSession({ provider: 'claude-code', projectDirectory: dir, access: 'workspace-write', ...extra });
  return manager.getSession(id) as CodingSession;
}

beforeEach(async () => {
  dir = join(root, Math.random().toString(36).slice(2));
  mkdirSync(dir, { recursive: true });
  setWorkspaceRegistry(new WorkspaceRegistry(join(dir, 'workspace.json')));
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
  manager = new SessionManager({} as never, store);
  gates = new Map();
  started = new Map();
  manager.codingRunner = vi.fn<CodingRunner>(async () => {});
  manager.codingTitler = async () => null;
  setPersonaDelegator(manager.personaDelegator);
  vi.spyOn(PersonaService, 'getPersona').mockImplementation(async (id: string) => (personas.find((p) => p.id === id) ?? null) as never);
  vi.spyOn(PersonaService, 'listPersonas').mockResolvedValue(personas as never);
  vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue(connections as never);
  vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id: string) => (connections.find((c) => c.id === id) ?? null) as never);
  vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue('qwen');
  fakePersona();
});

afterEach(async () => {
  for (const release of gates.values()) release();
  await manager.shutdown();
  await store.close();
  setPersonaDelegator(undefined);
  setWorkspaceRegistry(null);
  vi.restoreAllMocks();
  vi.mocked(runPersonaSubagent).mockReset();
  rmSync(dir, { recursive: true, force: true });
});

describe('the persona runs', () => {
  test('start returns at once; wait answers running, then the report; the box is in the caller\'s transcript', async () => {
    const caller = await parent();
    const result = await manager.personaDelegator.start(caller.id, {
      persona: 'coder-plus-plus', instruction: 'Fix the parser.', access: 'workspace-write', title: 'Fix parser',
      guidelinesNote: { message: 'Added 1 guideline by keyword matching.', level: 'warning' },
    });
    if (!result.ok) throw new Error(result.error);
    expect(result).toMatchObject({ persona: 'coder-plus-plus', personaName: 'Coder++', connection: 'Local Qwen' });
    await vi.waitFor(() => expect(gates.has(result.runId)).toBe(true));

    expect(await manager.personaDelegator.wait(caller.id, result.runId, 20)).toMatchObject({ state: 'running', persona: 'coder-plus-plus', lastMessage: 'Reading the parser.' });
    gates.get(result.runId)!();
    expect(await manager.personaDelegator.wait(caller.id, result.runId, 5_000)).toMatchObject({
      state: 'finished', status: 'finished', access: 'workspace-write', result: { ok: true, report: 'PERSONA REPORT', turns: 2 },
    });

    const box = caller.sseInstrumentation.exportLog().map((e) => e.event).filter((e) => (e.data as { runId?: string })?.runId === result.runId);
    expect(box[0]).toMatchObject({ type: 'subagent_started', data: { personaId: 'coder-plus-plus' } });
    expect(box.at(-1)).toMatchObject({ type: 'subagent_finished', data: { ok: true, report: 'PERSONA REPORT' } });

    // Asked again the answer stands; another session is told nothing.
    expect(await manager.personaDelegator.wait(caller.id, result.runId, 10)).toMatchObject({ state: 'finished' });
    expect(await manager.personaDelegator.wait('sess_someone_else', result.runId, 10)).toEqual({ state: 'unknown' });
  });

  test('the run is told its id, directory, connection, TODO element and access', async () => {
    const caller = await parent();
    const result = await manager.personaDelegator.start(caller.id, {
      persona: 'orchestrator', instruction: 'Plan it.', access: 'read-only', connection: 'fast', directory: dir, todo: 'Plan',
    });
    if (!result.ok) throw new Error(result.error);
    await vi.waitFor(() => expect(started.has(result.runId)).toBe(true));
    const options = started.get(result.runId)!;
    expect(options).toMatchObject({
      runId: result.runId, personaId: 'orchestrator', connectionId: 'fast', workingDirectory: dir, todo: 'Plan', readOnly: true,
    });
    // The orchestrating agent is the caller: no persona is barred, and a read-only run makes its children read-only.
    expect(options.host).toMatchObject({ readOnly: true });
    expect(options.host!.allowed).toBeUndefined();
    expect(result.connection).toBe('Fast');

    // A connection named by its name works as well as by id; no directory means the caller's.
    const byName = await manager.personaDelegator.start(caller.id, { persona: 'coder-plus-plus', instruction: 'X', access: 'workspace-write', connection: 'local qwen' });
    if (!byName.ok) throw new Error(byName.error);
    await vi.waitFor(() => expect(started.has(byName.runId)).toBe(true));
    expect(started.get(byName.runId)).toMatchObject({ connectionId: 'qwen', workingDirectory: realpathSync(dir) });
    expect(started.get(byName.runId)!.readOnly).toBeUndefined();
  });

  test('refuses what cannot run, and says why', async () => {
    const caller = await parent();
    const start = (req: Partial<Parameters<typeof manager.personaDelegator.start>[1]>) =>
      manager.personaDelegator.start(caller.id, { persona: 'coder-plus-plus', instruction: 'X', access: 'read-only', ...req });
    expect(await start({ persona: 'nobody' })).toMatchObject({ ok: false, error: expect.stringContaining('Available: coder-plus-plus, orchestrator, pinned') });
    expect(await start({ connection: 'cc' })).toMatchObject({ ok: false, error: expect.stringMatching(/coding CLI, not a model/) });
    expect(await start({ connection: 'off' })).toMatchObject({ ok: false, error: expect.stringMatching(/deactivated/) });
    expect(await start({ connection: 'nope' })).toMatchObject({ ok: false, error: expect.stringMatching(/No connection 'nope'/) });
    // A persona pinned to a CLI connection runs on the default one, as run_subagent does.
    const pinned = await start({ persona: 'pinned' });
    expect(pinned).toMatchObject({ ok: true, connection: 'Local Qwen' });
    vi.mocked(ConnectionService.getDefaultExecutorConnectionId).mockResolvedValue(undefined);
    expect(await start({ persona: 'orchestrator' })).toMatchObject({ ok: false, error: expect.stringMatching(/no default native connection/) });
    // Only a coding session may start one.
    expect(await manager.personaDelegator.start('sess_nope', { persona: 'orchestrator', instruction: 'X', access: 'read-only' }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/Only a Claude Code/) });
  });

  test('caps the runs working at once, and the requests one connection takes', async () => {
    const caller = await parent();
    const start = (connection: string) => manager.personaDelegator.start(caller.id, { persona: 'coder-plus-plus', instruction: 'X', access: 'read-only', connection });
    // 'qwen' declares no maxParallel: one request at a time.
    const first = await start('qwen');
    expect(first.ok).toBe(true);
    expect(await start('qwen')).toMatchObject({ ok: false, error: expect.stringMatching(/allows 1 request at a time/) });
    // 'fast' takes two: three runs are working then, so a fourth is refused whatever it names.
    expect((await start('fast')).ok).toBe(true);
    expect((await start('fast')).ok).toBe(true);
    expect(await start('fast')).toMatchObject({ ok: false, error: expect.stringMatching(/most at once/) });
    expect(MAX_RUNNING_PERSONA_RUNS).toBe(3);
    // Another caller has its own count.
    const other = await parent();
    expect((await manager.personaDelegator.start(other.id, { persona: 'orchestrator', instruction: 'X', access: 'read-only', connection: 'qwen' })).ok).toBe(true);
    // A finished run frees its place.
    if (!first.ok) throw new Error('not started');
    await vi.waitFor(() => expect(gates.has(first.runId)).toBe(true));
    gates.get(first.runId)!();
    await manager.personaDelegator.wait(caller.id, first.runId, 5_000);
    expect((await start('qwen')).ok).toBe(true);
  });

  test('starts made at once cannot all pass the cap', async () => {
    const caller = await parent();
    const results = await Promise.all(Array.from({ length: 6 }, () =>
      manager.personaDelegator.start(caller.id, { persona: 'coder-plus-plus', instruction: 'X', access: 'read-only', connection: 'fast' })));
    expect(results.filter((r) => r.ok)).toHaveLength(2);
  });

  test('stopping the caller stops what it started; persona_stop stops one', async () => {
    const caller = await parent();
    const a = await manager.personaDelegator.start(caller.id, { persona: 'coder-plus-plus', instruction: 'A', access: 'read-only', connection: 'fast' });
    const b = await manager.personaDelegator.start(caller.id, { persona: 'orchestrator', instruction: 'B', access: 'read-only', connection: 'fast' });
    if (!a.ok || !b.ok) throw new Error('not started');
    await vi.waitFor(() => expect(gates.has(a.runId) && gates.has(b.runId)).toBe(true));

    expect(await manager.personaDelegator.stop('sess_someone_else', a.runId)).toMatchObject({ ok: false });
    expect(await manager.personaDelegator.stop(caller.id, a.runId)).toEqual({ ok: true, status: 'stopped' });
    expect(await manager.personaDelegator.wait(caller.id, a.runId, 5_000)).toMatchObject({ state: 'finished', status: 'stopped', result: { ok: false, partial: 'half' } });
    expect(await manager.personaDelegator.stop(caller.id, a.runId)).toEqual({ ok: true, status: 'already finished' });

    caller.interrupt();
    expect(await manager.personaDelegator.wait(caller.id, b.runId, 5_000)).toMatchObject({ state: 'finished', result: { ok: false, error: 'The parent session was interrupted.' } });
  });

  test('a run does not hang off the abort signal of the call that started it', async () => {
    const caller = await parent();
    let seen: AbortSignal | undefined;
    vi.mocked(runPersonaSubagent).mockImplementation(async (options) => {
      seen = getToolAbortSignal();
      await new Promise<void>((resolve) => { seen!.addEventListener('abort', () => resolve(), { once: true }); });
      return { ok: false, persona: options.personaId, error: 'aborted', turns: 0 };
    });
    // Started inside the (long answered) MCP request's own signal: aborting that must not touch the run.
    const request = new AbortController();
    const result = await runWithToolAbortSignal(request.signal, () =>
      manager.personaDelegator.start(caller.id, { persona: 'orchestrator', instruction: 'X', access: 'read-only' }));
    if (!result.ok) throw new Error(result.error);
    await vi.waitFor(() => expect(seen).toBeDefined());
    expect(seen).not.toBe(request.signal);
    request.abort();
    expect(seen!.aborted).toBe(false);
    await manager.personaDelegator.stop(caller.id, result.runId);
    expect(seen!.aborted).toBe(true);
  });

  test('the run\'s tool calls pass the native permission gate, with approvals shown in the caller', async () => {
    const caller = await parent();
    const scores = { ...Object.fromEntries([...RISK_DIMENSIONS, 'needsMoreContext'].map((key) => [key, 0])), accidentalRemoval: 0.9 } as RiskScores;
    const permissions = new NativePermissions(join(dir, 'permissions.json'), vi.fn(async () => scores));
    const settings = defaultSettings();
    settings.mode = 'rules-and-decision';
    settings.activePackId = 'unrestricted';
    vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(dir);
    await permissions.saveSettings(settings);
    for (const name of ['authorize', 'snapshot', 'subscribe', 'decide'] as const) {
      vi.spyOn(nativePermissions, name).mockImplementation(permissions[name].bind(permissions) as never);
    }
    const tool = { name: 'shell_exec', description: 'Run a command', parameters: [], executor: async () => 'ran' } as Tool;
    const call = { name: 'shell_exec', arguments: { command: 'rm data' } } as unknown as ToolCall;
    const verdicts: Array<{ allowed: boolean }> = [];
    vi.mocked(runPersonaSubagent).mockImplementation(async (options) => {
      verdicts.push(await authorizeToolCall(call, tool));
      verdicts.push(await authorizeToolCall(call, tool));
      return { ok: true, persona: options.personaId, report: 'done', turns: 1 };
    });
    expect(caller.isQuiescent()).toBe(true);
    const result = await manager.personaDelegator.start(caller.id, { persona: 'coder-plus-plus', instruction: 'Delete it.', access: 'workspace-write' });
    if (!result.ok) throw new Error(result.error);

    // The first call waits for the user, who answers it through the caller's own input.
    await vi.waitFor(() => expect(permissions.snapshot().pending).toHaveLength(1));
    const row = permissions.snapshot().pending[0];
    expect(row.sessionId).toBe(caller.id);
    expect(caller.status).toBe('waiting-input');
    expect(caller.getPendingInput()?.data).toMatchObject({
      options: [{ name: `permission:allow:${row.id}` }, { name: `permission:deny:${row.id}` }],
    });
    expect(caller.provideInput(`permission:allow:${row.id}`)).toBe(true);
    // The second is denied from the card, not the session: the question goes with it.
    // (The answer reaches the gate a tick later: wait for the next call's row, not the one just answered.)
    await vi.waitFor(() => {
      const open = permissions.snapshot().pending;
      expect(open).toHaveLength(1);
      expect(open[0].id).not.toBe(row.id);
    });
    const second = permissions.snapshot().pending[0];
    await vi.waitFor(() => expect(caller.getPendingInput()?.data).toMatchObject({ options: [{ name: `permission:allow:${second.id}` }, expect.anything()] }));
    expect(permissions.decide(second.id, false)).toBe(true);
    await vi.waitFor(() => expect(caller.getPendingInput()).toBeUndefined());

    expect(await manager.personaDelegator.wait(caller.id, result.runId, 5_000)).toMatchObject({ state: 'finished' });
    expect(verdicts.map((v) => v.allowed)).toEqual([true, false]);
    // Nothing is held once the run is over.
    expect(caller.isQuiescent()).toBe(true);
  });

  test('a caller that is working for a persona is not unloaded under it', async () => {
    const caller = await parent();
    const result = await manager.personaDelegator.start(caller.id, { persona: 'orchestrator', instruction: 'X', access: 'read-only' });
    if (!result.ok) throw new Error(result.error);
    expect(caller.isQuiescent()).toBe(false);
    await vi.waitFor(() => expect(gates.has(result.runId)).toBe(true));
    gates.get(result.runId)!();
    await manager.personaDelegator.wait(caller.id, result.runId, 5_000);
    expect(caller.isQuiescent()).toBe(true);
  });
});

describe('the bridge tools', () => {
  const tools = (readOnly = false) => Object.fromEntries(createPersonaTools({ readOnly }).map((t) => [t.name, t]));
  async function call(name: string, args: Record<string, unknown>, sessionId?: string, readOnly = false) {
    const run = () => tools(readOnly)[name].executor(args) as Promise<string>;
    return JSON.parse(sessionId ? await runWithSessionContext({ sessionId, kind: 'claude-code' }, run) : await run());
  }

  beforeEach(async () => {
    const { InMemoryKnowledgeStore } = await import(new URL('../../../../core/test/unit/knowledgeStoreFake.ts', import.meta.url).href);
    configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
    setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
  });
  afterEach(() => setKnowledgeStoreForTests(null));

  test('list_personas names the personas and the native connections, never a key or an address', async () => {
    const caller = await parent();
    const listed = await call('list_personas', {}, caller.id);
    expect(listed.ok).toBe(true);
    expect(listed.personas.map((p: { id: string }) => p.id)).toEqual(['coder-plus-plus', 'orchestrator', 'pinned']);
    expect(listed.connections).toEqual([
      { id: 'qwen', name: 'Local Qwen', provider: 'openai-compatible', model: 'qwen-3', default: true },
      { id: 'fast', name: 'Fast', provider: 'openai-compatible', model: 'fast-1' },
    ]);
    expect(JSON.stringify(listed)).not.toMatch(/sk-secret|127\.0\.0\.1/);
  });

  test('start returns at once, wait answers running and then the report', async () => {
    const caller = await parent();
    const result = await call('persona_start', { persona: 'coder-plus-plus', instruction: 'Fix the parser.', access: 'workspace-write' }, caller.id);
    expect(result).toMatchObject({ ok: true, persona: 'coder-plus-plus', access: 'workspace-write', status: 'running', connection: 'Local Qwen', next: expect.stringContaining('persona_wait') });
    expect(result.accessNote).toBeUndefined();
    await vi.waitFor(() => expect(gates.has(result.runId)).toBe(true));
    expect(await call('persona_wait', { run_id: result.runId, seconds: 1 }, caller.id)).toMatchObject({ ok: true, status: 'running', lastMessage: 'Reading the parser.' });
    gates.get(result.runId)!();
    expect(await call('persona_wait', { run_id: result.runId }, caller.id)).toMatchObject({ ok: true, status: 'finished', report: 'PERSONA REPORT', turns: 2 });
  });

  test('a read-only run says what it cannot do; a failed or stopped run comes back as a failure with what it had', async () => {
    const caller = await parent();
    const result = await call('persona_start', { persona: 'orchestrator', instruction: 'Look around.' }, caller.id);
    expect(result).toMatchObject({ ok: true, access: 'read-only', accessNote: expect.stringContaining('cannot change files') });
    await vi.waitFor(() => expect(gates.has(result.runId)).toBe(true));
    expect(await call('persona_stop', { run_id: result.runId }, caller.id)).toMatchObject({ ok: true, status: 'stopped' });
    expect(await call('persona_wait', { run_id: result.runId }, caller.id))
      .toMatchObject({ ok: false, status: 'stopped', partial: 'half', error: 'The parent session was interrupted.', accessNote: expect.stringContaining('cannot change files') });
  });

  test('refuses what it cannot do, and says why', async () => {
    const caller = await parent();
    expect(await call('persona_start', { persona: 'coder-plus-plus', instruction: 'Fix it.', access: 'workspace-write' }, caller.id, true))
      .toMatchObject({ ok: false, error: expect.stringMatching(/read-only/) });
    expect(await call('persona_start', { instruction: 'X' }, caller.id)).toMatchObject({ ok: false, error: expect.stringContaining('list_personas') });
    expect(await call('persona_start', { persona: 'orchestrator' }, caller.id)).toMatchObject({ ok: false, error: expect.stringMatching(/instruction/) });
    expect(await call('persona_start', { persona: 'orchestrator', instruction: 'X', access: 'root' }, caller.id)).toMatchObject({ ok: false });
    expect(await call('persona_start', { persona: 'orchestrator', instruction: 'X', directory: 'relative/path' }, caller.id)).toMatchObject({ ok: false, error: expect.stringMatching(/absolute/) });
    expect(await call('persona_wait', { run_id: 'nope' }, caller.id)).toMatchObject({ ok: false, error: expect.stringMatching(/No persona you started/) });
    expect(await call('persona_start', { persona: 'orchestrator', instruction: 'X' })).toMatchObject({ ok: false, error: expect.stringMatching(/not available/) });
    setPersonaDelegator(undefined);
    expect(await call('persona_start', { persona: 'orchestrator', instruction: 'X' }, caller.id)).toMatchObject({ ok: false, error: expect.stringMatching(/not available/) });
  });
});
