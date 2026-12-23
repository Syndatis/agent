import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { type AddressInfo, connect as connectTcp, createServer as createTcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  acceptMesh, createIdentity, dialMesh, encodeFrame, FrameReader, isMeshUpgrade, matchPskIdentity, meshAddress, type MeshFrame, type MeshLink, type MeshSelf,
  nodeIdOf, pskIdentity, signText, verifyText,
} from '../../../../src/services/mesh/link.js';

const KEY = 'syn-key-0123456789abcdef';
const self = (name: string): MeshSelf => ({ identity: createIdentity(), name, version: '1', boot: 1 });
const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0)) undo(); });

async function listener(server: Server, me = self('listener')) {
  const accepted: Array<Promise<MeshLink>> = [];
  server.on('upgrade', (req, socket, head) => {
    if (!isMeshUpgrade(req)) return void socket.destroy();
    const link = acceptMesh(socket, head, ['another-key', KEY], me);
    link.catch(() => {});
    accepted.push(link);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  return { accepted, port: (server.address() as AddressInfo).port, me };
}

const heard = (link: MeshLink) => { const frames: MeshFrame[] = []; const closed: string[] = []; link.listen((f) => frames.push(f), (r) => closed.push(r)); return { frames, closed }; };

describe('a mesh link', () => {
  it('names each side to the other and carries frames both ways', async () => {
    const { accepted, port, me } = await listener(createServer());
    const dialler = self('dialler');
    const out = await dialMesh(`127.0.0.1:${port}`, KEY, dialler);
    const inn = await accepted[0];
    cleanup.push(() => { out.close('x'); inn.close('x'); });
    expect(out.peer).toMatchObject({ id: me.identity.id, name: 'listener' });
    expect(inn.peer).toMatchObject({ id: dialler.identity.id, name: 'dialler' });
    expect([out.outbound, inn.outbound, inn.apiKey]).toEqual([true, false, KEY]);
    const [atOut, atIn] = [heard(out), heard(inn)];
    const big = 'ż'.repeat(1_000_000);
    out.send({ t: 'a', big });
    inn.send({ t: 'b' });
    await vi.waitFor(() => { expect(atIn.frames).toEqual([{ t: 'a', big }]); expect(atOut.frames).toEqual([{ t: 'b' }]); });
    out.close('done here');
    await vi.waitFor(() => expect(atIn.closed).toEqual(['done here']));
  });

  it('puts neither the key nor a frame on the wire in the clear', async () => {
    const { accepted, port } = await listener(createServer());
    let wire = Buffer.alloc(0);
    const proxy = createTcp((from) => {
      const to = connectTcp(port, '127.0.0.1');
      for (const [a, b] of [[from, to], [to, from]] as const) {
        a.on('data', (chunk: Buffer) => { wire = Buffer.concat([wire, chunk]); b.write(chunk); });
        a.on('close', () => b.destroy());
        a.on('error', () => {});
      }
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => proxy.close());
    const out = await dialMesh(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, KEY, self('dialler'));
    const { frames } = heard(await accepted[0]);
    out.send({ t: 'note', text: 'a private sentence' });
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    out.close('x');
    expect(wire.includes('syndatis-mesh')).toBe(true);
    for (const secret of [KEY, 'a private sentence', 'dialler', 'listener']) expect(wire.includes(secret)).toBe(false);
  });

  it('works through an HTTPS server with a certificate nobody signed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'syndatis-mesh-tls-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=test', '-days', '1', '-keyout', join(dir, 'k'), '-out', join(dir, 'c')], { stdio: 'ignore' });
    const { accepted, port } = await listener(createHttps({ key: readFileSync(join(dir, 'k')), cert: readFileSync(join(dir, 'c')) }) as unknown as Server);
    const out = await dialMesh(`https://127.0.0.1:${port}`, KEY, self('dialler'));
    const { frames } = heard(await accepted[0]);
    out.send({ t: 'x' });
    await vi.waitFor(() => expect(frames).toEqual([{ t: 'x' }]));
    out.close('x');
  });

  it('refuses a wrong key on both sides', async () => {
    const { accepted, port } = await listener(createServer());
    await expect(dialMesh(`127.0.0.1:${port}`, 'wrong', self('x'))).rejects.toMatchObject({ rejected: true, message: expect.stringContaining('API key') });
    await expect(accepted[0]).rejects.toThrow();
  });

  it('refuses a hello signed for another identity', async () => {
    const { accepted, port } = await listener(createServer());
    const thief = self('thief');
    const victim = createIdentity();
    thief.identity = { ...victim, privateKey: thief.identity.privateKey };
    dialMesh(`127.0.0.1:${port}`, KEY, thief).then((l) => l.close('x'), () => {});
    await vi.waitFor(() => expect(accepted).toHaveLength(1));
    await expect(accepted[0]).rejects.toThrow('could not prove its identity');
  });

  it('says so when the address is no mesh instance', async () => {
    const server = createServer((_req, res) => res.writeHead(404).end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => server.close());
    await expect(dialMesh(`127.0.0.1:${(server.address() as AddressInfo).port}`, KEY, self('x'))).rejects.toThrow('not as a mesh instance');
  });
});

describe('the pieces of a link', () => {
  it('names a key differently each time and matches only the one it names', () => {
    expect(pskIdentity(KEY)).not.toBe(pskIdentity(KEY));
    expect(matchPskIdentity(pskIdentity(KEY), ['a', KEY])).toBe(KEY);
    for (const bad of ['', 'v1', 'v1.a.b', `${pskIdentity(KEY)}.x`, pskIdentity('other')]) expect(matchPskIdentity(bad, ['a', KEY])).toBeUndefined();
  });

  it('ties a node id to its key', () => {
    const [a, b] = [createIdentity(), createIdentity()];
    expect(nodeIdOf(a.publicKey)).toBe(a.id);
    expect(verifyText(a.publicKey, 'text', signText(a, 'text'))).toBe(true);
    expect(verifyText(b.publicKey, 'text', signText(a, 'text'))).toBe(false);
    expect(verifyText('junk', 'text', 'junk')).toBe(false);
  });

  it('reads frames however they are cut, and refuses oversized and malformed ones', () => {
    const reader = new FrameReader();
    const frames: MeshFrame[] = [];
    reader.onFrame = (f) => frames.push(f);
    for (const byte of Buffer.concat([encodeFrame({ t: 'a' })!, encodeFrame({ t: 'b', x: 'é' })!])) reader.push(Buffer.from([byte]));
    expect(frames).toEqual([{ t: 'a' }, { t: 'b', x: 'é' }]);
    for (const data of [Buffer.from([0xff, 0, 0, 0]), Buffer.concat([Buffer.from([0, 0, 0, 2]), Buffer.from('42')])]) {
      const bad = new FrameReader();
      const errors: Error[] = [];
      bad.onError = (e) => errors.push(e);
      bad.push(data);
      expect(errors).toHaveLength(1);
    }
    expect(encodeFrame({ t: 'x', data: 'x'.repeat(9 * 1024 * 1024) })).toBeUndefined();
  });

  it('checks addresses', () => {
    expect(meshAddress(' box.example:4040/ ')).toBe('http://box.example:4040');
    expect(meshAddress('https://x.example/agent/')).toBe('https://x.example/agent');
    for (const bad of ['', 'ftp://x', 'http://u:p@x', 'http://x/?a=1']) expect(() => meshAddress(bad)).toThrow();
  });
});
