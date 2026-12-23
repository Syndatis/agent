import { rmSync } from 'node:fs';

import { BUILTIN_PROFILES } from '@syndatis-agent/core/lib/palette';
import express from 'express';
import request from 'supertest';

import { createAppearanceRouter } from '../../../src/routes/appearanceRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import { parsePaletteReply, proposePalettes, type PaletteConnections } from '../../../src/services/palette-proposals.js';

vi.mock('../../../src/routes/auth.js', () => ({ requireAuth: (_req: unknown, _res: unknown, next: () => void) => next() }));

const seeds = BUILTIN_PROFILES[1].seeds;

/** A default connection whose model answers `reply`, or fails with it. */
function model(reply: string | Error, connection: { id: string; name: string } | null = { id: 'c1', name: 'Local' }) {
  const requestOneShot = vi.fn(async (_system: string, _user: string, _maxTokens?: number, _signal?: AbortSignal) => {
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const connections = {
    getDefaultExecutorConnectionId: async () => connection?.id ?? null,
    getConnection: async () => connection,
    createExecutor: async () => ({ requestOneShot }),
  } as unknown as PaletteConnections;
  return { requestOneShot, connections };
}

function app(connections?: PaletteConnections) {
  const server = express();
  server.use(express.json());
  server.use('/api/appearance', createAppearanceRouter((body, signal) => proposePalettes(body, signal, connections)));
  server.use(errorHandler);
  return server;
}

afterEach(() => rmSync(process.env.SYNDATIS_APPEARANCE_FILE!, { force: true }));

describe('/api/appearance', () => {
  test('the title and profiles round trip', async () => {
    const server = app();
    expect((await request(server).get('/api/appearance')).body).toMatchObject({ title: 'Syndatis Agent', activeProfile: 'syndatis' });
    const created = await request(server).post('/api/appearance/profiles').send({ name: 'Night', seeds, activate: true });
    expect(created.status).toBe(201);
    const id = created.body.profile.id as string;
    expect(created.body.appearance.activeProfile).toBe(id);
    expect((await request(server).put('/api/appearance').send({ title: ' Lab ' })).body).toMatchObject({ title: 'Lab', activeProfile: id });
    expect((await request(server).put(`/api/appearance/profiles/${id}`).send({ name: 'Day', seeds })).body.profiles.at(-1).name).toBe('Day');
    expect((await request(server).delete(`/api/appearance/profiles/${id}`)).body.activeProfile).toBe('syndatis');
  });

  test('a caller\'s mistake is a 4xx that says what it is', async () => {
    const server = app();
    const long = await request(server).put('/api/appearance').send({ title: 'x'.repeat(61) });
    expect([long.status, JSON.stringify(long.body)]).toEqual([400, expect.stringContaining('at most 60')]);
    expect((await request(server).post('/api/appearance/profiles').send({ name: 'Bad', seeds: { ...seeds, accent: 'red' } })).status).toBe(400);
    expect((await request(server).put('/api/appearance/profiles/syndatis').send({ name: 'Mine', seeds })).status).toBe(409);
    expect((await request(server).delete('/api/appearance/profiles/none')).status).toBe(404);
  });
});

describe('POST /api/appearance/propose', () => {
  test('asks the default connection for three palettes and answers with their seeds', async () => {
    const { requestOneShot, connections } = model(JSON.stringify([{ name: 'Fjord', description: 'Cold.', ...seeds }]));
    const res = await request(app(connections)).post('/api/appearance/propose').send({ description: 'cold and dark', base: seeds });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ proposals: [{ name: 'Fjord', description: 'Cold.', seeds, adjustments: [] }], rejected: 0, connection: { id: 'c1', name: 'Local' } });
    expect(requestOneShot.mock.calls[0][1]).toMatch(/^Design 3 palettes[\s\S]*cold and dark[\s\S]*Start from this palette/);
  });

  test('409 without a text connection, 502 with the provider\'s reason, 502 for an unusable reply', async () => {
    const ask = (connections: PaletteConnections) => request(app(connections)).post('/api/appearance/propose').send({ description: 'x' });
    expect((await ask(model('', null).connections)).status).toBe(409);
    const failed = await ask(model(new Error('insufficient credit')).connections);
    expect([failed.status, JSON.stringify(failed.body)]).toEqual([502, expect.stringContaining('insufficient credit')]);
    const prose = await ask(model('I would suggest something blue.').connections);
    expect([prose.status, JSON.stringify(prose.body)]).toEqual([502, expect.stringContaining('usable palette')]);
  });

  test('refuses a bad request before any model is asked', async () => {
    const { requestOneShot, connections } = model('[]');
    for (const body of [{}, { description: ' ' }, { description: 'x'.repeat(1001) }, { description: 'x', count: 0 }, { description: 'x', count: 2.5 }, { description: 'x', base: { accent: 'red' } }]) {
      expect((await request(app(connections)).post('/api/appearance/propose').send(body)).status).toBe(400);
    }
    expect(requestOneShot).not.toHaveBeenCalled();
  });
});

describe('parsePaletteReply', () => {
  test('finds the palettes in fences, prose, a wrapper object or nested colors', () => {
    const one = { name: 'A', ...seeds };
    const { mode, ...colors } = seeds;
    for (const reply of [
      JSON.stringify([one]),
      `Here you go:\n\`\`\`json\n${JSON.stringify([one], null, 2)}\n\`\`\`\nEnjoy!`,
      `Sure. ${JSON.stringify([one])} Tell me more.`,
      JSON.stringify({ palettes: [one] }),
      JSON.stringify(one),
      JSON.stringify([{ name: 'A', mode, colors }]),
    ]) expect(parsePaletteReply(reply, 3).proposals, reply).toMatchObject([{ name: 'A', seeds }]);
  });

  test('nothing but checked colors and one-line text comes through', () => {
    const { proposals, rejected } = parsePaletteReply(JSON.stringify([
      { name: 'CSS', ...seeds, accent: '#fff;background:url(//evil)' },
      { name: 'Function', ...seeds, surface: 'expression(alert(1))' },
      'a string', null, 7,
      { name: `<img onerror=x>\n${'y'.repeat(100)}`, description: { nested: true }, ...seeds, '--bg-app': 'url(x)', style: 'x', __proto__: { polluted: 1 } },
    ]), 3);
    expect(rejected).toBe(5);
    expect(proposals).toHaveLength(1);
    expect(Object.keys(proposals[0]).sort()).toEqual(['adjustments', 'name', 'seeds']);
    expect(proposals[0].seeds).toEqual(seeds);
    expect(proposals[0].name).toHaveLength(40);
    expect(proposals[0].name).not.toContain('\n');
  });

  test('takes no more than were asked for, and reports what the derivation corrected', () => {
    const faint = { name: 'Faint', ...seeds, text: seeds.surface };
    const { proposals } = parsePaletteReply(JSON.stringify([faint, faint, faint]), 2);
    expect(proposals).toHaveLength(2);
    expect(proposals[0].adjustments[0]).toMatchObject({ color: 'text', from: seeds.surface });
  });
});
