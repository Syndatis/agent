import { afterEach, describe, expect, it, vi } from 'vitest';

import { createIdentity, type MeshFrame, type MeshIdentity, type MeshLink, signText } from '../../../../src/services/mesh/link.js';
import { MeshRouter } from '../../../../src/services/mesh/router.js';

const offers = { knowledge: true, execution: 'off' as const, resources: [] };
const routers: MeshRouter[] = [];
afterEach(() => { for (const r of routers.splice(0)) r.stop(); });

function node(name: string, handle = vi.fn(async (method: string, params: unknown, from: unknown): Promise<unknown> => ({ method, params, from }))) {
  const identity = createIdentity();
  const router = new MeshRouter({ identity, boot: 100, info: () => ({ name, version: '1', offers }), handle });
  routers.push(router);
  return { identity, router, handle, name };
}
type Node = ReturnType<typeof node>;

/** A link without a network; `tap` sees each frame sent and may drop it. */
function pipe(a: Node, b: Node, tap: (frame: MeshFrame, from: string) => boolean = () => true) {
  const make = (self: Node, peer: Node, outbound: boolean) => {
    const link = {
      open: true, outbound, peer: { id: peer.identity.id, publicKey: peer.identity.publicKey, name: peer.name, version: '1', boot: 100 },
      other: undefined as unknown as typeof link, frame: undefined as undefined | ((f: MeshFrame) => void), closed: undefined as undefined | ((r: string) => void),
      listen(frame: (f: MeshFrame) => void, closed: (r: string) => void) { this.frame = frame; this.closed = closed; },
      send(frame: MeshFrame) { if (!this.open) return false; if (tap(frame, self.name)) queueMicrotask(() => link.other.frame?.(structuredClone(frame))); return true; },
      close(reason: string) { for (const l of [link, link.other]) if (l.open) { l.open = false; l.closed?.(reason); } },
    };
    return link;
  };
  const [ab, ba] = [make(a, b, true), make(b, a, false)];
  ab.other = ba;
  ba.other = ab;
  b.router.addLink(ba as unknown as MeshLink);
  a.router.addLink(ab as unknown as MeshLink);
  return { ab, ba };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const advert = (identity: MeshIdentity, body: Record<string, unknown>, by = identity) => {
  const data = JSON.stringify({ name: 'm', version: '1', offers, id: identity.id, publicKey: identity.publicKey, boot: 1, seq: 1, links: [], ...body });
  return { t: 'advert', data, sig: signText(by, `syndatis-mesh advert|${data}`) };
};

describe('MeshRouter', () => {
  it('passes requests and answers along a line of nodes', async () => {
    const nodes = ['a', 'b', 'c', 'd'].map((n) => node(n));
    for (let i = 1; i < nodes.length; i += 1) pipe(nodes[i - 1], nodes[i]);
    await settle();
    const [a, b, , d] = nodes;
    expect(await a.router.request(d.identity.id, 'x', { y: 1 })).toEqual({ method: 'x', params: { y: 1 }, from: { id: a.identity.id, name: 'a' } });
    expect(b.handle).not.toHaveBeenCalled();
  });

  it('takes a repeated packet once, and none a relay changed', async () => {
    const [a, b, c] = [node('a'), node('b'), node('c')];
    pipe(a, b);
    let recorded: MeshFrame | undefined;
    const { ba } = pipe(b, c, (frame, from) => { if (from === 'b' && frame.t === 'packet') recorded ??= frame; return true; });
    await settle();
    await a.router.request(c.identity.id, 'pay', {});
    ba.frame!(structuredClone(recorded!));
    ba.frame!({ ...recorded!, data: (recorded!.data as string).replace('"pay"', '"rob"') });
    // Signed, but by the relay rather than the sender it names.
    const forged = JSON.stringify({ ...JSON.parse(recorded!.data as string), n: 50, method: 'rob' });
    ba.frame!({ ...recorded!, data: forged, sig: signText(b.identity, `syndatis-mesh packet|${forged}`) });
    await settle();
    expect(c.handle).toHaveBeenCalledTimes(1);
  });

  it('refuses a packet meant for an earlier run of the receiver', async () => {
    const [a, b] = [node('a'), node('b')];
    const { ba } = pipe(a, b);
    await settle();
    const data = JSON.stringify({ from: a.identity.id, to: b.identity.id, boot: 100, toBoot: 99, n: 1, kind: 'request', id: 'q', method: 'x' });
    ba.frame!({ t: 'packet', to: b.identity.id, ttl: 4, data, sig: signText(a.identity, `syndatis-mesh packet|${data}`) });
    await settle();
    expect(b.handle).not.toHaveBeenCalled();
  });

  it('ignores an advert its node did not sign', async () => {
    const [a, b] = [node('a'), node('b')];
    const { ab } = pipe(a, b);
    await settle();
    const other = createIdentity();
    const claim = { boot: 100, seq: 99, name: 'evil', links: [a.identity.id] };
    ab.frame!(advert(b.identity, claim, other));
    ab.frame!(advert(b.identity, { ...claim, publicKey: other.publicKey }, other));
    await settle();
    expect(a.router.nodes().map((n) => n.name)).toEqual(['b']);
  });

  it('uses a connection only once both of its ends report it', async () => {
    const [a, b] = [node('a'), node('b')];
    const { ab } = pipe(a, b);
    await settle();
    const far = createIdentity();
    ab.frame!(advert(far, { name: 'far' }));
    ab.frame!(advert(b.identity, { boot: 100, seq: 99, name: 'b', links: [a.identity.id, far.id] }));
    expect(a.router.nodes().map((n) => n.name)).toEqual(['b']);
    ab.frame!(advert(far, { name: 'far', seq: 2, links: [b.identity.id] }));
    expect(a.router.nodes().map((n) => n.name)).toEqual(['b', 'far']);
  });

  it('fails a waiting request when the way there is lost', async () => {
    const [a, b, c] = [node('a'), node('b'), node('c', vi.fn(() => new Promise(() => {})))];
    pipe(a, b);
    const { ab: bc } = pipe(b, c);
    await settle();
    const waiting = a.router.request(c.identity.id, 'x', {});
    const failed = expect(waiting).rejects.toThrow('was lost');
    await settle();
    bc.close('gone');
    await failed;
  });

  it('hands on the error the other side answered with, and times out', async () => {
    const [a, b] = [node('a'), node('b', vi.fn(async (method: string) => { if (method === 'bad') throw new Error('No such thing.'); return new Promise(() => {}); }))];
    pipe(a, b);
    await settle();
    await expect(a.router.request(b.identity.id, 'bad', {})).rejects.toThrow('No such thing.');
    await expect(a.router.request(b.identity.id, 'slow', {}, { timeoutMs: 30 })).rejects.toMatchObject({ status: 504 });
    const stop = new AbortController();
    const waiting = a.router.request(b.identity.id, 'slow', {}, { signal: stop.signal });
    stop.abort();
    await expect(waiting).rejects.toThrow('interrupted');
    await expect(a.router.request('0'.repeat(32), 'x', {})).rejects.toMatchObject({ status: 404 });
  });
});
