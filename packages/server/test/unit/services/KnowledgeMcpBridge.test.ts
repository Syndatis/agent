import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import * as knowledgePlugin from '@syndatis-agent/core/plugins/builtin/knowledge-base/index';
import { setDeliverableLinkProvider, setSessionMessagingProvider  } from '@syndatis-agent/core/services';
import { configureKnowledgeBase, resolveKnowledgeConfig, setKnowledgeStoreForTests, openKnowledgeBase, closeKnowledgeBase, KNOWLEDGE_OBJECT_TYPE } from '@syndatis-agent/core/services/knowledge/index';
import type { KnowledgeStore, StoreObject, StoreRelation } from '@syndatis-agent/core/services/knowledge/types';
import { applyRepoSkillReview, pendingRepoSkills, REPO_SKILL_CHOICES } from '@syndatis-agent/core/services/repo-skills/index';
import { WorkspaceRegistry, setWorkspaceRegistry } from '@syndatis-agent/core/services/workspace/index';
import { defaultSettings } from '@syndatis-agent/permissions';
import express from 'express';
import request from 'supertest';

import { createDeliverablesRouter } from '../../../src/routes/deliverablesRoutes.js';
import { createServerListener } from '../../../src/server/listener.js';
import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { runCodingAgent } from '../../../src/services/coding/runner.js';
import { DeliverableLinker } from '../../../src/services/DeliverableLinks.js';
import { BRIDGE_ANSWER_MAX_CHARS, capAnswer, KnowledgeMcpBridge, knowledgeMcpBridge, KNOWLEDGE_MCP_PATH, resolveKnowledgeMcpUrl, type KnowledgeMcpLease } from '../../../src/services/KnowledgeMcpBridge.js';
import { nativePermissions } from '../../../src/services/NativePermissions.js';
import { registerSessionMessaging } from '../../../src/services/SessionMessagingService.js';
import { goalTools } from '../../../src/sessions/chat-goal.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';

let directory: string;
let bridge: KnowledgeMcpBridge;
let registry: WorkspaceRegistry;
let server: HttpServer;
let endpoint: string;
let app: express.Application;
const clients: Client[] = [];
const grants: KnowledgeMcpLease[] = [];
const headers = (lease: KnowledgeMcpLease) => ({ Authorization: `Bearer ${lease.token}` });

function memoryStore(): KnowledgeStore {
  const types = new Set<string>();
  const objects = new Map<string, StoreObject>();
  const relations: StoreRelation[] = [];
  return {
    listObjectTypes: async () => [...types],
    createObjectType: async (definition) => { types.add(definition.name); },
    createRelationType: async () => {},
    createEmbeddingDefinition: async () => {},
    upsertObject: async (object) => { objects.set(`${object.object_type_name}:${object.id}`, object); return object; },
    getObject: async (id, type) => objects.get(`${type}:${id}`) ?? null,
    deleteObject: async (id, type) => objects.delete(`${type}:${id}`),
    findObjects: async (type, filter, limit) => [...objects.values()].filter((object) => object.object_type_name === type
      && Object.entries(filter).every(([key, value]) => object.properties[key] === value)).slice(0, limit),
    addRelation: async (relation) => { relations.push(relation); return relation; },
    findRelations: async (query) => relations.filter((relation) => (!query.relationType || relation.relation_type_name === query.relationType)
      && (!query.sourceId || relation.source_object_instance_id === query.sourceId)
      && (!query.targetId || relation.target_object_instance_id === query.targetId)).slice(0, query.limit),
    findSimilar: async () => { throw new Error('Embeddings unavailable in transport fixture'); },
    close: async () => {},
  };
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'knowledge-mcp-'));
  registry = new WorkspaceRegistry(join(directory, 'workspace.json'));
  registry.ensureDefaults();
  registry.createProject({ name: 'Other' });
  setWorkspaceRegistry(registry);
  configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
  setKnowledgeStoreForTests(memoryStore());
  bridge = new KnowledgeMcpBridge(() => endpoint);
  app = express();
  app.use(express.json());
  app.use(KNOWLEDGE_MCP_PATH, bridge.router());
  server = await new Promise<HttpServer>((resolve) => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
  endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}${KNOWLEDGE_MCP_PATH}`;
});
afterEach(async () => {
  setDeliverableLinkProvider(undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(grants.splice(0).map((grant) => grant.close()));
  await bridge.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeKnowledgeBase();
  setWorkspaceRegistry(null);
  rmSync(directory, { recursive: true, force: true });
});
function issue(projectId = 'general') {
  const lease = bridge.issue({ projectId, taskId: `${projectId}:default`, sessionId: `test-${projectId}`, provider: 'codex', projectDirectory: directory });
  grants.push(lease);
  return lease;
}
async function connect(lease: KnowledgeMcpLease) {
  const client = new Client({ name: 'test-provider', version: '1.0.0' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: headers(lease) } }));
  return client;
}
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ text: string }>;
  return { ...JSON.parse(content[0].text), isError: result.isError };
}

test('a chat on research areas reads them over the bridge, in a read-only run too; other runs have no such tools', async () => {
  const researchAreas = [{ id: 'k', name: 'Kernels', description: '', topics: ['tiles'], projects: ['other'], sessions: [], directories: [], related: [] }];
  const lease = bridge.issue({ projectId: 'general', taskId: 'general:default', sessionId: 'research', provider: 'claude-code', projectDirectory: directory, readOnly: true, researchAreas });
  grants.push(lease);
  const client = await connect(lease);
  const tools = (await client.listTools()).tools.filter((tool) => tool.name.startsWith('area_'));
  expect(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint, tool._meta?.['anthropic/alwaysLoad']])).toEqual([['area_read', true, true], ['area_search', true, true]]);
  expect(await call(client, 'area_read', { area: 'k' })).toMatchObject({ area: 'k', topics: ['tiles'] });
  expect((await (await connect(issue())).listTools()).tools.some((tool) => tool.name.startsWith('area_'))).toBe(false);
});

test("a goal the server keeps is ended over the bridge, by the run that was given its tools", async () => {
  const reports: string[][] = [];
  const lease = bridge.issue({ projectId: 'general', taskId: 'general:default', sessionId: 'vibe', provider: 'mistral-agents', projectDirectory: directory, readOnly: true,
    goalTools: goalTools(async (state, outcome) => { reports.push([state, outcome]); return null; }) });
  grants.push(lease);
  const client = await connect(lease);
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(['goal_met', 'goal_unreachable']));
  expect(await call(client, 'goal_unreachable', { description: 'No key.', alternatives: '' })).toMatchObject({ ok: false, isError: true });
  expect(await call(client, 'goal_met', { description: 'Tests pass.' })).toMatchObject({ ok: true });
  expect(reports).toEqual([['realized', 'Tests pass.']]);
});

test('Streamable HTTP exposes native tools, instructions, scoped reads and attributed writes', async () => {
  const { kb } = await openKnowledgeBase();
  const hidden = await kb!.add({ type: 'project', subtype: 'test', topic: 'private', title: 'Hidden', content: 'Other project only', scope: 'project', scopeId: 'other' });
  const lease = issue();
  const client = await connect(lease);
  // The run's prompt carries the protocol (withClaudeKnowledge, Codex's input);
  // the server repeating it made a second copy, cut short by Claude Code.
  expect(client.getInstructions()).toBeUndefined();
  expect(lease.instructions.split('## Knowledge base').length - 1).toBe(1);
  const listed = (await client.listTools()).tools;
  // 31 before Claude Code and Codex could start each other (start, wait, stop and the model list), 35 before they could run
  // our personas on a native connection (list, start, wait, stop), 40 with session_send_message.
  expect(listed).toHaveLength(40);
  expect(listed.map((t) => t.name)).toEqual(expect.arrayContaining(['coding_agent_start', 'coding_agent_wait', 'coding_agent_stop', 'list_coding_models']));
  expect(listed.map((t) => t.name)).toEqual(expect.arrayContaining(['list_personas', 'persona_start', 'persona_wait', 'persona_stop']));
  expect(lease.instructions).toContain('start it with coding_agent_start and collect its report with coding_agent_wait');
  expect(lease.instructions).toContain('start one with persona_start and collect its report with persona_wait');
  const hints = Object.fromEntries(listed.map((t) => [t.name, t.annotations]));
  expect(hints.list_personas).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  // Writing to another session changes something outside this run.
  expect(hints.session_send_message).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  expect(hints.persona_start).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  expect(hints.deliverable_publish).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  expect(hints.deliverable_list).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  expect(lease.instructions).toContain('publish it with its deliverable_publish tool');
  // Artifacts: finding, reading and displaying change nothing; creating only adds.
  expect(hints.artifact_create).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  expect(hints.artifact_write).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  for (const name of ['artifact_list', 'artifact_read', 'artifact_display']) expect(hints[name]).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  expect(lease.instructions).toContain('use an artifact instead (artifact_create, artifact_write)');
  // The GPU queue, so a Claude Code / Codex delegate can take its turn: not a
  // destructive call (Codex would ask first), and one wait stays under Codex's
  // 60 s MCP timeout.
  expect(hints.hardware_queue).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  const queue = listed.find((t) => t.name === 'hardware_queue')!;
  expect((queue.inputSchema.properties as Record<string, { description: string }>).timeout_seconds.description).toMatch(/at most 50/);
  expect(lease.instructions).toContain('hardware_queue tool is the queue for the GPU every session shares');
  expect(lease.instructions).toContain('Work on the NPU (XDNA) has its own queue: acquire "npu"');
  expect(lease.instructions).toContain('CPU-only work (unit tests, type checks, builds) needs no slot.');
  expect(hints.session_history).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  expect(hints.activity_log).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  // What the run did, attributed to it: the bridge publishes the run as the session.
  expect(await call(client, 'activity_log', { summary: 'Checked the bridge', outcome: 'done' }))
    .toMatchObject({ ok: true, path: 'activity-log/general/general:default' });
  const logged = await call(client, 'activity_query');
  expect(logged.entries[0]).toMatchObject({ summary: 'Checked the bridge', session: 'test-general', outcome: 'done' });
  expect(hints.activity_get).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  expect((await call(client, 'activity_get', { id: logged.entries[0].id })).details).toContain('Session: test-general (codex)');
  const add = await call(client, 'kb_add', { type: 'library', topic: 'checks', title: 'Scoped fact', content: 'Verified fact', scope: 'task', confidence: 'verified' });
  // The same acknowledgement as a native call: the id and where it was filed, not the entry.
  expect(add).toEqual({ ok: true, isError: false, id: expect.any(String), path: 'library/checks', scope: 'task:general:default' });
  const full = await call(client, 'kb_get', { id: add.id });
  expect(full.entry).toMatchObject({ origin: 'codex:test-general', learnedIn: directory });
  expect((await call(client, 'kb_get', { ids: `${add.id},${hidden.id}` }))).toMatchObject({ count: 1, unavailable: [hidden.id] });
  expect((await call(client, 'kb_query')).entries).toEqual([
    { id: add.id, path: 'library/checks', title: 'Scoped fact', scope: 'task:general:default', confidence: 'verified', excerpt: 'Verified fact' },
  ]);
  expect(await call(client, 'kb_get', { id: hidden.id })).toMatchObject({ ok: false, isError: true });
  expect(await call(client, 'kb_update', { id: hidden.id, reason: 'bad', content: 'overwrite' })).toMatchObject({ ok: false, isError: true });
  await expect(call(client, 'kb_query', { includeAllScopes: true })).rejects.toThrow();
  await expect(call(client, 'kb_query', { limit: 'all' })).rejects.toThrow();
});

test('read-only coding runs can list deliverables but cannot publish through MCP', async () => {
  const lease = bridge.issue({ projectId: 'general', taskId: 'general:default', sessionId: 'readonly', provider: 'codex', projectDirectory: directory, readOnly: true });
  grants.push(lease);
  const client = await connect(lease);
  const names = (await client.listTools()).tools.map((t) => t.name);
  expect(names).toContain('deliverable_list');
  expect(names).not.toContain('deliverable_publish');
  expect(names).toEqual(expect.arrayContaining(['artifact_list', 'artifact_read', 'artifact_display']));
  expect(names).not.toContain('artifact_create');
  expect(names).not.toContain('artifact_write');
  expect(lease.instructions).toContain('this run cannot publish files or change artifacts');
  await expect(call(client, 'deliverable_publish', { name: 'bad.md', content: 'bad' })).rejects.toThrow();
  expect((await call(client, 'deliverable_list')).ok).toBe(true);
});

test('a pack that denies native file writes also covers the bridge\'s own write tools', async () => {
  // The same call a native chat loses to the pack must not get out through the bridge.
  const strict = defaultSettings();
  strict.activePackId = 'no-native-writes';
  strict.packs.push({ id: 'test-strict-bridge', name: 'Strict', description: '', rules: [] });
  await nativePermissions.saveSettings(strict);
  try {
    const lease = bridge.issue({ projectId: 'general', taskId: 'general:default', sessionId: 'strict', provider: 'claude-code', projectDirectory: directory });
    grants.push(lease);
    const client = await connect(lease);
    const denied = await call(client, 'deliverable_publish', { name: 'blocked.md', content: 'no' });
    expect(denied).toMatchObject({ ok: false, isError: true });
    expect(String(denied.error)).toContain('permissions');
    expect(await call(client, 'artifact_create', { name: 'blocked', description: 'no' })).toMatchObject({ ok: false, isError: true });
    // A pack governs writes, not the knowledge base.
    expect((await call(client, 'kb_query', { question: 'anything' })).ok).toBe(true);
  } finally {
    await nativePermissions.saveSettings(defaultSettings());
  }
});

test.each(['codex', 'claude-code'])('%s can update and curate knowledge through a read-only workspace grant', async (provider) => {
  const lease = bridge.issue({ projectId: 'other', taskId: 'other:default', sessionId: `curator-${provider}`, provider, projectDirectory: directory, readOnly: true });
  grants.push(lease);
  const client = await connect(lease);
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  expect(names).toEqual(expect.arrayContaining(['kb_query', 'kb_get', 'kb_add', 'kb_update', 'kb_merge', 'kb_resolve', 'kb_flag_conflict', 'kb_retire']));
  const first = await call(client, 'kb_add', { type: 'project', topic: 'bridge', title: 'First', content: 'A scoped claim.' });
  const updated = await call(client, 'kb_update', { id: first.id, reason: 'Verify correction', content: 'A corrected scoped claim.' });
  expect(updated).toMatchObject({ ok: true, supersedes: first.id, scope: 'project:other' });
  const second = await call(client, 'kb_add', { type: 'project', topic: 'bridge', title: 'Second', content: 'Another part of the claim.' });
  const merged = await call(client, 'kb_merge', { ids: `${updated.id},${second.id}`, title: 'Combined', content: 'One portable statement.', reason: 'Same subject' });
  expect(merged).toMatchObject({ ok: true, superseded: [updated.id, second.id] });
  const full = await call(client, 'kb_get', { id: merged.id });
  expect(full.entry).toMatchObject({ scope: 'project:other', origin: `${provider}:curator-${provider}` });
  expect(full.relations.supersedes.sort()).toEqual([updated.id, second.id].sort());
  await expect(call(client, 'kb_add', { type: 'project', topic: 'bridge', title: 'Forged', content: 'No.', scopeId: 'general' })).rejects.toThrow();
  const { kb } = await openKnowledgeBase();
  const hidden = await kb!.add({ type: 'project', topic: 'bridge', title: 'Hidden', content: 'Other scope.', scope: 'project', scopeId: 'general' });
  expect(await call(client, 'kb_merge', { ids: `${merged.id},${hidden.id}`, title: 'Leak', content: 'No.', reason: 'No.' }))
    .toMatchObject({ ok: false, isError: true });
  expect((await kb!.get(hidden.id))?.status).toBe('active');
});

test('a coding tool publishes a file, another run lists it, and the returned link serves it without a login', async () => {
  const session = (id: string) => ({ getSnapshot: () => ({ id, type: 'chat', metadata: { projectDirectory: directory } }) });
  const manager = { getSession: session, getOrResumeSession: async (id: string) => session(id) };
  const linker = new DeliverableLinker(manager as never, 'bridge-deliverables-test', () => new URL(endpoint).origin);
  setDeliverableLinkProvider(linker);
  app.use('/api/deliverables', createDeliverablesRouter(linker));
  const writer = await connect(issue());
  const published = await call(writer, 'deliverable_publish', { name: 'report.html', content: '<h1>MCP report</h1>' });
  expect(published.ok).toBe(true);
  expect(published.path).toBe(join(directory, '.synagent/deliverables/report.html'));
  const response = await fetch(published.url);
  expect(response.status).toBe(200);
  // Sandboxed (an opaque origin), with the page's scripts on by default.
  expect(response.headers.get('content-security-policy')).toMatch(/^sandbox allow-scripts allow-downloads;/);
  expect(response.headers.get('content-security-policy')).not.toContain('allow-same-origin');
  expect(await response.text()).toBe('<h1>MCP report</h1>');
  const lease = bridge.issue({ projectId: 'general', taskId: 'general:default', sessionId: 'another-run', provider: 'claude-code', projectDirectory: directory, readOnly: true });
  grants.push(lease);
  const reader = await connect(lease);
  const list = await call(reader, 'deliverable_list');
  expect(list.entries).toEqual([expect.objectContaining({ path: 'report.html', url: expect.stringContaining('/another-run/') })]);
  expect((await fetch(list.entries[0].url)).status).toBe(200);
});

test('no answer is longer than a provider will show: it is cut, stays JSON, and says how to ask for less', async () => {
  const { kb } = await openKnowledgeBase();
  const huge = await kb!.add({ type: 'project', subtype: 'test', topic: 'dump', title: 'A wiki dump', content: 'x'.repeat(100_000), scope: 'project', scopeId: 'general' });
  const client = await connect(issue());
  const result = await client.callTool({ name: 'kb_get', arguments: { id: huge.id } });
  const text = (result.content as Array<{ text: string }>)[0].text;
  expect(text.length).toBeLessThanOrEqual(BRIDGE_ANSWER_MAX_CHARS);
  const answer = JSON.parse(text);
  expect(answer).toMatchObject({ ok: true, truncated: true, hint: expect.stringContaining('cut to 40000 characters'), entry: { id: huge.id, title: 'A wiki dump' } });
  expect(answer.entry.content).toMatch(/^x+…\[cut\]$/);
  expect(result.isError).toBe(false);
});

test('a long answer loses list items from the end before any text is cut', () => {
  const entries = Array.from({ length: 50 }, (_, i) => ({ id: `e${i}`, summary: `entry ${i} `.padEnd(1_000, '.') }));
  const answer = JSON.parse(capAnswer(JSON.stringify({ ok: true, count: 50, entries }), 'activity_query', 10_000));
  expect(JSON.stringify(answer).length).toBeLessThanOrEqual(10_000);
  expect(answer).toMatchObject({ ok: true, count: 50, truncated: true, hint: expect.stringContaining('since/until') });
  expect(answer.entries.length).toBeGreaterThan(5);
  expect(answer.entries.map((e: { id: string }) => e.id)).toEqual(entries.slice(0, answer.entries.length).map((e) => e.id));
  expect(answer.omitted).toEqual({ entries: 50 - answer.entries.length });
  expect(answer.entries.every((e: { summary: string }) => e.summary.length === 1_000)).toBe(true);

  expect(capAnswer('short', 'kb_query', 10)).toBe('short');
  const plain = capAnswer('y'.repeat(500), 'kb_query', 200);
  expect(plain.length).toBeLessThanOrEqual(200);
  expect(plain).toContain('[truncated]');
});

test('credentials cannot be omitted, smuggled via a query, reused after a turn, or sent from a foreign origin', async () => {
  const lease = issue();
  expect((await fetch(endpoint)).status).toBe(401);
  expect((await fetch(`${endpoint}?token=${lease.token}`)).status).toBe(401);
  expect((await fetch(endpoint, { headers: { ...headers(lease), Origin: 'https://attacker.invalid' } })).status).toBe(403);
  await request(app).get(KNOWLEDGE_MCP_PATH).set(headers(lease)).set('Host', 'attacker.invalid').expect(403);
  const client = await connect(lease);
  await lease.close();
  await expect(client.listTools()).rejects.toThrow();
  const abort = new AbortController();
  const aborted = bridge.issue({ projectId: 'general', taskId: 'general:default', sessionId: 'aborted', provider: 'claude-code', projectDirectory: directory }, abort.signal);
  abort.abort();
  expect((await fetch(endpoint, { headers: headers(aborted) })).status).toBe(401);
});

test('legacy SSE authenticates GET and POST and binds each transport to its originating run', async () => {
  const first = issue();
  const other = issue('other');
  const urls: string[] = [];
  const client = new Client({ name: 'sse-test', version: '1' });
  clients.push(client);
  await client.connect(new SSEClientTransport(new URL(`${endpoint}/sse`), {
    requestInit: { headers: headers(first) },
    fetch: async (input, init) => {
      urls.push(String(input));
      return fetch(input, init);
    },
  }));
  expect((await client.listTools()).tools.some((tool) => tool.name === 'kb_query')).toBe(true);
  const messagesUrl = urls.find((url) => url.includes('/messages?'))!;
  expect(messagesUrl).toBeTruthy();
  const hijack = await fetch(messagesUrl, { method: 'POST', headers: { ...headers(other), 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }) });
  expect(hijack.status).toBe(404);
  const added = await call(client, 'kb_add', { type: 'project', topic: 'scope', title: 'Mine', content: 'Local', scope: 'project' });
  expect(added.scope).toBe('project:general');
  const second = await connect(other);
  expect((await call(second, 'kb_query')).entries).toEqual([]);
});

test('kb_add through the bridge takes no subtype, and refuses a near-duplicate by naming it', async () => {
  // Scores a stored entry as near-identical (relevance 0.97) when it opens like the question.
  const store = memoryStore();
  store.findSimilar = async (_embedding, text, limit) => (await store.findObjects(KNOWLEDGE_OBJECT_TYPE, {}))
    .filter((object) => String(object.properties.search_text).slice(0, 40) === text.slice(0, 40))
    .slice(0, limit)
    .map((object) => ({ ...object, properties: { ...object.properties, _similarity_score: 607.15 * 0.03 } }));
  setKnowledgeStoreForTests(store);
  const client = await connect(issue());
  const listed = (await client.listTools()).tools;
  for (const name of ['kb_add', 'kb_update', 'kb_query', 'kb_topics']) {
    expect(Object.keys(listed.find((tool) => tool.name === name)!.inputSchema.properties ?? {})).not.toContain('subtype');
  }
  expect(listed.find((tool) => tool.name === 'kb_add')!.inputSchema.required).toEqual(['type', 'topic', 'title', 'content']);

  const claim = { type: 'library', topic: 'rocblas', title: 'trsm_batched is not stream-capture-safe', content: 'On ROCm 7.15, even with stream-ordered allocation.' };
  const first = await call(client, 'kb_add', claim);
  expect(first).toMatchObject({ ok: true, isError: false, path: 'library/rocblas' });
  expect(await call(client, 'kb_add', claim)).toMatchObject({
    ok: false, isError: true, duplicateOf: { id: first.id, path: 'library/rocblas', relevance: 0.97 }, hint: expect.stringContaining('kb_update'),
  });
  expect(await call(client, 'kb_add', { ...claim, distinct_from: first.id, difference: 'This one is about ROCm 7.16, where it was fixed.' }))
    .toMatchObject({ ok: true, isError: false });
  // The schema no longer has the key, and the bridge holds callers to its schema.
  await expect(call(client, 'kb_add', { ...claim, subtype: 'gpu' })).rejects.toThrow();
});

test('deleted scopes and an unavailable engine fail visibly', async () => {
  const client = await connect(issue('other'));
  configureKnowledgeBase(resolveKnowledgeConfig({ enabled: false }, {}));
  expect(await call(client, 'kb_query')).toMatchObject({ ok: false, isError: true, error: expect.stringContaining('disabled') });
  registry.deleteProject('other');
  await expect(call(client, 'kb_query')).rejects.toThrow('scope');
});

test('a Codex subprocess receives working MCP configuration and renewed credentials on resume', async () => {
  const leases: KnowledgeMcpLease[] = [];
  vi.spyOn(knowledgeMcpBridge, 'issue').mockImplementation((context, signal) => {
    const lease = bridge.issue(context, signal);
    leases.push(lease);
    grants.push(lease);
    return lease;
  });
  const executable = join(directory, 'fake-codex');
  writeFileSync(executable, `#!/usr/bin/env node
let prompt = '';
process.stdin.on('data', chunk => prompt += chunk);
process.stdin.on('end', async () => {
  try {
    const config = process.argv.find(arg => arg.startsWith('mcp_servers.syndatis_knowledge='));
    const url = JSON.parse(config.match(/url=("[^"]+")/)[1]);
    const token = process.env.SYNDATIS_KB_MCP_TOKEN;
    if (!config.includes('required=true') || !config.includes('tool_timeout_sec=660') || config.includes(token) || prompt.split('## Knowledge base').length !== 2) throw Error('Missing private configuration, or the protocol not exactly once');
    const response = await fetch(url, { method: 'POST', headers: {
      Authorization: 'Bearer ' + token, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json'
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'kb_query', arguments: {} } }) });
    const body = await response.text();
    if (!response.ok || !body.includes('entries')) throw Error('Knowledge unavailable');
    console.log(JSON.stringify({type: 'thread.started', thread_id: 'resumable'}));
    console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: 'Knowledge connected'}}));
    console.log(JSON.stringify({type: 'turn.completed'}));
  } catch (error) { console.error(error); process.exitCode = 1; }
});
`, { mode: 0o700 });
  vi.stubEnv('SYNDATIS_CODEX_BIN', executable);
  // This fake speaks `codex exec --json`; the app-server runner has its own tests.
  vi.stubEnv('SYNDATIS_CODEX_TRANSPORT', 'exec');
  for (const providerSessionId of [undefined, 'resumable']) {
    const events = vi.fn();
    await runCodingAgent({ provider: 'codex', sessionId: 'syndatis-session', projectDirectory: directory, prompt: 'Inspect', providerSessionId }, events, async () => false, new AbortController().signal);
    expect(events).toHaveBeenCalledWith({ type: 'message_assistant', data: { content: 'Knowledge connected' } });
    expect((await fetch(endpoint, { headers: headers(leases.at(-1)!) })).status).toBe(401);
  }
  expect(leases[0].token).not.toBe(leases[1].token);
});

test('supports certificate-verified HTTPS with SSE responses', async () => {
  const cert = join(directory, 'cert.pem');
  const key = join(directory, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const tls = createServerListener(app, { SYNDATIS_TLS_CERT_FILE: cert, SYNDATIS_TLS_KEY_FILE: key });
  await new Promise<void>((resolve) => tls.listen(0, '127.0.0.1', resolve));
  endpoint = `https://127.0.0.1:${(tls.address() as { port: number }).port}${KNOWLEDGE_MCP_PATH}`;
  const lease = issue();
  try {
    const result = await new Promise<{ type?: string; body: string }>((resolve, reject) => {
      const request = httpsRequest(endpoint, { ca: readFileSync(cert), method: 'POST', headers: { ...headers(lease), Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' } }, (response) => {
        let body = '';
        response.on('data', (chunk) => body += chunk);
        response.on('end', () => resolve({ type: response.headers['content-type'], body }));
      });
      request.on('error', reject);
      request.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'tls-test', version: '1' } } }));
    });
    expect(result.type).toContain('text/event-stream');
    expect(result.body).toContain('syndatis_knowledge');
    expect(result.body).not.toContain('"instructions"');
  } finally { await new Promise<void>((resolve) => tls.close(() => resolve())); }
});

test('only advertises secure remote endpoints and requires a complete TLS configuration', () => {
  expect(resolveKnowledgeMcpUrl({})).toBe(`http://127.0.0.1:4040${KNOWLEDGE_MCP_PATH}`);
  expect(resolveKnowledgeMcpUrl({ SYNDATIS_KB_MCP_URL: `https://example.test${KNOWLEDGE_MCP_PATH}` })).toContain('https://');
  for (const url of [`http://remote.test${KNOWLEDGE_MCP_PATH}`, `https://user:secret@example.test${KNOWLEDGE_MCP_PATH}`, `https://example.test${KNOWLEDGE_MCP_PATH}?token=x`]) {
    expect(() => resolveKnowledgeMcpUrl({ SYNDATIS_KB_MCP_URL: url })).toThrow();
  }
  expect(() => createServerListener(app, { SYNDATIS_TLS_CERT_FILE: '/missing' })).toThrow('both');
});

test.each(['codex', 'claude-code'] as const)('%s delegate can list, read and apply a shared and a native-folder skill by their listed IDs', async (provider) => {
  vi.stubEnv('SYNDATIS_REPO_SKILLS_FILE', join(directory, 'approvals.json'));
  const folder = join(directory, provider === 'codex' ? '.agents' : '.claude', 'skills', 'local-check');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'SKILL.md');
  writeFileSync(file, '---\nname: local-check\ndescription: Check this project.\n---\nRead the local marker.');
  applyRepoSkillReview(pendingRepoSkills(directory), REPO_SKILL_CHOICES.all);
  const shared = await call(await connect(issue()), 'skill_add', { name: 'shared-check', summary: 'Check a shared result.',
    when: 'When checking a result.', keywords: 'verify', body: 'Read the shared marker.', scope: 'global' });
  const history = new ChatHistoryStore(join(directory, 'chat.db'));
  await history.initialize();
  const session = new CodingSession('skill-delegate', { provider, projectId: 'general', taskId: 'general:default',
    projectDirectory: directory, parentSessionId: 'parent', access: 'workspace-write' }, history, undefined, async (run) => {
    const lease = bridge.issue({ provider, projectId: 'general', taskId: 'general:default', projectDirectory: directory, sessionId: run.sessionId! });
    grants.push(lease);
    expect(lease.instructions).toContain('call skill_list');
    const client = await connect(lease);
    const listed = await call(client, 'skill_list');
    expect(listed.skills).toEqual([expect.objectContaining({ id: shared.id })]);
    expect(listed.repositorySkills).toEqual([expect.objectContaining({ name: 'local-check' })]);
    const repoId = listed.repositorySkills[0].id;
    expect((await call(client, 'skill_use', { id: '/shared-check' })).instruction).toContain('Read the shared marker.');
    expect((await call(client, 'skill_use', { id: '/local-check' })).instruction).toContain('Read the local marker.');
    for (const [id, body] of [[shared.id, 'Read the shared marker.'], [repoId, 'Read the local marker.']]) {
      expect((await call(client, 'skill_read', { id })).skill.body).toContain(body);
      expect(await call(client, 'skill_use', { id })).toMatchObject({ ok: true, instruction: expect.stringContaining(body) });
    }
    writeFileSync(file, 'Changed since approval.');
    expect((await call(client, 'skill_list')).repositorySkills).toBeUndefined();
    expect(await call(client, 'skill_use', { id: repoId })).toMatchObject({ ok: false });
  });
  try {
    await session.sendMessage('Check what procedures are available.');
    expect(session.getSnapshot().error).toBeUndefined();
    expect(session.status).toBe('completed');
  } finally { await session.shutdown(); await history.close(); }
});

test('skill tools preserve scoped filing and explicit use over the coding MCP bridge', async () => {
  const { SkillContext } = await import('@syndatis-agent/core/plugins/builtin/knowledge-base/skills-context');
  const context = new SkillContext(); const notices: string[] = [];
  const lease = issue(); const client = await connect(lease);
  const listed = (await client.listTools()).tools;
  const hints = Object.fromEntries(listed.map((t) => [t.name, t.annotations]));
  expect(hints.skill_list).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  expect(hints.skill_read).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  expect(hints.skill_use).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  const added = await call(client, 'skill_add', { name: 'bridge-check', summary: 'Check an API contract.', when: 'When verifying the API contract.', keywords: 'contract',
    body: 'Inspect the request and response shapes.', files: JSON.stringify([{ path: 'example.txt', text: 'wire\n' }]) });
  expect(added).toMatchObject({ ok: true, scope: 'project', scopeId: 'general' });
  try {
    await context.prepare('hello', { sessionId: 'test-general', workingDirectory: directory,
      visibleTo: { projectId: 'general', taskId: 'general:default' }, notice: (message) => notices.push(message) });
    const used = await call(client, 'skill_use', { id: added.id });
    expect(used).toMatchObject({ ok: true, instruction: expect.stringContaining('Inspect the request and response shapes.'), directory: expect.any(String) });
    expect(readFileSync(join(used.directory, 'example.txt'), 'utf8')).toBe('wire\n');
    expect(notices).toHaveLength(1);
    const other = await connect(issue('other'));
    expect((await call(other, 'skill_list')).skills).toEqual([]);
    expect(await call(other, 'skill_read', { id: added.id })).toMatchObject({ ok: false });
    expect(await call(other, 'skill_use', { id: added.id })).toMatchObject({ ok: false });
    expect((await call(client, 'kb_query')).entries).toEqual([]);
    expect((await call(client, 'kb_query', { type: 'skill' })).entries).toHaveLength(1);
    await call(client, 'kb_retire', { id: added.id, reason: 'fixture complete' });
    expect(await call(client, 'skill_use', { id: added.id })).toMatchObject({ ok: false });
  } finally { await context.dispose(); }
});


test('CLI grants omit duplicate tools from both listing and execution', async () => {
  const execute = vi.fn(async () => 'read');
  vi.spyOn(knowledgePlugin, 'createKnowledgeBasePlugin').mockReturnValue({ tools: [
    { name: 'fs_read', description: 'duplicate', parameters: [], executor: execute },
    { name: 'kb_query', description: 'shared knowledge', parameters: [], executor: execute },
  ] } as never);
  const client = await connect(issue());
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  expect(names).toContain('kb_query');
  expect(names).not.toContain('fs_read');
  await expect(client.callTool({ name: 'fs_read', arguments: {} })).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
});

describe('session_send_message through the bridge', () => {
  /** What the service needs of a session; the bridge only ever sends to one. */
  function target(id: string, projectId: string) {
    const sent: Array<{ content: string; options?: Record<string, unknown> }> = [];
    return {
      sent,
      session: {
        id, status: 'idle',
        getHead: () => ({ metadata: { projectId } }),
        queuedMessages: () => [],
        messageRefusal: () => null,
        sendMessage: async (content: string, _attachments?: unknown, options?: Record<string, unknown>) => { sent.push({ content, options }); },
      },
    };
  }

  test('records the coding session\'s own id as the sender through the bridge', async () => {
    const receiver = target('sess-other', 'general');
    registerSessionMessaging({
      getSession: (id) => (id === 'test-general' ? target('test-general', 'general').session : id === 'sess-other' ? receiver.session : null),
      getOrResumeSession: async () => null,
    });
    try {
      const lease = issue();
      const client = await connect(lease);
      const answer = await call(client, 'session_send_message', { to: 'sess-other', message: 'the parser fix is in tools/parser.c:88' });
      expect(answer).toMatchObject({ ok: true, toSessionId: 'sess-other' });
      expect(receiver.sent[0]?.options).toMatchObject({ fromSessionId: 'test-general' });
    } finally {
      setSessionMessagingProvider(undefined);
    }
  });

  test('returns the same restriction refusal through the knowledge MCP bridge', async () => {
    const restricted = registry.getProject('general')!;
    registry.createProject({ name: 'Client', restricted: true });
    const sender = target('test-other', 'client');
    const receiver = target('sess-elsewhere', 'other');
    registerSessionMessaging({
      getSession: (id) => (id === 'test-other' ? sender.session : id === 'sess-elsewhere' ? receiver.session : null),
      getOrResumeSession: async () => null,
      project: (id) => registry.getProject(id),
    });
    try {
      const lease = bridge.issue({ projectId: 'other', taskId: 'other:default', sessionId: 'test-other', provider: 'codex', projectDirectory: directory });
      grants.push(lease);
      const client = await connect(lease);
      const answer = await call(client, 'session_send_message', { to: 'sess-elsewhere', message: 'hello' });
      expect(answer).toMatchObject({ ok: false, code: 'restricted' });
      expect(String(answer.error)).toContain('The project "Client" is restricted');
      expect(receiver.sent).toHaveLength(0);
    } finally {
      setSessionMessagingProvider(undefined);
      registry.deleteProject('client');
      expect(restricted.restricted).toBeUndefined();
    }
  });

  test('denies session_send_message through the bridge when the pack refuses native writes', async () => {
    const strict = defaultSettings();
    strict.activePackId = 'no-native-writes';
    await nativePermissions.saveSettings(strict);
    try {
      const lease = issue();
      const client = await connect(lease);
      const answer = await call(client, 'session_send_message', { to: 'sess-other', message: 'hello' });
      expect(answer).toMatchObject({ ok: false, isError: true });
      expect(String(answer.error)).toContain('permissions');
    } finally {
      await nativePermissions.saveSettings(defaultSettings());
    }
  });
});
