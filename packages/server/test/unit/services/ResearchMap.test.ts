import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ConnectionService, getWorkspaceRegistry } from '@syndatis-agent/core/services';
import type { WorkspaceActivity } from '@syndatis-agent/session-view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { groupingInput, parseGrouping, placeInAreas, splitInput, type AreaDefinition, type SessionFact, type TopicFact } from '../../../src/services/research/areas.js';
import { createResearchTools, researchAreasOf, researchChatPrompt, type ResearchAreaSnapshot } from '../../../src/services/research/research-chat.js';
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

describe('the subgroups of one area', () => {
  const groups = [area('k.one', { topics: ['tiles'], sessions: ['s1'], keywords: ['tiling'] }), area('k.two', { topics: ['drivers'], keywords: ['regression'] })];

  it('hold what they list and what their words claim; the rest stays in the area, not in the project\'s largest', () => {
    const { areas, unplacedTopics, unplacedSessions } = placeInAreas(groups,
      [topic('tiles', 5, { p: 5 }), topic('drivers', 1, { p: 1 }), topic('driver-regression', 1, { p: 1 }), topic('stranger', 1, { p: 1 })],
      [session('s1', 'Anything', 'p:t'), session('s2', 'Find the regression in drivers', 'p:t'), session('s3', 'Lunch', 'p:t')], { wordsOnly: true });
    expect(Object.fromEntries(areas.map((a) => [a.definition.id, [a.topics.map((t) => t.name), a.sessions.map((s) => s.id)]])))
      .toEqual({ 'k.one': [['tiles'], ['s1']], 'k.two': [['driver-regression', 'drivers'], ['s2']] });
    expect([unplacedTopics.map((t) => t.name), unplacedSessions.map((s) => s.id)]).toEqual([['stranger'], ['s3']]);
  });

  it('are read from an answer that numbers topics and sessions, each in one subgroup', () => {
    const [placed] = placeInAreas([area('k', { topics: ['tiles', 'drivers'], tasks: ['p:t'] })], [topic('tiles', 5), topic('drivers')], [session('s1', 'First', 'p:t'), session('s2', 'Second', 'p:t')]).areas;
    const input = splitInput(placed, groups);
    expect(input.prompt).toMatch(/1\. tiles \(5\)[\s\S]*S1\. First[\s\S]*- k\.one/);
    const found = parseGrouping('{"areas":[{"name":"One","topics":["T1"],"sessions":["S1","S9"]},{"name":"Two","topics":[1,2],"sessions":["s1",2]}]}', input);
    expect(found.map((group) => [group.topics, group.sessions])).toEqual([[['tiles'], ['s1']], [['drivers'], ['s2']]]);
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

  describe('subgroups', () => {
    const split = (first = 'Left', second = 'Right') => JSON.stringify({ areas: [
      { name: first, topics: [1], sessions: ['S1'], related: [{ area: second, how: 'feeds it' }] }, { name: second, sessions: ['S2', 'S3'] },
    ] });
    const answers = (reply: () => string | Promise<string>) => model.mockImplementation(async (system: string) => ({
      text: system.startsWith('You draw a closer view') ? await reply() : system.startsWith('You draw') ? grouping : 'A note.', connection: 'Local',
    }));
    const done = async (m: ResearchMap) => { await vi.waitFor(async () => { const v = await m.view(); expect(v.grouping || v.areas.some((a) => a.writingNote || a.splitting || a.subgroups.some((g) => g.writingNote))).toBe(false); }); return m.view(); };
    const alphaOf = async (m: ResearchMap) => (await done(m)).areas.find((a) => a.id === 'alpha')!;
    const grouped = async () => { const m = map(); m.regroup(); await done(m); return m; };
    beforeEach(() => {
      answers(() => split());
      for (const project of [one, two]) for (let i = 0; i < 6; i++) history.push({ ...history[project === one ? 0 : 1], id: `${project === one ? 'a' : 'b'}${i}`, title: `Extra ${i}` });
    });

    it('are found once asked for, kept over a restart and a regrouping, and counted from what is on file', async () => {
      const m = await grouped();
      expect(await alphaOf(m)).toMatchObject({ canSplit: true, subgroups: [], splitting: false });
      await m.split('alpha');
      expect((await m.view()).areas.find((a) => a.id === 'alpha')).toMatchObject({ splitting: true });
      await done(m);
      expect(await alphaOf(map())).toMatchObject({
        subgroups: [{ id: 'alpha.left', topics: 1, sessions: 1 }, { id: 'alpha.right', topics: 0, sessions: 2 }],
        subgroupEdges: [{ from: 'alpha.left', to: 'alpha.right', how: 'feeds it' }], loose: { topics: 0, sessions: 4 },
      });
      m.regroup();
      expect((await alphaOf(m)).subgroups).toHaveLength(2);
    });

    it('ask again once after an unusable answer, then say why, and leave the area as it was', async () => {
      const m = await grouped();
      answers(() => 'sorry');
      model.mockClear();
      await m.split('alpha');
      expect(await alphaOf(m)).toMatchObject({ splitError: 'The answer holds no JSON object.', subgroups: [] });
      expect(model).toHaveBeenCalledTimes(2);
      answers(() => split());
      await m.split('alpha');
      const alpha = await alphaOf(m);
      expect(alpha.subgroups).toHaveLength(2);
      expect(alpha.splitError).toBeUndefined();
    });

    it('have a note and neighbours of their own; a note goes with its subgroup', async () => {
      const m = await grouped();
      await m.split('alpha'); await done(m);
      await m.writeNote('alpha.left'); await done(m);
      expect(model.mock.calls.at(-1)![1]).toMatch(/AREA: Left[\s\S]*inside the area “Alpha”[\s\S]*Right: feeds it/);
      expect(await m.area('alpha.left')).toMatchObject({ parent: { id: 'alpha', name: 'Alpha' }, noteText: 'A note.', related: [{ id: 'alpha.right' }], topicList: [{ name: 'alpha-topic' }] });
      answers(() => split('Left', 'Other'));
      await m.split('alpha'); await done(m);
      expect((await m.area('alpha.left')).noteText).toBe('A note.');
      answers(() => split('New', 'Other'));
      await m.split('alpha'); await done(m);
      await expect(m.area('alpha.left')).rejects.toMatchObject({ status: 404 });
      expect(readFileSync(path.join(dir, 'map.json'), 'utf8')).not.toContain('A note.');
    });

    it('are refused inside a subgroup, before a grouping, and where there is too little', async () => {
      const fresh = map();
      await expect(fresh.split((await fresh.view()).areas[0].id)).rejects.toMatchObject({ status: 409 });
      const m = await grouped();
      await m.split('alpha'); await done(m);
      await expect(m.split('alpha.left')).rejects.toMatchObject({ status: 400 });
      await expect(m.split('nope')).rejects.toMatchObject({ status: 404 });
      history = history.slice(0, 2);
      const small = map();
      expect(await alphaOf(small)).toMatchObject({ canSplit: false });
      await expect(small.split('alpha')).rejects.toMatchObject({ status: 409 });
    });

    it('are asked for two areas at a time, the others in turn', async () => {
      const four = JSON.stringify({ areas: ['A', 'B', 'C', 'D'].map((name, i) => ({ name, topics: i < 2 ? [i + 1] : [], keywords: [`word${name}`] })) });
      for (const name of ['A', 'B', 'C', 'D']) for (let i = 0; i < 6; i++) history.push({ ...history[0], id: `${name}${i}`, title: `word${name} ${i}`, projectId: 'general', taskId: 'general:default' });
      const release: Array<() => void> = [];
      model.mockImplementation(async (system: string) => {
        if (!system.startsWith('You draw a closer view')) return { text: four, connection: 'Local' };
        await new Promise<void>((resolve) => { release.push(resolve); });
        return { text: split(), connection: 'Local' };
      });
      const m = await grouped();
      await Promise.all(['a', 'b', 'c', 'd'].map((id) => m.split(id)));
      await vi.waitFor(() => expect(release).toHaveLength(2));
      expect((await m.view()).areas.every((a) => a.splitting)).toBe(true);
      release[0]();
      await vi.waitFor(() => expect(release).toHaveLength(3));
      release[1](); release[2]();
      await vi.waitFor(() => expect(release).toHaveLength(4));
      release[3]();
      expect((await done(m)).areas.map((a) => a.subgroups.length)).toEqual([2, 2, 2, 2]);
    });

    it('join any mix of areas in one chat, on the connection chosen', async () => {
      const m = await grouped();
      await m.split('alpha'); await done(m);
      await m.chat(['alpha.left', 'beta', 'alpha.right'], { connectionId: 'cli' });
      expect(created[0]).toMatchObject({ connectionId: 'cli', title: 'Research: Left + Beta + Right', projectId: 'general', researchAreas: [
        { id: 'alpha.left', topics: ['alpha-topic'], within: { id: 'alpha', name: 'Alpha' }, related: [{ id: 'alpha.right' }, { id: 'beta' }] }, { id: 'beta' }, { id: 'alpha.right', topics: [] },
      ] });
      // A subgroup chosen beside its whole area adds nothing.
      await m.chat(['alpha.left', 'alpha']);
      expect(created[1].researchAreas!.map((a) => a.id)).toEqual(['alpha']);
      expect(created[1]).not.toHaveProperty('connectionId');
      await expect(m.chat(['alpha.gone'])).rejects.toMatchObject({ status: 404 });
    });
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

describe('the prompt of a chat on areas', () => {
  const snapshot = (i: number, over: Partial<ResearchAreaSnapshot> = {}): ResearchAreaSnapshot => ({
    id: `a${i}`, name: `Area ${i}`, description: 'd', topics: Array.from({ length: 200 }, (_, n) => `some-topic-${i}-${n}`), projects: [], directories: ['/work'], related: [],
    sessions: Array.from({ length: 100 }, (_, n) => ({ id: `s${i}-${n}`, title: 'A session with a title of some length', updatedAt: AT })), note: 'x'.repeat(5_000), ...over,
  });

  it('stays readable however many are chosen, and says how much it left out', () => {
    const one = researchChatPrompt([snapshot(0)], []);
    expect(one).toContain('and 160 more');
    expect(one).toContain('x'.repeat(5_000));
    expect(researchChatPrompt(Array.from({ length: 100 }, (_, i) => snapshot(i)), []).length).toBeLessThan(100_000);
  });

  it('names a subgroup\'s area, and gives a coding agent no tool it lacks', () => {
    const areas = [snapshot(0, { within: { id: 'k', name: 'Kernels' } })];
    expect(researchChatPrompt(areas, ['/work'])).toMatch(/part-of="Kernels"/);
    expect(researchChatPrompt(areas, ['/work'])).toContain('fs_cwd');
    expect(researchChatPrompt(areas, ['/work'], { cli: true })).not.toContain('fs_cwd');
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
