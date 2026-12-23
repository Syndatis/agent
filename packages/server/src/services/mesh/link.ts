/**
 * One connection between two instances: an HTTP upgrade on the server's own
 * port, then TLS keyed by the API key (TLS-PSK), then length-prefixed JSON
 * frames.
 *
 * TLS-PSK proves to each side that the other holds the key, and the key
 * itself is never sent. ECDHE gives every connection fresh keys, so a key
 * that leaks later does not open recorded traffic. The link is encrypted
 * whether or not the server's port speaks HTTPS. For the same reason an
 * outer HTTPS certificate is not checked: nothing secret is sent under it.
 */
import { createHmac, createPrivateKey, createPublicKey, createHash, generateKeyPairSync, hkdfSync, randomBytes, sign, verify } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';

import { secretsEqual } from '../../server/securityConfig.js';

export const MESH_LINK_PATH = '/api/mesh/link';
export const MESH_UPGRADE = 'syndatis-mesh';
export const MESH_PROTOCOL = 1;

const HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_HELLO_BYTES = 64 * 1024;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
/** A neighbour that reads this far behind is dropped rather than buffered for. */
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const PING_MS = 15_000;
const SILENT_MS = 50_000;

const TLS_OPTIONS = { ciphers: 'ECDHE-PSK-CHACHA20-POLY1305', minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' } as const;

// ---- identity ------------------------------------------------------------

export interface MeshIdentity {
  id: string;
  /** Ed25519 public key, SPKI DER in base64. */
  publicKey: string;
  /** PKCS#8 DER in base64. */
  privateKey: string;
}

/** A node's id is a digest of its public key, so nobody can claim another's. */
export function nodeIdOf(publicKey: string): string {
  return createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex').slice(0, 32);
}

export function createIdentity(): MeshIdentity {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return { id: nodeIdOf(publicKey), publicKey, privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64') };
}

export function signText(identity: MeshIdentity, text: string): string {
  const key = createPrivateKey({ key: Buffer.from(identity.privateKey, 'base64'), type: 'pkcs8', format: 'der' });
  return sign(null, Buffer.from(text), key).toString('base64');
}

export function verifyText(publicKey: string, text: string, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der' });
    return key.asymmetricKeyType === 'ed25519' && verify(null, Buffer.from(text), key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

// ---- the API key as a pre-shared key ---------------------------------------

const pskOf = (apiKey: string): Buffer => Buffer.from(hkdfSync('sha256', apiKey, 'syndatis-mesh', 'psk v1', 32));

const pskProof = (apiKey: string, nonce: string): string =>
  createHmac('sha256', apiKey).update(`syndatis-mesh key id v1 ${nonce}`).digest('hex');

/** Names the key to the server without revealing it, and differently each time. */
export function pskIdentity(apiKey: string, nonce: string = randomBytes(16).toString('hex')): string {
  return `v1.${nonce}.${pskProof(apiKey, nonce)}`;
}

export function matchPskIdentity(identity: string, keys: readonly string[]): string | undefined {
  const [version, nonce, proof, ...rest] = identity.split('.');
  if (version !== 'v1' || !nonce || !proof || rest.length) return undefined;
  return keys.find((key) => secretsEqual(proof, pskProof(key, nonce)));
}

// ---- links -----------------------------------------------------------------

export interface MeshPeerHello {
  id: string;
  publicKey: string;
  name: string;
  version: string;
  /** When its process started its mesh; a later one replaces an earlier one's link. */
  boot: number;
}

export type MeshFrame = { t: string } & Record<string, unknown>;

/** Why a link could not be made; `rejected` when trying again with the same settings cannot help. */
export class MeshLinkError extends Error {
  constructor(message: string, readonly rejected = false) {
    super(message);
    this.name = 'MeshLinkError';
  }
}

export class MeshLink {
  readonly openedAt = Date.now();
  private receive: ((frame: MeshFrame) => void) | undefined;
  private early: MeshFrame[] = [];
  private closed: string | undefined;
  private onClosed: ((reason: string) => void) | undefined;
  private lastHeard = Date.now();
  private readonly pinger: NodeJS.Timeout;

  /** @internal Use {@link dialMesh} or {@link acceptMesh}. */
  constructor(
    private readonly socket: tls.TLSSocket,
    private readonly reader: FrameReader,
    readonly peer: MeshPeerHello,
    /** Whether this side opened the connection. */
    readonly outbound: boolean,
    /** The key the other side presented; inbound links only. */
    readonly apiKey: string | undefined,
  ) {
    reader.onFrame = (frame) => this.handle(frame);
    reader.onError = (error) => this.close(error.message);
    socket.on('close', () => this.finish('The connection was closed.'));
    socket.on('error', (error) => this.finish(error.message));
    this.pinger = setInterval(() => {
      if (Date.now() - this.lastHeard > SILENT_MS) this.close('The other instance stopped answering.');
      else this.send({ t: 'ping' });
    }, PING_MS);
    this.pinger.unref();
    if (socket.destroyed) queueMicrotask(() => this.finish('The connection was closed.'));
  }

  get open(): boolean {
    return this.closed === undefined;
  }

  listen(receive: (frame: MeshFrame) => void, onClosed: (reason: string) => void): void {
    this.receive = receive;
    this.onClosed = onClosed;
    if (this.closed !== undefined) {
      onClosed(this.closed);
      return;
    }
    for (const frame of this.early.splice(0)) receive(frame);
  }

  send(frame: MeshFrame): boolean {
    if (!this.open) return false;
    if (this.socket.writableLength > MAX_BUFFERED_BYTES) {
      this.close('The other instance reads too slowly.');
      return false;
    }
    const data = encodeFrame(frame);
    if (!data) return false;
    this.socket.write(data);
    return true;
  }

  close(reason: string): void {
    if (!this.open) return;
    const bye = encodeFrame({ t: 'bye', reason });
    this.finish(reason);
    if (bye) this.socket.end(bye);
    setTimeout(() => this.socket.destroy(), 1_000).unref();
  }

  private handle(frame: MeshFrame): void {
    this.lastHeard = Date.now();
    if (frame.t === 'ping') return;
    if (frame.t === 'bye') {
      this.finish(typeof frame.reason === 'string' ? frame.reason.slice(0, 300) : 'The other instance closed the connection.');
      this.socket.end();
      setTimeout(() => this.socket.destroy(), 1_000).unref();
      return;
    }
    if (this.receive) this.receive(frame);
    else if (this.early.length < 1_000) this.early.push(frame);
  }

  private finish(reason: string): void {
    if (this.closed !== undefined) return;
    this.closed = reason;
    clearInterval(this.pinger);
    this.onClosed?.(reason);
  }
}

/** The frame's bytes, or nothing when it is too large to send. */
export function encodeFrame(frame: MeshFrame): Buffer | undefined {
  const body = Buffer.from(JSON.stringify(frame));
  if (body.length > MAX_FRAME_BYTES) return undefined;
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

export class FrameReader {
  onFrame: (frame: MeshFrame) => void = () => {};
  onError: (error: Error) => void = () => {};
  /** Raised once the other side has said who it is. */
  limit = MAX_HELLO_BYTES;
  private chunks: Buffer[] = [];
  private length = 0;
  private failed = false;

  push(chunk: Buffer): void {
    if (this.failed) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
    while (this.length >= 4) {
      if (this.chunks[0].length < 4) this.join();
      const size = this.chunks[0].readUInt32BE(0);
      if (size > this.limit) return this.fail(new Error('The other instance sent a message that is too large.'));
      if (this.length < 4 + size) return;
      this.join();
      const all = this.chunks[0];
      const body = all.subarray(4, 4 + size);
      const rest = all.subarray(4 + size);
      this.chunks = rest.length ? [rest] : [];
      this.length = rest.length;
      let frame: unknown;
      try { frame = JSON.parse(body.toString('utf8')); } catch { /* refused below */ }
      if (!frame || typeof frame !== 'object' || typeof (frame as MeshFrame).t !== 'string') {
        return this.fail(new Error('The other instance sent a message that could not be read.'));
      }
      this.onFrame(frame as MeshFrame);
      if (this.failed) return;
    }
  }

  private join(): void {
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks, this.length)];
  }

  private fail(error: Error): void {
    this.failed = true;
    this.chunks = [];
    this.onError(error);
  }
}

export interface MeshSelf {
  identity: MeshIdentity;
  name: string;
  version: string;
  boot: number;
}

/** What each side signs: this connection's own secret, so a hello cannot be replayed on another. */
function helloText(socket: tls.TLSSocket, side: 'dialler' | 'listener', id: string): string {
  const binding = socket.exportKeyingMaterial(32, 'EXPORTER-syndatis-mesh', Buffer.alloc(0)).toString('hex');
  return `syndatis-mesh hello v${MESH_PROTOCOL}|${side}|${id}|${binding}`;
}

function exchangeHello(socket: tls.TLSSocket, self: MeshSelf, outbound: boolean, apiKey?: string): Promise<MeshLink> {
  const reader = new FrameReader();
  return new Promise<MeshLink>((resolve, reject) => {
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    const onClose = () => fail(new MeshLinkError('The other instance closed the connection during the handshake.'));
    const onError = (error: Error) => fail(new MeshLinkError(error.message));
    socket.once('close', onClose);
    socket.once('error', onError);
    reader.onError = fail;
    reader.onFrame = (frame) => {
      if (frame.t === 'bye') return fail(new MeshLinkError(String(frame.reason ?? 'The other instance refused the connection.').slice(0, 300)));
      const { v, id, publicKey, name, version, boot, sig } = frame;
      if (frame.t !== 'hello' || typeof id !== 'string' || typeof publicKey !== 'string' || typeof name !== 'string'
        || typeof version !== 'string' || typeof boot !== 'number' || typeof sig !== 'string') {
        return fail(new MeshLinkError('The other instance did not introduce itself.', true));
      }
      if (v !== MESH_PROTOCOL) return fail(new MeshLinkError(`The other instance speaks mesh protocol ${String(v)}; this one speaks ${MESH_PROTOCOL}. Update the older one.`, true));
      if (nodeIdOf(publicKey) !== id || !verifyText(publicKey, helloText(socket, outbound ? 'listener' : 'dialler', id), sig)) {
        return fail(new MeshLinkError('The other instance could not prove its identity.', true));
      }
      if (id === self.identity.id) return fail(new MeshLinkError('That address is this same instance (or a copy of its ~/.synagent folder; delete mesh.json in the copy).', true));
      socket.off('close', onClose);
      socket.off('error', onError);
      reader.limit = MAX_FRAME_BYTES;
      resolve(new MeshLink(socket, reader, { id, publicKey, name: name.slice(0, 80), version: version.slice(0, 40), boot }, outbound, apiKey));
    };
    socket.on('data', (chunk: Buffer) => reader.push(chunk));
    const hello = encodeFrame({
      t: 'hello', v: MESH_PROTOCOL, id: self.identity.id, publicKey: self.identity.publicKey, name: self.name, version: self.version, boot: self.boot,
      sig: signText(self.identity, helloText(socket, outbound ? 'dialler' : 'listener', self.identity.id)),
    });
    socket.write(hello!);
  });
}

function withDeadline<T>(work: Promise<T>, abandon: () => void): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new MeshLinkError('The other instance did not answer in time.'));
      abandon();
    }, HANDSHAKE_TIMEOUT_MS);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The base address of an instance, checked and without a trailing slash. */
export function meshAddress(input: string): string {
  const text = input.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    throw new MeshLinkError(`'${text}' is not an address.`, true);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new MeshLinkError('The address must start with http:// or https://.', true);
  if (url.username || url.password || url.search || url.hash) throw new MeshLinkError('Give the address alone, without credentials or a query.', true);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export function dialMesh(address: string, apiKey: string, self: MeshSelf, signal?: AbortSignal): Promise<MeshLink> {
  const url = new URL(`${meshAddress(address)}${MESH_LINK_PATH}`);
  let socket: Duplex | undefined;
  const options = { headers: { Connection: 'Upgrade', Upgrade: MESH_UPGRADE }, agent: false as const, signal };
  const req = url.protocol === 'https:' ? httpsRequest(url, { ...options, rejectUnauthorized: false }) : httpRequest(url, options);
  const work = new Promise<tls.TLSSocket>((resolve, reject) => {
    req.on('error', (error) => reject(new MeshLinkError(describeDialError(error))));
    req.on('response', (res) => {
      res.resume();
      reject(new MeshLinkError(res.statusCode === 503
        ? 'The other instance does not accept mesh connections (it is turned off there, or the server is restarting).'
        : `The address answered ${res.statusCode ?? 'nothing'}, not as a mesh instance. Check it, and that the other instance is up to date.`));
      req.destroy();
    });
    req.on('upgrade', (_res, raw: Duplex, head: Buffer) => {
      socket = raw;
      if (head.length) raw.unshift(head);
      const secured = tls.connect({
        ...TLS_OPTIONS, socket: raw as never,
        // The pre-shared key authenticates the other side; there is no certificate.
        checkServerIdentity: () => undefined,
        pskCallback: () => ({ psk: pskOf(apiKey), identity: pskIdentity(apiKey) }),
      });
      secured.once('secureConnect', () => {
        secured.off('error', failed);
        resolve(secured);
      });
      const failed = (error: Error) => reject(/psk|alert|decrypt|handshake/i.test(error.message)
        ? new MeshLinkError('The other instance did not accept the API key.', true)
        : new MeshLinkError(error.message));
      secured.once('error', failed);
      secured.once('close', () => reject(new MeshLinkError('The other instance closed the connection during the handshake.')));
    });
    req.end();
  }).then((secured) => exchangeHello(secured, self, true));
  return withDeadline(work, () => {
    req.destroy();
    socket?.destroy();
  });
}

function describeDialError(error: Error): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ECONNREFUSED') return 'Nothing answers at that address. The other server may be down, or listening on 127.0.0.1 only (set HOST there).';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'That host name could not be found.';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'That host cannot be reached from here.';
  return error.message || String(code ?? 'The connection failed.');
}

/** Whether an HTTP upgrade request asks for a mesh link. */
export function isMeshUpgrade(req: IncomingMessage): boolean {
  return req.url?.split('?', 1)[0] === MESH_LINK_PATH && req.headers.upgrade?.toLowerCase() === MESH_UPGRADE;
}

/** Take an upgrade request over; `keys` are the API keys a caller may prove it holds. */
export function acceptMesh(raw: Duplex, head: Buffer, keys: readonly string[], self: MeshSelf): Promise<MeshLink> {
  raw.on('error', () => {});
  raw.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${MESH_UPGRADE}\r\n\r\n`);
  if (head.length) raw.unshift(head);
  let presented: string | undefined;
  const work = new Promise<tls.TLSSocket>((resolve, reject) => {
    const secured = new tls.TLSSocket(raw as never, {
      ...TLS_OPTIONS, isServer: true,
      pskCallback: (_socket: tls.TLSSocket, identity: string) => {
        presented = matchPskIdentity(identity, keys);
        return presented ? pskOf(presented) : null;
      },
    } as tls.TLSSocketOptions);
    // The HTTP server's sockets stay half open: without this a caller that hangs up is held until a deadline.
    secured.once('end', () => secured.destroy());
    const failed = (error: Error) => reject(error);
    secured.once('secure', () => {
      secured.off('error', failed);
      resolve(secured);
    });
    secured.once('error', failed);
    secured.once('close', () => reject(new Error('The connection closed during the handshake.')));
  }).then((secured) => exchangeHello(secured, self, false, presented));
  return withDeadline(work, () => raw.destroy()).catch((error) => {
    raw.destroy();
    throw error;
  });
}
