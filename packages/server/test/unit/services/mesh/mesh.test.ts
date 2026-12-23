import { request } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { connect, HARDWARE, instance, names, sees, stopAll } from './harness.js';

afterEach(stopAll);

async function line() {
  const [a, b, c] = [await instance('a'), await instance('b'), await instance('c')];
  await connect(a, b);
  await connect(b, c);
  await Promise.all([sees(a, 'b', 'c'), sees(b, 'a', 'c'), sees(c, 'a', 'b')]);
  return { a, b, c };
}

describe('mesh connections', () => {
  it('connects both ways from one dial and advertises hardware', async () => {
    const [a, b] = [await instance('a'), await instance('b')];
    expect(await connect(a, b)).toMatchObject({ state: 'connected', nodeName: 'b' });
    await Promise.all([sees(a, 'b'), sees(b, 'a')]);
    await vi.waitFor(() => expect(b.mesh.nodes()[0]).toMatchObject({ name: 'a', hops: 1, hardware: HARDWARE }));
    expect(b.mesh.status().inbound).toMatchObject([{ name: 'a' }]);
  });

  it('refuses a key the other side did not issue, and says so', async () => {
    const [a, b] = [await instance('a'), await instance('b')];
    const peer = await a.mesh.addPeer({ url: b.url, apiKey: 'not-a-key' });
    expect(peer).toMatchObject({ state: 'refused', error: expect.stringContaining('API key') });
    expect(names(a)).toEqual([]);
    expect(names(b)).toEqual([]);
  });

  it('never returns an API key', async () => {
    const [a, b] = [await instance('a'), await instance('b')];
    const peer = await connect(a, b);
    expect(JSON.stringify([peer, a.mesh.status(), b.mesh.status()])).not.toContain(b.key);
  });

  it('reports an address nobody answers at, and a server without a mesh', async () => {
    const a = await instance('a');
    expect(await a.mesh.addPeer({ url: 'http://127.0.0.1:1', apiKey: 'k' })).toMatchObject({ state: 'waiting', error: expect.stringContaining('Nothing answers') });
    await expect(a.mesh.addPeer({ url: 'ftp://x', apiKey: 'k' })).rejects.toMatchObject({ status: 400 });
  });

  it('recognises its own address', async () => {
    const a = await instance('a');
    expect(await a.mesh.addPeer({ url: a.url, apiKey: a.key })).toMatchObject({ state: 'refused', error: expect.stringContaining('this same instance') });
  });

  it('keeps one connection when both sides dial', async () => {
    const [a, b] = [await instance('a'), await instance('b')];
    await Promise.all([connect(a, b), connect(b, a)]);
    await Promise.all([sees(a, 'b'), sees(b, 'a')]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(a.mesh.status().inbound.length + b.mesh.status().inbound.length).toBe(1);
    expect([a.mesh.status().peers[0].state, b.mesh.status().peers[0].state]).toEqual(['connected', 'connected']);
  });

  it('answers other upgrade requests with a refusal', async () => {
    const a = await instance('a');
    const status = await new Promise((resolve, reject) => {
      const req = request(a.url, { headers: { Connection: 'Upgrade', Upgrade: 'websocket' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject).end();
    });
    expect(status).toBe(400);
  });

  it('reconnects to a configured peer that restarted, and at startup', async () => {
    const [a, b] = [await instance('a'), await instance('b')];
    await connect(a, b);
    await sees(b, 'a');
    await b.restart();
    await Promise.all([sees(a, 'b'), sees(b, 'a')]);
    await a.restart();
    await Promise.all([sees(a, 'b'), sees(b, 'a')]);
  }, 20_000);

  it('drops a connection when its key is revoked', async () => {
    const [a, b] = [await instance('a'), await instance('b')];
    await connect(a, b);
    await sees(b, 'a');
    b.keys.length = 0;
    await (b.mesh as unknown as { checkInboundKeys(): Promise<void> }).checkInboundKeys();
    await sees(a);
    expect(a.mesh.status().peers[0].error).toContain('revoked');
  });

  it('turning the mesh off closes everything, and on again reconnects', async () => {
    const [a, b] = [await instance('a'), await instance('b')];
    await connect(a, b);
    await sees(b, 'a');
    await a.mesh.updateSettings({ enabled: false });
    await sees(b);
    await a.mesh.updateSettings({ enabled: true });
    await sees(b, 'a');
  });

  it('refuses a blocked node', async () => {
    const [a, b] = [await instance('a'), await instance('b')];
    await connect(a, b);
    await sees(b, 'a');
    b.mesh.updateNode(a.mesh.self().id, { blocked: true });
    await sees(a);
    await sees(b);
  });
});

describe('a mesh of three', () => {
  it('connects A and C through B', async () => {
    const { a, c } = await line();
    expect(a.mesh.nodes().find((n) => n.name === 'c')).toMatchObject({ hops: 2, via: 'b', hardware: HARDWARE });
    expect(c.mesh.nodes().find((n) => n.name === 'a')).toMatchObject({ hops: 2, via: 'b' });
  });

  it('joins two meshes when any of their members connect', async () => {
    const [a, b, c, d] = [await instance('a'), await instance('b'), await instance('c'), await instance('d')];
    await connect(a, b);
    await connect(d, c);
    await Promise.all([sees(a, 'b'), sees(c, 'd')]);
    await connect(b, c);
    await Promise.all([sees(a, 'b', 'c', 'd'), sees(d, 'a', 'b', 'c')]);
    expect(a.mesh.nodes().find((n) => n.name === 'd')?.hops).toBe(3);
  });

  it('forgets what lay behind a lost relay', async () => {
    const { a, b, c } = await line();
    await b.mesh.updateSettings({ enabled: false });
    await Promise.all([sees(a), sees(c)]);
  });

  it('finds another way round when a link goes', async () => {
    const { a, b, c } = await line();
    await connect(c, a);
    await vi.waitFor(() => expect(a.mesh.nodes().find((n) => n.name === 'c')?.hops).toBe(1));
    const peer = b.mesh.status().peers[0];
    b.mesh.removePeer(peer.id);
    await vi.waitFor(() => expect(b.mesh.nodes().find((n) => n.name === 'c')).toMatchObject({ hops: 2, via: 'a' }));
    expect(names(c)).toEqual(['a', 'b']);
  });

  it('runs a command on C for A', async () => {
    const { a, c } = await line();
    await c.mesh.updateSettings({ sharing: { execution: 'allow' } });
    const started = await a.mesh.startJob('c', { command: 'cat in/note.txt; echo; echo "$SYNDATIS_MESH_JOB"', files: { 'in/note.txt': 'hello from a' } });
    const view = await a.mesh.job('c', started.job.id, { waitSeconds: 10 });
    expect(view.job).toMatchObject({ status: 'done', exitCode: 0, from: { name: 'a' } });
    expect(view.output).toBe(`hello from a\n${started.job.id}\n`);
  });
});
