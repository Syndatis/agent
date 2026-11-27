/**
 * Shared fixture for the TODO integration tests.
 *
 * What is real: the SQLite TODO store, the TodoService, the SessionManager
 * and its chat, coding and persona sessions, the OpenAI-compatible executor
 * (tool loop included), the knowledge MCP bridge over HTTP, the REST and SSE
 * routes behind their authentication, and the Codex runner (argument list,
 * stdin, stream parsing).
 *
 * What stands in: the model (a scripted endpoint answering the executor's
 * requests), the Codex binary (a script that reads the runner's arguments and
 * calls the bridge the way Codex does) and Claude Code's CLI (an MCP client
 * handed the run's lease). No test reaches a live model.
 *
 * Everything is written under `.synagent/scratch/todo-b/`, or the scratch
 * directory a test names.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import OpenAILLMExecutor from '@syndatis-agent/core/classes/OpenAILLMExecutor';
import { ConnectionService, FileService, PersonaService, setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';
import express from 'express';
import { vi } from 'vitest';

import { clearHeaderKeyCache } from '../../src/routes/auth.js';
import { createTodosRouter } from '../../src/routes/todosRoutes.js';
import { createTasksRouter, createWorkspaceRouter } from '../../src/routes/workspaceRoutes.js';
import { ChatHistoryStore } from '../../src/services/ChatHistoryStore.js';
import { createCodingRunner, type CodingProviderRunner } from '../../src/services/coding/runner.js';
import { knowledgeMcpBridge, KNOWLEDGE_MCP_PATH, type KnowledgeMcpLease } from '../../src/services/KnowledgeMcpBridge.js';
import { TodoService, type TodoSnapshot } from '../../src/services/TodoService.js';
import { SessionManager } from '../../src/sessions/SessionManager.js';

export const SCRATCH = join(dirname(fileURLToPath(import.meta.url)), '../../../../.synagent/scratch/todo-b');
export const API_KEY = 'todo-fixture-key';
const MODEL_URL = 'http://todo-model.invalid/v1';

// ---- the scripted model ------------------------------------------------------

export type Call = { name: string; args?: Record<string, unknown> };
export type Reply = string | Call[];
export interface ModelRequest {
  who: string;
  system: string;
  tools: string[];
  messages: Array<{ role: string; content?: unknown; tool_calls?: unknown }>;
  /** The newest user message, as the model received it. */
  lastUser: string;
  /** Every tool result in the request, oldest first, parsed when it is JSON. */
  toolResults: unknown[];
}
export type Responder = Reply | ((request: ModelRequest) => Reply);

const text = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((part) => (part as { text?: string }).text ?? '').join('') : '';
const parsed = (value: string): unknown => { try { return JSON.parse(value); } catch { return value; } };

/** Answers the executors' requests from per-agent queues; an agent is recognised by a marker in its system prompt. */
export class ScriptedModel {
  readonly requests: ModelRequest[] = [];
  /** Requests that found their agent's queue empty: a run that kept asking. */
  readonly unanswered: string[] = [];
  private readonly routes: Array<{ who: string; markers: string[]; queue: Responder[] }> = [];
  private n = 0;

  /** Recognise `who` by `marker` in its system prompt; a second call adds another marker for the same agent. */
  agent(who: string, marker: string): this {
    const known = this.routes.find((r) => r.who === who);
    if (known) known.markers.push(marker);
    else this.routes.push({ who, markers: [marker], queue: [] });
    return this;
  }

  say(who: string, ...replies: Responder[]): this {
    const route = this.routes.find((r) => r.who === who);
    if (!route) throw new Error(`No scripted agent '${who}'.`);
    route.queue.push(...replies);
    return this;
  }

  pending(who: string): number {
    return this.routes.find((r) => r.who === who)?.queue.length ?? 0;
  }

  of(who: string): ModelRequest[] {
    return this.requests.filter((r) => r.who === who);
  }

  respond(body: { stream?: boolean; tools?: Array<{ function: { name: string } }>; messages: ModelRequest['messages'] }): Response {
    const system = text(body.messages.find((m) => m.role === 'system')?.content);
    const route = this.routes.find((r) => r.markers.some((marker) => system.includes(marker)));
    const request: ModelRequest = {
      who: route?.who ?? 'other', system,
      tools: (body.tools ?? []).map((t) => t.function.name).sort(),
      messages: body.messages,
      lastUser: text([...body.messages].reverse().find((m) => m.role === 'user')?.content),
      toolResults: body.messages.filter((m) => m.role === 'tool').map((m) => parsed(text(m.content))),
    };
    this.requests.push(request);
    let reply: Reply = 'ok';
    if (route) {
      const next = route.queue.shift();
      if (next === undefined) { this.unanswered.push(route.who); reply = 'Nothing more to do.'; }
      else reply = typeof next === 'function' ? next(request) : next;
    }
    return completion(reply, body.stream === true, this.n++);
  }
}

function completion(reply: Reply, stream: boolean, i: number): Response {
  const toolCalls = typeof reply === 'string' ? undefined : reply.map((c, k) => ({
    id: `call_${i}_${k}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
  }));
  const finish = toolCalls ? 'tool_calls' : 'stop';
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (!stream) {
    const message = toolCalls ? { role: 'assistant', content: '', tool_calls: toolCalls } : { role: 'assistant', content: reply };
    return new Response(JSON.stringify({ id: `r${i}`, object: 'chat.completion', model: 'stub', choices: [{ index: 0, message, finish_reason: finish }], usage }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const chunk = (delta: unknown, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ id: `r${i}`, object: 'chat.completion.chunk', model: 'stub', choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const parts = [chunk({ role: 'assistant', content: typeof reply === 'string' ? reply : '' })];
  if (toolCalls) parts.push(chunk({ tool_calls: toolCalls.map((tc, index) => ({ index, ...tc })) }));
  parts.push(chunk({}, finish), 'data: [DONE]\n\n');
  return new Response(parts.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

// ---- a client of the MCP bridge, as a coding CLI is one ------------------------

export interface BridgeClient {
  tools(): Promise<Array<{ name: string; _meta?: Record<string, unknown> }>>;
  call(name: string, args?: Record<string, unknown>): Promise<{ isError: boolean; json: any; text: string }>;
  close(): Promise<void>;
}

export async function bridgeClient(lease: Pick<KnowledgeMcpLease, 'url' | 'token'>): Promise<BridgeClient> {
  const client = new Client({ name: 'todo-fixture-cli', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(lease.url), { requestInit: { headers: { Authorization: `Bearer ${lease.token}` } } }));
  return {
    tools: async () => (await client.listTools()).tools as Array<{ name: string; _meta?: Record<string, unknown> }>,
    call: async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const body = (result.content as Array<{ text?: string }>)[0]?.text ?? '';
      return { isError: result.isError === true, json: parsed(body), text: body };
    },
    close: () => client.close(),
  };
}

// ---- the stand-in Codex binary -------------------------------------------------

export interface FakeCodexPlan {
  thread?: string;
  report?: string;
  steps: Array<
    | { tool: string; args: Record<string, unknown> }
    /** A plan of Codex's own, as `codex exec --json` reports one. */
    | { plan: Array<{ text: string; completed: boolean }>; event?: 'item.started' | 'item.updated' | 'item.completed' }
    | { wait: number }
  >;
}
export interface FakeCodexRecord {
  args: string[];
  stdin: string;
  tools: Array<{ name: string; _meta?: Record<string, unknown> }>;
  results: Array<{ tool: string; isError: boolean; json: any }>;
}

const FAKE_CODEX = `#!/usr/bin/env node
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const plan = JSON.parse(readFileSync(process.env.TODO_FAKE_CODEX_PLAN, 'utf8'));
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
const url = /url="([^"]+)"/.exec(args.find((a) => a.startsWith('mcp_servers.')) ?? '')?.[1];
let id = 0;
async function rpc(method, params) {
  const res = await fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), headers: {
    authorization: 'Bearer ' + process.env.SYNDATIS_KB_MCP_TOKEN, 'content-type': 'application/json', accept: 'application/json, text/event-stream' } });
  const body = await res.text();
  const lines = body.split('\\n').filter((l) => l.startsWith('data: '));
  const message = lines.length ? JSON.parse(lines.at(-1).slice(6)) : JSON.parse(body);
  if (message.error) throw new Error(JSON.stringify(message.error));
  return message.result;
}
const parsed = (value) => { try { return JSON.parse(value); } catch { return value; } };
const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
const record = { args, stdin, tools: [], results: [] };
// Written aside and renamed: a test reads the record while this process runs.
const save = () => {
  const tmp = process.env.TODO_FAKE_CODEX_OUT + '.tmp';
  writeFileSync(tmp, JSON.stringify(record));
  renameSync(tmp, process.env.TODO_FAKE_CODEX_OUT);
};
out({ type: 'thread.started', thread_id: plan.thread ?? 'fake-codex-thread' });
out({ type: 'turn.started' });
record.tools = (await rpc('tools/list', {})).tools.filter((t) => t.name.startsWith('todo_')).map((t) => ({ name: t.name, _meta: t._meta }));
save();
for (const step of plan.steps) {
  if (step.plan) { out({ type: step.event ?? 'item.started', item: { id: 'item_plan', type: 'todo_list', items: step.plan } }); continue; }
  if (step.wait) { await new Promise((resolve) => setTimeout(resolve, step.wait)); continue; }
  const item = { id: 'item_' + (id + 1), type: 'mcp_tool_call', server: 'syndatis_knowledge', tool: step.tool, arguments: step.args };
  out({ type: 'item.started', item });
  const result = await rpc('tools/call', { name: step.tool, arguments: step.args });
  record.results.push({ tool: step.tool, isError: result.isError === true, json: parsed(result.content?.[0]?.text ?? '') });
  save();
  out({ type: 'item.completed', item: { ...item, status: result.isError ? 'failed' : 'completed', aggregated_output: result.content?.[0]?.text } });
}
out({ type: 'item.completed', item: { id: 'item_final', type: 'agent_message', text: plan.report ?? 'Codex is done.' } });
out({ type: 'turn.completed', usage: {} });
`;

// ---- the fixture ----------------------------------------------------------------

export interface PersonaStub { id: string; name: string; prompt: string; nativePlugins?: string[]; allowedNativeTools?: string[]; allowedSubagents?: string[] }
/** Claude Code's CLI for one run: what it does with the run's lease on the bridge. */
export type FakeClaude = (run: Parameters<CodingProviderRunner>[0], lease: KnowledgeMcpLease, client: BridgeClient) => Promise<string>;

export class TodoFixture {
  readonly dir: string;
  readonly work: string;
  readonly dbPath: string;
  readonly model = new ScriptedModel();
  readonly personas = new Map<string, PersonaStub>();
  /** What each Claude Code run was started with, newest last. */
  readonly claudeRuns: Array<{ run: Parameters<CodingProviderRunner>[0]; instructions: string; tools: Array<{ name: string; _meta?: Record<string, unknown> }> }> = [];
  claude: FakeClaude = async () => 'Claude Code is done.';
  todos!: TodoService;
  manager!: SessionManager;
  history!: ChatHistoryStore;
  base = '';
  private http?: HttpServer;
  private readonly realFetch = globalThis.fetch;
  private codexRuns = 0;

  constructor(name: string, scratch = SCRATCH) {
    mkdirSync(scratch, { recursive: true });
    this.dir = mkdtempSync(join(scratch, `it-${name}-`));
    // Its own checkout root, as guidance discovery sees one: the AGENTS.md /
    // CLAUDE.md files of the repository this runs in stay out of every prompt.
    // Git ignores an empty `.git`, so git commands still see the repository.
    mkdirSync(join(this.dir, '.git'));
    this.work = join(this.dir, 'work');
    mkdirSync(this.work, { recursive: true });
    mkdirSync(join(this.dir, 'synagent'), { recursive: true });
    this.dbPath = join(this.dir, 'todos.sqlite');
  }

  async start(): Promise<this> {
    vi.stubEnv('SIDECAR_AUTH_TOKEN', API_KEY);
    vi.stubEnv('SYNDATIS_KB_DISABLED', '1');
    clearHeaderKeyCache();
    vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(join(this.dir, 'synagent'));
    const registry = new WorkspaceRegistry(join(this.dir, 'workspace.json'));
    registry.ensureDefaults();
    setWorkspaceRegistry(registry);

    const connection = { id: 'stub', name: 'Stub', provider: 'openai-compatible', baseUrl: MODEL_URL, model: 'stub' };
    vi.spyOn(ConnectionService, 'getDefaultConnectionId').mockReturnValue('stub');
    // What personas, workflows and one-shot requests run on.
    vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue('stub');
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue(connection as never);
    vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async () => new OpenAILLMExecutor(MODEL_URL, 'stub-key') as never);
    vi.spyOn(PersonaService, 'getPersona').mockImplementation(async (id: string) => (this.personas.get(id) as never) ?? null);
    vi.spyOn(PersonaService, 'listPersonas').mockImplementation(async () => [...this.personas.values()] as never);
    vi.spyOn(PersonaService, 'getPersonaSystemPrompt').mockImplementation(async (id: string) => this.personas.get(id)?.prompt ?? null);

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      if (!url.startsWith(MODEL_URL)) return this.realFetch(input as never, init);
      return this.model.respond(JSON.parse(String(init?.body)));
    }) as typeof globalThis.fetch;

    this.history = new ChatHistoryStore(join(this.dir, 'chat_history.db'));
    await this.history.initialize();
    await this.boot();
    return this;
  }

  /** The TODO service, the session manager and the HTTP side, on what is on disk. */
  private async boot(): Promise<void> {
    this.todos = new TodoService(this.dbPath).install();
    this.manager = new SessionManager(fakeWorkflowManager(), this.history, undefined, this.todos);
    this.manager.codingRunner = createCodingRunner({
      'claude-code': async (run, emit, _permission, _signal, lease) => {
        const client = await bridgeClient(lease);
        try {
          this.claudeRuns.push({ run, instructions: lease.instructions, tools: await client.tools() });
          const report = await this.claude(run, lease, client);
          emit({ type: 'message_assistant', data: { content: report } });
          emit({ type: 'coding_result', data: { text: report } });
        } finally { await client.close(); }
      },
    });
    const app = express();
    app.use(express.json({ limit: '4mb' }));
    app.use(KNOWLEDGE_MCP_PATH, knowledgeMcpBridge.router());
    app.use('/api/todos', createTodosRouter(this.todos));
    // As routes/index.ts mounts them: the loaded sessions of a deleted scope are re-filed too.
    const scopeDeletion = { refile: (deleted: { projectIds: string[]; taskIds: string[] }, home: { projectId: string; taskId: string }) => this.manager.refileSessions(deleted, home) };
    app.use('/api/projects', createWorkspaceRouter(this.history, this.todos, scopeDeletion));
    app.use('/api/tasks', createTasksRouter(this.history, this.todos, scopeDeletion));
    this.http = await new Promise<HttpServer>((resolve) => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
    const port = (this.http.address() as AddressInfo).port;
    this.base = `http://127.0.0.1:${port}`;
    vi.stubEnv('PORT', String(port));
    vi.stubEnv('SYNDATIS_KB_MCP_URL', `${this.base}${KNOWLEDGE_MCP_PATH}`);
  }

  private async halt(): Promise<void> {
    await this.manager.shutdown();
    await this.todos.close();
    const http = this.http;
    this.http = undefined;
    if (http) {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  }

  /** Stop everything that holds state in memory and start it again on the same files. */
  async restart(): Promise<void> {
    await this.halt();
    await this.boot();
  }

  async stop(): Promise<void> {
    await this.halt();
    globalThis.fetch = this.realFetch;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(this.dir, { recursive: true, force: true });
  }

  persona(stub: PersonaStub): this {
    this.personas.set(stub.id, stub);
    this.model.agent(stub.id, stub.prompt);
    return this;
  }

  /** A chat as an orchestrating persona's chat is created: delegation on, tools bare. */
  async chat(marker: string, options: { nativePlugins?: string[]; title?: string; projectId?: string; taskId?: string } = {}): Promise<string> {
    this.model.agent(marker, marker);
    return this.manager.createChatSession({
      connectionId: 'stub', systemPrompt: `You are the chat under test. ${marker}`, title: options.title ?? marker,
      nativePlugins: options.nativePlugins ?? ['subagents'], allowAllSubagents: true, descriptiveMode: false, projectDirectory: this.work,
      ...(options.projectId ? { projectId: options.projectId } : {}), ...(options.taskId ? { taskId: options.taskId } : {}),
    });
  }

  async send(sessionId: string, message: string): Promise<void> {
    const session = await this.manager.getOrResumeSession(sessionId);
    if (!session) throw new Error(`No session ${sessionId}`);
    await session.sendMessage(message);
  }

  /** Point the Codex runner at the stand-in binary with `plan`; returns where it records what it did. */
  codex(plan: FakeCodexPlan): () => FakeCodexRecord {
    const binary = join(this.dir, 'codex-fake.mjs');
    writeFileSync(binary, FAKE_CODEX, { mode: 0o700 });
    const n = this.codexRuns += 1;
    const planFile = join(this.dir, `codex-plan-${n}.json`);
    const outFile = join(this.dir, `codex-out-${n}.json`);
    writeFileSync(planFile, JSON.stringify(plan));
    vi.stubEnv('SYNDATIS_CODEX_BIN', binary);
    // This fake speaks `codex exec --json`; the app-server runner has its own tests.
    vi.stubEnv('SYNDATIS_CODEX_TRANSPORT', 'exec');
    vi.stubEnv('TODO_FAKE_CODEX_PLAN', planFile);
    vi.stubEnv('TODO_FAKE_CODEX_OUT', outFile);
    return () => JSON.parse(readFileSync(outFile, 'utf8')) as FakeCodexRecord;
  }

  /** GET an authenticated JSON route. */
  async get(path: string): Promise<{ status: number; body: any }> {
    const res = await this.realFetch(`${this.base}${path}`, { headers: { 'x-api-key': API_KEY } });
    return { status: res.status, body: await res.json().catch(() => undefined) };
  }

  /** DELETE on an authenticated JSON route. */
  async delete(path: string): Promise<{ status: number; body: any }> {
    const res = await this.realFetch(`${this.base}${path}`, { method: 'DELETE', headers: { 'x-api-key': API_KEY } });
    return { status: res.status, body: await res.json().catch(() => undefined) };
  }

  snapshot(list: string): Promise<TodoSnapshot> {
    return this.todos.snapshot(list);
  }

  /** The stored events of a session, by type. */
  events(sessionId: string, type?: string): Array<{ type: string; data: any }> {
    const session = this.manager.getSession(sessionId);
    const log = (session?.sseInstrumentation.exportLog() ?? []) as unknown as Array<{ event?: { type: string; data: any }; type?: string; data?: any }>;
    return log.map((entry) => (entry.event ?? entry) as { type: string; data: any }).filter((event) => !type || event.type === type);
  }
}

function fakeWorkflowManager(): never {
  return {
    startWorkflow: vi.fn().mockResolvedValue('exec-1'),
    getExecutionStatus: vi.fn(() => undefined),
    provideHumanInput: vi.fn(() => true),
    cancelWorkflow: vi.fn(() => true),
    isAwaitingInput: vi.fn(() => false),
    deleteExecution: vi.fn().mockResolvedValue(undefined),
    hydrateExecutionFromRow: vi.fn().mockResolvedValue(null),
  } as never;
}

/**
 * A client of the TODO routes, keeping one list the way the routes ask a
 * client to: it subscribes before it loads, drops an invalidation that is
 * not newer than what it holds, refetches on a newer one, and loads a fresh
 * snapshot whenever it (re)connects.
 */
export class TodoClient {
  snapshot?: TodoSnapshot;
  /** Every invalidation received, in order. */
  readonly seen: Array<{ list: string; rev: number }> = [];
  refetches = 0;
  private abort?: AbortController;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly base: () => string, private readonly list: string) {}

  private async load(): Promise<void> {
    const res = await fetch(`${this.base()}/api/todos/list?list=${encodeURIComponent(this.list)}`, { headers: { 'x-api-key': API_KEY } });
    if (!res.ok) throw new Error(`snapshot ${res.status}`);
    this.snapshot = await res.json() as TodoSnapshot;
    this.refetches += 1;
  }

  async connect(): Promise<void> {
    this.abort?.abort();
    const abort = this.abort = new AbortController();
    const res = await fetch(`${this.base()}/api/todos/stream?list=${encodeURIComponent(this.list)}`, { headers: { 'x-api-key': API_KEY }, signal: abort.signal });
    if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          buffer += decoder.decode(value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const data = frame.split('\n').find((line) => line.startsWith('data: '));
            if (data) this.receive(JSON.parse(data.slice(6)));
          }
        }
      } catch { /* the connection went away: the test reconnects */ }
    })();
    // Subscribed; now the snapshot.
    this.chain = this.chain.then(() => this.load());
    await this.chain;
  }

  private receive(change: { list: string; rev: number }): void {
    this.seen.push(change);
    this.chain = this.chain.then(async () => {
      if (this.snapshot && change.rev <= this.snapshot.rev) return;
      await this.load();
    }).catch(() => {});
  }

  /** Everything received so far has been acted on. */
  async settled(): Promise<void> {
    for (let i = 0; i < 3; i += 1) { await this.chain; await new Promise((resolve) => setTimeout(resolve, 20)); }
    await this.chain;
  }

  disconnect(): void {
    this.abort?.abort();
    this.abort = undefined;
  }
}

/** Wait until `check` holds, at most `ms`. */
export async function until(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for a condition.');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
