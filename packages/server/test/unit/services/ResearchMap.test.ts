import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ConnectionService, getWorkspaceRegistry } from '@syndatis-agent/core/services';
import type { WorkspaceActivity } from '@syndatis-agent/session-view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { groupingInput, parseGrouping, placeInAreas, type AreaDefinition, type SessionFact, type TopicFact } from '../../../src/services/research/areas.js';
import { createResearchTools, researchAreasOf } from '../../../src/services/research/research-chat.js';
import { askDefaultModel, ResearchMap } from '../../../src/services/research/ResearchMap.js';
import type { CreateChatSessionParams } from '../../../src/sessions/types.js';

const AT = '2026-12-20T10:00:00.000Z';
const topic = (name: string, entries = 1, projects: Record<string, number> = {}): TopicFact => ({ name, entries, updatedAt: AT, projects });
const session = (id: string, title: string, taskId = 'general:default', over: Partial<SessionFact> = {}): SessionFact =>
  ({ id, title, summary: '', kind: 'chat', projectId: taskId.split(':')[0], taskId, updatedAt: AT, ...over });
const area = (id: string, over: Partial<AreaDefinition> = {}): AreaDefinition => ({ id, name: id, description: '', topics: [], tasks: [], keywords: [], related: [], ...over });

describe('placing what is on file', () => {
  const definitions = [
    area('kernels', { topics: ['vulkan-shaders', 'rocm'], tasks: ['llama:default'], keywords: ['matmul'], related: [{ id: 'speculative', how: 'runs its drafts' }] }),
    area('speculative', { topics: ['draft-models'], tasks: ['llama:default'], keywords: ['speculative'] }),
    area('proofs', { topics: ['beal'], tasks: ['math:beal'], keywords: ['lemma'] }),
  ];

  it('puts new topics and sessions with the area that shares their words or project, and leaves strangers out', () => {
    const { areas, unplacedTopics, unplacedSessions } = placeInAreas(definitions,
      [topic('vulkan-shaders', 9, { llama: 9 }), topic('beal', 3, { math: 3 }), topic('draft-models', 2), topic('vulkan-memory'), topic('abc-conjecture', 2, { math: 2 }), topic('omelette')],
      [session('s1', 'Speculative decoding speed', 'llama:default'), session('s2', 'Faster matmul', 'llama:default'), session('s3', 'Anything', 'math:beal'), session('s4', 'Dinner')]);
    const held = Object.fromEntries(areas.map((a) => [a.definition.id, [a.topics.map((t) => t.name), a.sessions.map((s) => s.id)]]));
    expect(held).toEqual({
      kernels: [['vulkan-shaders', 'vulkan-memory'], ['s2']], speculative: [['draft-models'], ['s1']], proofs: [['beal', 'abc-conjecture'], ['s3']],
    });
    expect(unplacedTopics.map((t) => t.name)).toEqual(['omelette']);
    expect(unplacedSessions.map((s) => s.id)).toEqual(['s4']);
  });

  it('ranks by sessions and topics, and joins areas by the relation given or the project shared', () => {
    const { areas, edges } = placeInAreas([...definitions, area('sampling', { topics: ['samplers'] })],
      [topic('vulkan-shaders', 1, { llama: 1 }), topic('rocm', 1, { llama: 1 }), topic('draft-models'), topic('samplers', 1, { llama: 1 }), topic('beal', 90, { math: 90 })],
      [session('a', 'matmul', 'llama:default'), session('b', 'matmul 2', 'llama:default')]);
    expect(areas[0].definition.id).toBe('kernels');
    expect(edges).toContainEqual(expect.objectContaining({ from: 'kernels', to: 'speculative', how: 'runs its drafts' }));
    expect(edges).toContainEqual({ from: 'kernels', to: 'sampling', overlap: 1 });
    expect(edges.some((edge) => edge.from === 'proofs' || edge.to === 'proofs')).toBe(false);
  });
});

describe('reading the model\'s grouping', () => {
  const input = groupingInput([topic('a', 3), topic('b', 2)], [session('s', 'x', 'p:t')], new Map(), []);

  it('resolves numbers and names, keeps a topic in one area and drops what does not exist', () => {
    const areas = parseGrouping(`<think>{}</think>Here: {"areas":[
      {"name":"One","description":"d","topics":[1,99],"tasks":["T1","T7"],"keywords":["k",3],"related":[{"area":"two","how":"feeds it"},{"area":"nowhere","how":"-"}]},
      {"name":"Two","topics":[1,2]},{"name":"Two"}]}`, input);
    expect(areas.map((a) => [a.id, a.topics, a.tasks])).toEqual([['one', ['a'], ['p:t']], ['two', ['b'], []], ['two-2', [], []]]);
    expect(areas[0]).toMatchObject({ keywords: ['k'], related: [{ how: 'feeds it' }] });
  });

  it('refuses an answer that groups nothing', () => {
    for (const answer of ['no', '{"areas":', '{"areas":[{"name":"Only","topics":[1]}]}', '{}']) expect(() => parseGrouping(answer, input)).toThrow();
  });
});

describe('ResearchMap', () => {
  let dir: string;
  let rows: Array<Record<string, unknown>>;
  let history: WorkspaceActivity[];
  let created: CreateChatSessionParams[];
  let model: ReturnType<typeof vi.fn>;
  let query: ReturnType<typeof vi.fn>;
  let one: string; let two: string;

  const map = () => new ResearchMap({
    file: path.join(dir, 'map.json'), history: async () => history, model: model as never,
    knowledge: async () => ({ kb: { liveMetadata: async () => rows, query } as never }),
    sessions: { createChatSession: async (params) => { created.push(params); return 'sess_new'; } },
  });
  const grouping = JSON.stringify({ areas: [
    { name: 'Alpha', description: 'first', topics: [1], tasks: ['T2'], related: [{ area: 'Beta', how: 'uses it' }] }, { name: 'Beta', topics: [2], tasks: ['T1'] },
  ] });
  const settled = async (m: ResearchMap) => { await vi.waitFor(async () => { const v = await m.view(); expect(v.grouping || v.areas.some((a) => a.writingNote)).toBe(false); }); return m.view(); };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'research-'));
    for (const name of ['x', 'y']) mkdirSync(path.join(dir, name));
    const registry = getWorkspaceRegistry();
    one = registry.createProject({ name: `One ${dir}` }).id; two = registry.createProject({ name: `Two ${dir}` }).id;
    const row = (topicName: string, project: string, type = 'library') => ({ id: `${topicName}-${Math.random()}`, type, subtype: 'general', topic: topicName, scope: 'project', scopeId: project, status: 'active', updatedAt: AT });
    rows = [row('alpha-topic', one), row('alpha-topic', one, 'record'), row('beta-topic', two), row(`${one}:default`, one, 'activity-log')];
    const chat = (id: string, project: string, folder: string, over = {}): WorkspaceActivity =>
      ({ id, kind: 'chat', title: `Chat ${id}`, projectId: project, taskId: `${project}:default`, status: 'idle', updatedAt: AT, createdAt: AT, summary: '', projectDirectory: folder, ...over }) as WorkspaceActivity;
    history = [chat('s1', one, path.join(dir, 'x')), chat('s2', two, path.join(dir, 'y')), chat('gone', two, path.join(dir, 'gone')), chat('child', two, dir, { parentSessionId: 's2' })];
    created = [];
    query = vi.fn(async (q: { type?: string; topic?: string }) => (q.type ? [] : [{ id: 'e1', type: 'library', topic: q.topic ?? 'beta-topic', title: 'Finding', content: 'It is 42.', confidence: 'verified', status: 'active', updatedAt: AT, scope: 'project', scopeId: two }]));
    model = vi.fn(async (system: string) => ({ text: system.startsWith('You draw') ? grouping : '## What this is\nA note.', connection: 'Local' }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('shows the projects until a model has grouped them, without asking one', async () => {
    const view = await map().view();
    expect(view).toMatchObject({ source: 'projects', grouping: false, knowledge: { available: true } });
    expect(view.areas.map((a) => [a.topics, a.entries, a.sessions]).sort()).toEqual([[1, 1, 2], [1, 2, 1]]);
    expect(model).not.toHaveBeenCalled();
  });

  it('groups, asking again once after an unusable answer, and survives a restart', async () => {
    model.mockResolvedValueOnce({ text: 'sorry', connection: 'Local' });
    const first = map();
    first.regroup();
    expect((await settled(first)).error).toBeUndefined();
    const view = await map().view();
    expect(view).toMatchObject({ source: 'model', connection: 'Local', edges: [{ from: 'alpha', to: 'beta', how: 'uses it' }] });
    expect(model).toHaveBeenCalledTimes(2);
  });

  it('keeps the old map and says why when grouping fails', async () => {
    model.mockRejectedValue(new Error('no credit'));
    const m = map();
    m.regroup();
    expect(await settled(m)).toMatchObject({ source: 'projects', error: 'no credit' });
  });

  it('writes a note from entries and sessions, and says when it falls behind', async () => {
    const m = map();
    m.regroup(); await settled(m);
    await m.writeNote('alpha');
    await settled(m);
    expect(model.mock.calls.at(-1)![1]).toMatch(/Beta: uses it[\s\S]*Chat s1[\s\S]*It is 42\./);
    expect(await m.area('alpha')).toMatchObject({ noteText: '## What this is\nA note.', note: { behind: false }, directories: [path.join(dir, 'x')], related: [{ id: 'beta' }] });
    for (let i = 0; i < 5; i++) rows.push({ ...rows[0], id: `n${i}` });
    expect((await map().area('alpha')).note).toMatchObject({ behind: true });
    await expect(m.writeNote('nope')).rejects.toMatchObject({ status: 404 });
  });

  it('opens a chat on several areas with their notes, folders and tools', async () => {
    const m = map();
    m.regroup(); await settled(m);
    await m.writeNote('alpha'); await settled(m);
    expect(await m.chat(['alpha', 'beta'])).toBe('sess_new');
    const params = created[0];
    expect(params).toMatchObject({ projectId: 'general', allowAllSubagents: true, title: 'Research: Alpha + Beta' });
    expect(params.grantedDirectories?.sort()).toEqual([path.join(dir, 'x'), path.join(dir, 'y')]);
    expect(params.systemPrompt).toMatch(/A note\./);
    await m.chat(['beta']);
    expect(created[1].projectId).toBe(two);
    await expect(m.chat([])).rejects.toMatchObject({ status: 400 });

    const areas = researchAreasOf(JSON.parse(JSON.stringify({ researchAreas: params.researchAreas })))!;
    const tools = new Map(createResearchTools(areas, async () => ({ kb: { query } as never })).map((tool) => [tool.name, tool]));
    const call = async (name: string, args: Record<string, unknown>) => String(await tools.get(name)!.executor(args));
    expect(await call('area_read', { area: 'beta', topic: 'beta-topic' })).toMatch(/It is 42/);
    expect(await call('area_read', { area: 'alpha', topic: 'beta-topic' })).toMatch(/no topic of alpha/);
    expect(await call('area_search', { question: 'what is it?' })).toMatch(/It is 42/);
    expect(await call('area_search', { question: 'what is it?', area: 'alpha' })).toMatch(/Nothing relevant/);
  });
});

describe('asking the default model', () => {
  type Chunk = { delta: string; finishReason?: string | null; reset?: boolean };
  const executor = (reply: (tell: (chunk: Chunk) => void) => Promise<{ content: string }>) => {
    const made = { setSystemPrompt: vi.fn(), interrupt: vi.fn(), executeStreaming: vi.fn((_user: string, tell: (chunk: Chunk) => void) => reply(tell)) };
    vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue('c');
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue({ id: 'c', name: 'Thinker', maxCompletionTokens: 64000 } as never);
    vi.spyOn(ConnectionService, 'createExecutor').mockResolvedValue(made as never);
    return made;
  };
  const never = () => new Promise<{ content: string }>(() => {});
  afterEach(() => vi.restoreAllMocks());

  it('streams the answer under the connection\'s own limit', async () => {
    const made = executor(async (tell) => { tell({ delta: 'yes', finishReason: 'stop' }); return { content: 'yes' }; });
    expect(await askDefaultModel('system', 'user', new AbortController().signal)).toEqual({ text: 'yes', connection: 'Thinker' });
    expect(made.setSystemPrompt).toHaveBeenCalledWith('system');
    expect(made.interrupt).not.toHaveBeenCalled();
  });

  it.each(['length', 'max_tokens', 'MAX_TOKENS'])('says a reply was cut off (%s), and stops rather than asking again', async (finishReason) => {
    const silent = executor((tell) => { tell({ delta: '', finishReason }); return never(); });
    await expect(askDefaultModel('s', 'u', new AbortController().signal)).rejects.toThrow(/“Thinker” reached its output limit of 64000 tokens while still reasoning/);
    expect(silent.interrupt).toHaveBeenCalledTimes(1);
    executor((tell) => { tell({ delta: '{"areas":[' }); tell({ delta: '', finishReason }); return never(); });
    await expect(askDefaultModel('s', 'u', new AbortController().signal)).rejects.toThrow(/before its answer was complete/);
  });

  it('gives up when the server stops', async () => {
    const made = executor(never);
    const stop = new AbortController();
    const asked = askDefaultModel('s', 'u', stop.signal);
    await vi.waitFor(() => expect(made.executeStreaming).toHaveBeenCalled());
    stop.abort();
    await expect(asked).rejects.toThrow('The server is stopping.');
    expect(made.interrupt).toHaveBeenCalled();
  });
});
