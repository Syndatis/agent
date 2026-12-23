/**
 * Who is in the mesh, and how a request reaches them.
 *
 * Every node floods a signed advert naming its direct neighbours and what it
 * offers. From the adverts each node works out the shortest path to every
 * other, so connecting to one instance connects to all it is connected to,
 * and a request to a distant one is passed along by those between.
 *
 * A relay sees the requests it passes on but cannot make or change one: each
 * is signed by its sender, names the receiver's current run, and is numbered,
 * so a copy sent again is dropped.
 */
import { randomUUID } from 'node:crypto';

import type { MeshNode, MeshOffer, MeshHardware } from '@syndatis-agent/core/services';

import { type MeshFrame, type MeshIdentity, type MeshLink, nodeIdOf, signText, verifyText } from './link.js';

const MAX_TTL = 16;
/** An advert is repeated this often; one not repeated for EXPIRY_MS is forgotten. */
export const ADVERT_MS = 5 * 60_000;
const EXPIRY_MS = 20 * 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
/** Requests from one node answered at a time. */
const MAX_INBOUND_PER_NODE = 64;
const MAX_NODES = 1_000;
/** How far out of order a packet may arrive and still be told from a repeat. */
const REPLAY_WINDOW = 1_024;

export interface MeshAdvertInfo {
  name: string;
  version: string;
  offers: MeshOffer;
  hardware?: MeshHardware;
}

interface AdvertBody extends MeshAdvertInfo {
  id: string;
  publicKey: string;
  boot: number;
  seq: number;
  links: string[];
}

interface KnownNode {
  body: AdvertBody;
  frame: MeshFrame;
  heardAt: number;
}

interface PacketBody {
  from: string;
  to: string;
  /** The sender's run and the receiver's, as its advert named it. */
  boot: number;
  toBoot: number;
  /** Counts the sender's packets to this receiver. */
  n: number;
  kind: 'request' | 'response';
  id: string;
  method?: string;
  params?: unknown;
  ok?: boolean;
  result?: unknown;
  error?: string;
}

export interface MeshCaller {
  id: string;
  name: string;
}

export interface MeshRouterOptions {
  identity: MeshIdentity;
  boot: number;
  info: () => MeshAdvertInfo;
  /** Answers a request from another node; what it throws is sent back as the error. */
  handle: (method: string, params: unknown, from: MeshCaller) => Promise<unknown>;
  /** A node whose requests and links are refused. */
  blocked?: (id: string) => boolean;
  onChange?: () => void;
  onLinkClosed?: (link: MeshLink, reason: string) => void;
}

/** An error the other instance answered with, or that no answer can come. */
export class MeshRequestError extends Error {
  /** The message is written for the user, a 502 or 504 included. */
  readonly expose = true;
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = 'MeshRequestError';
  }
}

interface Pending {
  to: string;
  toBoot: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface Heard {
  boot: number;
  highest: number;
  seen: Set<number>;
}

export class MeshRouter {
  private boot: number;
  private seq = 0;
  private readonly links = new Map<string, MeshLink>();
  private readonly known = new Map<string, KnownNode>();
  private routes = new Map<string, { next: string; hops: number }>();
  private readonly pending = new Map<string, Pending>();
  private readonly sent = new Map<string, number>();
  private readonly heard = new Map<string, Heard>();
  private readonly answering = new Map<string, number>();
  private readonly timer: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly options: MeshRouterOptions) {
    this.boot = options.boot;
    this.timer = setInterval(() => {
      this.expire();
      this.advertise();
    }, ADVERT_MS);
    this.timer.unref();
  }

  get id(): string {
    return this.options.identity.id;
  }

  linkTo(id: string): MeshLink | undefined {
    return this.links.get(id);
  }

  linkList(): MeshLink[] {
    return [...this.links.values()];
  }

  /**
   * Take a link into use. Two instances that dial each other end up with two;
   * both sides keep the one opened by the node with the lower id, unless the
   * other end has restarted since or the same side dialled again (its earlier
   * connection is dead then).
   */
  addLink(link: MeshLink): boolean {
    const id = link.peer.id;
    if (this.stopped) {
      link.close('This instance is shutting down.');
      return false;
    }
    if (this.options.blocked?.(id)) {
      link.close('This instance is blocked there.');
      return false;
    }
    const current = this.links.get(id);
    if (current?.open) {
      const dialler = (l: MeshLink) => (l.outbound ? this.id : id);
      const keepCurrent = link.peer.boot <= current.peer.boot && dialler(link) !== dialler(current)
        && dialler(current) < dialler(link);
      if (keepCurrent) {
        link.close('duplicate');
        return false;
      }
    }
    this.links.set(id, link);
    current?.close('duplicate');
    link.listen((frame) => this.receive(link, frame), (reason) => {
      if (this.links.get(id) === link) {
        this.links.delete(id);
        this.changed();
        this.advertise();
      }
      this.options.onLinkClosed?.(link, reason);
    });
    if (!link.open) return false;
    for (const node of this.known.values()) link.send(node.frame);
    this.advertise();
    this.changed();
    return true;
  }

  /** Tell the mesh about this node again: its links, offers or load changed. */
  advertise(): void {
    if (this.stopped) return;
    const { identity, info } = this.options;
    const body: AdvertBody = { ...info(), id: identity.id, publicKey: identity.publicKey, boot: this.boot, seq: ++this.seq, links: [...this.links.keys()] };
    const data = JSON.stringify(body);
    const frame: MeshFrame = { t: 'advert', data, sig: signText(identity, `syndatis-mesh advert|${data}`) };
    for (const link of this.links.values()) link.send(frame);
  }

  nodes(): MeshNode[] {
    const out: MeshNode[] = [];
    for (const [id, route] of this.routes) {
      const node = this.known.get(id);
      if (!node) continue;
      const { name, version, offers, hardware } = node.body;
      out.push({
        id, name, version, hops: route.hops, offers,
        ...(route.hops > 1 ? { via: this.known.get(route.next)?.body.name ?? route.next } : {}),
        ...(hardware ? { hardware } : {}),
      });
    }
    return out.sort((a, b) => a.hops - b.hops || a.name.localeCompare(b.name));
  }

  request(to: string, method: string, params: unknown, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    const node = this.known.get(to);
    if (!node || !this.routes.has(to)) return Promise.reject(new MeshRequestError('That instance is not connected.', 404));
    if (options.signal?.aborted) return Promise.reject(new MeshRequestError('The request was interrupted.'));
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const settle = <T>(finish: (value: T) => void) => (value: T) => {
        clearTimeout(pending.timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        finish(value);
      };
      const pending: Pending = {
        to, toBoot: node.body.boot, resolve: settle(resolve), reject: settle(reject),
        timer: setTimeout(() => pending.reject(new MeshRequestError(`${node.body.name} did not answer in time.`, 504)), options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
      };
      const onAbort = () => pending.reject(new MeshRequestError('The request was interrupted.'));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, pending);
      if (!this.sendPacket(to, { kind: 'request', id, method, params })) {
        pending.reject(new MeshRequestError('The request could not be sent: the connection is gone or the request is too large.'));
      }
    });
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    for (const pending of [...this.pending.values()]) pending.reject(new MeshRequestError('This instance is shutting down.', 503));
    for (const link of [...this.links.values()]) link.close('The other instance is shutting down.');
    this.links.clear();
    this.routes.clear();
  }

  /** Close a link and forget nothing: the peer may dial again unless it is blocked. */
  drop(id: string, reason: string): void {
    this.links.get(id)?.close(reason);
  }

  // ---- frames ----

  private receive(link: MeshLink, frame: MeshFrame): void {
    if (frame.t === 'advert') this.receiveAdvert(link, frame);
    else if (frame.t === 'packet') this.receivePacket(link, frame);
    // Another kind comes from a newer version: ignored.
  }

  private receiveAdvert(link: MeshLink, frame: MeshFrame): void {
    const { data, sig } = frame;
    if (typeof data !== 'string' || typeof sig !== 'string') return;
    const body = parseAdvert(data);
    if (!body) return;
    if (body.id === this.id) {
      // An advert of ours from an earlier run whose clock ran ahead would outrank every new one.
      if (body.boot > this.boot && verifyText(body.publicKey, `syndatis-mesh advert|${data}`, sig) && nodeIdOf(body.publicKey) === body.id) {
        this.boot = body.boot + 1;
        this.advertise();
      }
      return;
    }
    const current = this.known.get(body.id);
    if (current && (body.boot < current.body.boot || (body.boot === current.body.boot && body.seq <= current.body.seq))) return;
    if (!current && this.known.size >= MAX_NODES) return;
    if (nodeIdOf(body.publicKey) !== body.id || !verifyText(body.publicKey, `syndatis-mesh advert|${data}`, sig)) return;
    this.known.set(body.id, { body, frame: { t: 'advert', data, sig }, heardAt: Date.now() });
    if (current && body.boot !== current.body.boot) {
      this.failPending((p) => p.to === body.id && p.toBoot !== body.boot, `${body.name} restarted before it answered.`);
      this.sent.delete(body.id);
    }
    for (const other of this.links.values()) if (other !== link) other.send({ t: 'advert', data, sig });
    this.changed();
  }

  private receivePacket(link: MeshLink, frame: MeshFrame): void {
    const { to, data, sig, ttl } = frame;
    if (typeof to !== 'string' || typeof data !== 'string' || typeof sig !== 'string' || typeof ttl !== 'number') return;
    if (to !== this.id) {
      const next = this.routes.get(to)?.next;
      // Not back where it came from: the two disagree on the path for a moment, and it would bounce.
      if (next && next !== link.peer.id && ttl > 1) this.links.get(next)?.send({ t: 'packet', to, data, sig, ttl: Math.min(ttl, MAX_TTL) - 1 });
      return;
    }
    let body: PacketBody;
    try { body = JSON.parse(data) as PacketBody; } catch { return; }
    const sender = typeof body?.from === 'string' ? this.known.get(body.from) : undefined;
    if (!sender || body.to !== this.id || body.toBoot !== this.boot) return;
    if (!verifyText(sender.body.publicKey, `syndatis-mesh packet|${data}`, sig) || !this.isNew(body)) return;
    if (body.kind === 'response') this.receiveResponse(body);
    else if (body.kind === 'request' && typeof body.id === 'string' && typeof body.method === 'string') void this.answer(body, sender.body);
  }

  private receiveResponse(body: PacketBody): void {
    const pending = this.pending.get(body.id);
    if (!pending || pending.to !== body.from) return;
    if (body.ok) pending.resolve(body.result);
    else pending.reject(new MeshRequestError(typeof body.error === 'string' ? body.error : 'The other instance refused the request.'));
  }

  private async answer(body: PacketBody, sender: AdvertBody): Promise<void> {
    const reply = (rest: Pick<PacketBody, 'ok' | 'result' | 'error'>) => this.sendPacket(body.from, { kind: 'response', id: body.id, ...rest });
    if (this.options.blocked?.(body.from)) {
      reply({ ok: false, error: 'This instance is blocked there.' });
      return;
    }
    const busy = this.answering.get(body.from) ?? 0;
    if (busy >= MAX_INBOUND_PER_NODE) {
      reply({ ok: false, error: 'Too many requests at once. Try again shortly.' });
      return;
    }
    this.answering.set(body.from, busy + 1);
    try {
      const result = await this.options.handle(body.method!, body.params, { id: body.from, name: sender.name });
      if (!reply({ ok: true, result })) reply({ ok: false, error: 'The answer was too large to send.' });
    } catch (error) {
      reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      const left = (this.answering.get(body.from) ?? 1) - 1;
      if (left > 0) this.answering.set(body.from, left);
      else this.answering.delete(body.from);
    }
  }

  private sendPacket(to: string, rest: Omit<PacketBody, 'from' | 'to' | 'boot' | 'toBoot' | 'n'>): boolean {
    const node = this.known.get(to);
    const link = this.links.get(this.routes.get(to)?.next ?? '');
    if (!node || !link) return false;
    const n = (this.sent.get(to) ?? 0) + 1;
    this.sent.set(to, n);
    const data = JSON.stringify({ from: this.id, to, boot: this.boot, toBoot: node.body.boot, n, ...rest } satisfies PacketBody);
    return link.send({ t: 'packet', to, data, sig: signText(this.options.identity, `syndatis-mesh packet|${data}`), ttl: MAX_TTL });
  }

  /** Whether this packet has not been taken before: numbers seen are kept for the last REPLAY_WINDOW. */
  private isNew(body: PacketBody): boolean {
    if (!Number.isSafeInteger(body.n) || body.n < 1 || !Number.isFinite(body.boot)) return false;
    let heard = this.heard.get(body.from);
    if (!heard || body.boot > heard.boot) {
      heard = { boot: body.boot, highest: 0, seen: new Set() };
      this.heard.set(body.from, heard);
    }
    if (body.boot < heard.boot || body.n <= heard.highest - REPLAY_WINDOW || heard.seen.has(body.n)) return false;
    heard.seen.add(body.n);
    heard.highest = Math.max(heard.highest, body.n);
    if (heard.seen.size > REPLAY_WINDOW * 2) {
      for (const n of heard.seen) if (n <= heard.highest - REPLAY_WINDOW) heard.seen.delete(n);
    }
    return true;
  }

  // ---- topology ----

  private expire(): void {
    const now = Date.now();
    let dropped = false;
    for (const [id, node] of this.known) {
      if (now - node.heardAt <= EXPIRY_MS) continue;
      this.known.delete(id);
      dropped = true;
    }
    if (dropped) this.changed();
  }

  /** Shortest paths over the connections both ends report. */
  private changed(): void {
    const routes = new Map<string, { next: string; hops: number }>();
    const queue: string[] = [];
    for (const id of this.links.keys()) {
      routes.set(id, { next: id, hops: 1 });
      queue.push(id);
    }
    for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
      const from = routes.get(at)!;
      for (const id of this.known.get(at)?.body.links ?? []) {
        if (id === this.id || routes.has(id) || !this.known.get(id)?.body.links.includes(at)) continue;
        routes.set(id, { next: from.next, hops: from.hops + 1 });
        queue.push(id);
      }
    }
    this.routes = routes;
    this.failPending((p) => !routes.has(p.to), 'The connection to that instance was lost.');
    this.options.onChange?.();
  }

  private failPending(which: (pending: Pending) => boolean, message: string): void {
    for (const pending of [...this.pending.values()]) if (which(pending)) pending.reject(new MeshRequestError(message));
  }
}

function parseAdvert(data: string): AdvertBody | undefined {
  let body: Partial<AdvertBody>;
  try { body = JSON.parse(data) as Partial<AdvertBody>; } catch { return undefined; }
  if (!body || typeof body.id !== 'string' || typeof body.publicKey !== 'string' || typeof body.name !== 'string'
    || typeof body.version !== 'string' || !Number.isFinite(body.boot) || !Number.isSafeInteger(body.seq)
    || !Array.isArray(body.links) || body.links.some((id) => typeof id !== 'string')) return undefined;
  const offers = body.offers;
  if (!offers || typeof offers !== 'object' || !Array.isArray(offers.resources)) return undefined;
  return { ...(body as AdvertBody), name: body.name.slice(0, 80), version: body.version.slice(0, 40), hardware: usableHardware(body.hardware) };
}

/** Another version's hardware report is left out rather than trusted to have the fields the app reads. */
function usableHardware(value: MeshHardware | undefined): MeshHardware | undefined {
  const windows = value?.usage;
  const good = value && Array.isArray(value.cpus) && Array.isArray(value.gpus) && Array.isArray(value.npus) && Array.isArray(value.disks)
    && typeof value.memory?.totalBytes === 'number' && !!value.queues && typeof value.queues === 'object'
    && (['6h', '24h', '7d'] as const).every((w) => typeof windows?.[w]?.cpu === 'number' && !!windows[w].queues);
  return good ? value : undefined;
}
