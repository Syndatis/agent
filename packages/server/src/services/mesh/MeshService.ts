/**
 * The mesh on this server: dials the configured peers and keeps them
 * connected, accepts connections made with one of this server's API keys, and
 * answers the others' requests within what the settings share.
 */
import { EventEmitter } from 'node:events';
import { statSync, utimesSync } from 'node:fs';
import type { IncomingMessage, Server } from 'node:http';
import * as os from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';

import {
  DEFAULT_INSTANCE_TITLE, FileService, getHardwareQueueProvider, getInstanceTitle, type HardwareQueueProvider, MESH_JOB_FINAL, type MeshArticle,
  type MeshExecutionMode, type MeshHardware, type MeshJob, type MeshJobRequest, type MeshJobView, type MeshKnowledgeCatalog,
  type MeshKnowledgeImport, type MeshKnowledgeSelector, type MeshNode, type MeshProvider,
} from '@syndatis-agent/core/services';
import { type LockHolder, processIsAlive, releaseLockFile, takeLockFile } from '@syndatis-agent/core/services/knowledge/lock-file';

import { nativePermissions, type NativePermissions } from '../NativePermissions.js';

import { readHardware, UsageRecorder } from './hardware.js';
import { MeshJobs } from './jobs.js';
import { type MeshArticleBatch, MeshKnowledge, type MeshKnowledgeOptions } from './knowledge.js';
import { acceptMesh, dialMesh, isMeshUpgrade, type MeshLink, MeshLinkError, type MeshSelf } from './link.js';
import { type MeshCaller, MeshRequestError, MeshRouter } from './router.js';
import { type MeshNodeSettings, type MeshPeerSettings, type MeshSettings, MeshSettingsStore, type MeshSharing } from './settings.js';

const FIRST_RETRY_MS = 2_000;
const LAST_RETRY_MS = 60_000;
/** After a refused key: the user has to act, or restore the key on the other side. */
const REJECTED_RETRY_MS = 5 * 60_000;
const KEY_CHECK_MS = 60_000;
const HARDWARE_MS = 60_000;
const LOCK_MS = 30_000;
const LOCK_STALE_MS = 3 * LOCK_MS;
/** Handshakes under way at once: anyone who reaches the port can start one. */
const MAX_HANDSHAKES = 32;
const JOB_WAIT_STEP_MS = 40_000;

export type MeshPeerState = 'connecting' | 'connected' | 'waiting' | 'refused' | 'off';

export interface MeshPeerView {
  id: string;
  url: string;
  enabled: boolean;
  state: MeshPeerState;
  error?: string;
  nextAttemptAt?: string;
  nodeId?: string;
  nodeName?: string;
}

export interface MeshStatus {
  enabled: boolean;
  /** Why the mesh is not running although it is enabled. */
  inactive?: string;
  self: { id: string; name: string; customName: string; defaultName: string; hardware?: MeshHardware };
  sharing: MeshSharing;
  peers: MeshPeerView[];
  /** Direct connections others made to this instance. */
  inbound: Array<{ id: string; name: string; since: string }>;
  nodes: MeshNode[];
  nodeSettings: Record<string, MeshNodeSettings>;
  /** Commands others ran or asked to run here, newest first. */
  jobs: MeshJob[];
}

interface Peer {
  settings: MeshPeerSettings;
  state: MeshPeerState;
  error?: string;
  attempts: number;
  timer?: NodeJS.Timeout;
  nextAttemptAt?: number;
  dialling?: AbortController;
}

export interface MeshServiceOptions extends Pick<MeshKnowledgeOptions, 'workingDirectories' | 'open' | 'projects'> {
  version: string;
  /** The active API keys a caller may present. */
  apiKeys: () => Promise<string[]>;
  settings?: MeshSettingsStore;
  /** Folder of the lock and the jobs (default ~/.synagent). */
  directory?: string;
  usageFile?: string;
  queue?: () => HardwareQueueProvider | undefined;
  permissions?: Pick<NativePermissions, 'authorize'>;
  /** What this machine has; a test gives its own. */
  hardware?: () => Promise<MeshHardware>;
}

export class MeshService implements MeshProvider {
  readonly settings: MeshSettingsStore;
  private readonly jobs: MeshJobs;
  private readonly knowledge: MeshKnowledge;
  private readonly usage: UsageRecorder;
  private readonly queue: () => HardwareQueueProvider | undefined;
  private readonly lockFile: string;
  private readonly events = new EventEmitter();
  private readonly peers = new Map<string, Peer>();
  private readonly timers: NodeJS.Timeout[] = [];
  private router: MeshRouter | undefined;
  private self_: MeshSelf | undefined;
  private hardware: MeshHardware | undefined;
  private inactive: string | undefined;
  private handshakes = 0;
  private started = false;
  private stopped = false;

  constructor(private readonly options: MeshServiceOptions) {
    const directory = options.directory ?? FileService.getSynagentDir();
    this.settings = options.settings ?? new MeshSettingsStore();
    this.queue = options.queue ?? getHardwareQueueProvider;
    this.lockFile = join(directory, 'mesh.lock');
    this.usage = new UsageRecorder({ file: options.usageFile, queues: () => this.queue()?.status() ?? [] });
    this.jobs = new MeshJobs({
      root: join(directory, 'mesh', 'jobs'), queue: this.queue, permissions: options.permissions ?? nativePermissions,
      policy: (id) => this.executionPolicy(id), onChange: () => this.events.emit('changed'),
    });
    this.knowledge = new MeshKnowledge({ ...options, sharing: () => this.settings.read().sharing });
    this.events.setMaxListeners(0);
  }

  // ---- life cycle ----

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    this.every(LOCK_MS, () => this.holdLock());
    this.every(KEY_CHECK_MS, () => this.checkInboundKeys());
    this.every(HARDWARE_MS, () => this.refreshHardware());
    await this.activate();
  }

  /** Come up, unless the mesh is off or another server of this installation runs it: they share one identity. */
  private async activate(): Promise<void> {
    if (this.router || this.stopped) return;
    if (!this.settings.read().enabled) {
      this.inactive = undefined;
      return;
    }
    try {
      const lock = takeLockFile<LockHolder>(this.lockFile, { pid: process.pid }, (holder) => !processIsAlive(holder.pid) || this.lockAge() > LOCK_STALE_MS);
      if (!lock.taken) {
        this.inactive = `Another server of this installation runs the mesh${lock.holder ? ` (process ${lock.holder.pid})` : ''}.`;
        return;
      }
      const identity = this.settings.identity();
      const boot = Date.now();
      this.self_ = { identity, name: this.name(), version: this.options.version, boot };
      this.router = new MeshRouter({
        identity, boot,
        info: () => ({ name: this.name(), version: this.options.version, offers: this.offers(), ...(this.settings.read().sharing.hardware && this.hardware ? { hardware: this.hardware } : {}) }),
        handle: (method, params, from) => this.handle(method, params, from),
        blocked: (id) => this.settings.read().nodes[id]?.blocked === true,
        onChange: () => this.events.emit('changed'),
        onLinkClosed: (link, reason) => this.linkClosed(link, reason),
      });
      this.inactive = undefined;
    } catch (error) {
      this.inactive = error instanceof Error ? error.message : String(error);
      console.warn('[mesh] could not start:', this.inactive);
      return;
    }
    this.usage.start();
    await this.jobs.load();
    this.syncPeers();
    void this.refreshHardware();
  }

  private lockAge(): number {
    try { return Date.now() - statSync(this.lockFile).mtimeMs; } catch { return Infinity; }
  }

  private async holdLock(): Promise<void> {
    if (!this.router) return this.activate();
    const now = new Date();
    try { utimesSync(this.lockFile, now, now); } catch { /* A removed lock is taken again at the next start. */ }
  }

  private deactivate(): void {
    for (const id of [...this.peers.keys()]) this.forgetPeer(id);
    this.router?.stop();
    this.router = undefined;
    this.usage.stop();
    releaseLockFile<LockHolder>(this.lockFile, (holder) => holder.pid === process.pid);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    await this.jobs.stop();
    this.deactivate();
  }

  private every(ms: number, work: () => Promise<void> | void): void {
    const timer = setInterval(() => {
      void (async () => work())().catch((error) => console.warn('[mesh]', error instanceof Error ? error.message : error));
    }, ms);
    timer.unref();
    this.timers.push(timer);
  }

  /** Answer mesh connections on the server's own port. Other upgrade requests get a plain refusal. */
  attach(server: Server): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (isMeshUpgrade(req)) void this.accept(socket, head);
      else refuseUpgrade(socket, 400, 'Bad Request');
    });
  }

  private async accept(socket: Duplex, head: Buffer): Promise<void> {
    if (!this.router || !this.self_ || this.handshakes >= MAX_HANDSHAKES) {
      refuseUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    this.handshakes += 1;
    try {
      const keys = await this.options.apiKeys();
      const link = await acceptMesh(socket, head, keys, this.selfNow());
      if (this.router) this.router.addLink(link);
      else link.close('The mesh is turned off there.');
    } catch (error) {
      // Anyone can knock: worth a line, not a stack.
      console.warn('[mesh] refused a connection:', error instanceof Error ? error.message.slice(0, 200) : error);
      socket.destroy();
    } finally {
      this.handshakes -= 1;
    }
  }

  private selfNow(): MeshSelf {
    return { ...this.self_!, name: this.name() };
  }

  /** A revoked key ends the connections made with it. */
  private async checkInboundKeys(): Promise<void> {
    const inbound = this.router?.linkList().filter((link) => !link.outbound) ?? [];
    if (!inbound.length) return;
    const keys = new Set(await this.options.apiKeys());
    for (const link of inbound) if (link.apiKey && !keys.has(link.apiKey)) link.close('The API key was revoked.');
  }

  // ---- peers ----

  private syncPeers(): void {
    const settings = this.settings.read();
    const wanted = new Map(settings.peers.map((peer) => [peer.id, peer]));
    for (const [id, peer] of this.peers) {
      const next = wanted.get(id);
      if (!next || next.url !== peer.settings.url || next.apiKey !== peer.settings.apiKey || next.enabled !== peer.settings.enabled) this.forgetPeer(id);
    }
    for (const peer of settings.peers) {
      if (this.peers.has(peer.id)) continue;
      const entry: Peer = { settings: peer, state: peer.enabled ? 'connecting' : 'off', attempts: 0 };
      this.peers.set(peer.id, entry);
      if (peer.enabled) void this.dial(entry);
    }
    this.events.emit('changed');
  }

  private forgetPeer(id: string): void {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    clearTimeout(peer.timer);
    peer.dialling?.abort();
    const link = peer.settings.nodeId ? this.router?.linkTo(peer.settings.nodeId) : undefined;
    // A connection the other side made stays: it holds a key of ours.
    if (link?.outbound) link.close('The connection was removed.');
  }

  private async dial(peer: Peer): Promise<void> {
    clearTimeout(peer.timer);
    peer.timer = undefined;
    peer.nextAttemptAt = undefined;
    const current = () => this.router !== undefined && this.peers.get(peer.settings.id) === peer;
    if (!current() || peer.dialling) return;
    if (peer.settings.nodeId && this.router!.linkTo(peer.settings.nodeId)) {
      this.setPeer(peer, 'connected');
      return;
    }
    this.setPeer(peer, 'connecting', peer.error);
    peer.dialling = new AbortController();
    try {
      const link = await dialMesh(peer.settings.url, peer.settings.apiKey, this.selfNow(), peer.dialling.signal);
      peer.dialling = undefined;
      if (!current()) {
        link.close('The connection was removed.');
        return;
      }
      peer.settings = { ...peer.settings, nodeId: link.peer.id, nodeName: link.peer.name };
      this.settings.recordPeerNode(peer.settings.id, link.peer);
      if (this.router!.addLink(link) || this.router!.linkTo(link.peer.id)) {
        peer.attempts = 0;
        this.setPeer(peer, 'connected');
        return;
      }
      this.retry(peer, 'The connection was closed.', false);
    } catch (error) {
      peer.dialling = undefined;
      if (current()) this.retry(peer, error instanceof Error ? error.message : String(error), error instanceof MeshLinkError && error.rejected);
    }
  }

  private retry(peer: Peer, error: string, rejected: boolean): void {
    const delay = rejected ? REJECTED_RETRY_MS : Math.min(LAST_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.min(peer.attempts, 10)) * (0.8 + Math.random() * 0.4);
    peer.attempts += 1;
    peer.nextAttemptAt = Date.now() + delay;
    clearTimeout(peer.timer);
    peer.timer = setTimeout(() => void this.dial(peer), delay);
    peer.timer.unref();
    this.setPeer(peer, rejected ? 'refused' : 'waiting', error);
  }

  private setPeer(peer: Peer, state: MeshPeerState, error?: string): void {
    peer.state = state;
    peer.error = error;
    this.events.emit('changed');
  }

  private linkClosed(link: MeshLink, reason: string): void {
    if (this.router?.linkTo(link.peer.id)) return;
    for (const peer of this.peers.values()) {
      if (peer.settings.nodeId === link.peer.id && peer.settings.enabled && !peer.dialling && !peer.timer) this.retry(peer, reason, false);
    }
  }

  async addPeer(input: unknown): Promise<MeshPeerView> {
    const { id } = this.settings.addPeer(input);
    this.syncPeers();
    return this.settled(id);
  }

  async updatePeer(id: string, patch: unknown): Promise<MeshPeerView> {
    this.settings.updatePeer(id, patch);
    this.syncPeers();
    return this.settled(id);
  }

  removePeer(id: string): void {
    this.settings.removePeer(id);
    this.syncPeers();
  }

  async reconnectPeer(id: string): Promise<MeshPeerView> {
    const peer = this.peers.get(id);
    if (!peer) throw new MeshRequestError(this.inactive ?? 'No such connection.', 404);
    peer.attempts = 0;
    if (peer.settings.enabled) void this.dial(peer);
    return this.settled(id);
  }

  /** The peer once its first attempt has an outcome, so the caller sees a wrong key or address at once. */
  private async settled(id: string): Promise<MeshPeerView> {
    const until = Date.now() + 16_000;
    while (this.peers.get(id)?.state === 'connecting' && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    const view = this.peerViews().find((peer) => peer.id === id);
    if (!view) throw new MeshRequestError('No such connection.', 404);
    return view;
  }

  private peerViews(): MeshPeerView[] {
    return this.settings.read().peers.map((settings) => {
      const live = this.peers.get(settings.id);
      return {
        id: settings.id, url: settings.url, enabled: settings.enabled, state: live?.state ?? 'off',
        ...(live?.error && live.state !== 'connected' ? { error: live.error } : {}),
        ...(live?.nextAttemptAt && live.state !== 'connected' ? { nextAttemptAt: new Date(live.nextAttemptAt).toISOString() } : {}),
        ...(settings.nodeId ? { nodeId: settings.nodeId, nodeName: settings.nodeName } : {}),
      };
    });
  }

  // ---- settings and status ----

  private defaultName(): string {
    const title = getInstanceTitle();
    return title === DEFAULT_INSTANCE_TITLE ? os.hostname().split('.')[0] || title : title;
  }

  private name(): string {
    return this.settings.read().name || this.defaultName();
  }

  private offers(): MeshNode['offers'] {
    const { sharing } = this.settings.read();
    return { knowledge: sharing.knowledge, execution: sharing.execution, resources: sharing.execution === 'off' ? [] : sharing.resources };
  }

  private executionPolicy(nodeId: string): { mode: MeshExecutionMode; resources: string[] } {
    const { sharing, nodes } = this.settings.read();
    return { mode: nodes[nodeId]?.blocked ? 'off' : nodes[nodeId]?.execution ?? sharing.execution, resources: sharing.resources };
  }

  async updateSettings(patch: unknown): Promise<MeshStatus> {
    const next: MeshSettings = this.settings.update(patch);
    if (!next.enabled) {
      await this.cancelUnfinishedJobs();
      this.deactivate();
      this.inactive = undefined;
    } else if (this.started) {
      await this.activate();
    }
    this.router?.advertise();
    this.events.emit('changed');
    return this.status();
  }

  updateNode(id: string, patch: unknown): MeshStatus {
    const name = this.nodes().find((node) => node.id === id)?.name;
    this.settings.updateNode(id, { ...(patch as Record<string, unknown>), ...(name ? { name } : {}) });
    if (this.settings.read().nodes[id]?.blocked) {
      this.router?.drop(id, 'This instance is blocked there.');
      for (const job of this.jobs.list()) if (job.from.id === id) this.jobs.cancel(job.id);
    }
    this.events.emit('changed');
    return this.status();
  }

  private async cancelUnfinishedJobs(): Promise<void> {
    for (const job of this.jobs.list()) if (!MESH_JOB_FINAL.has(job.status)) this.jobs.cancel(job.id);
  }

  status(): MeshStatus {
    const settings = this.settings.read();
    return {
      enabled: settings.enabled,
      ...(settings.enabled && !this.router ? { inactive: this.inactive ?? 'The mesh is starting.' } : {}),
      self: { id: settings.identity.id, name: this.name(), customName: settings.name, defaultName: this.defaultName(), ...(this.hardware ? { hardware: this.hardware } : {}) },
      sharing: settings.sharing,
      peers: this.peerViews(),
      inbound: (this.router?.linkList() ?? []).filter((link) => !link.outbound)
        .map((link) => ({ id: link.peer.id, name: link.peer.name, since: new Date(link.openedAt).toISOString() })),
      nodes: this.nodes(),
      nodeSettings: settings.nodes,
      jobs: this.jobs.list().slice(0, 30),
    };
  }

  subscribe(listener: () => void): () => void {
    this.events.on('changed', listener);
    return () => { this.events.off('changed', listener); };
  }

  private async refreshHardware(): Promise<void> {
    if (!this.router) return;
    this.hardware = await (this.options.hardware ?? (() => readHardware(this.usage, this.queue()?.status() ?? [])))();
    this.router?.advertise();
    this.events.emit('changed');
  }

  // ---- what others ask of this instance ----

  private async handle(method: string, params: unknown, from: MeshCaller): Promise<unknown> {
    const args = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    const id = () => {
      if (typeof args.id !== 'string') throw new MeshRequestError('A job id is required.', 400);
      return args.id;
    };
    switch (method) {
      case 'knowledge.catalog': return this.knowledge.catalog();
      case 'knowledge.query': return this.knowledge.answer(args);
      case 'knowledge.articles': return this.knowledge.articles(args);
      case 'job.start': return this.jobs.view((await this.jobs.start(from, args)).id, { node: from.id });
      case 'job.view': return this.jobs.view(id(), { node: from.id, waitMs: Number(args.waitMs) || 0, ...(Number.isSafeInteger(args.offset) ? { offset: Math.max(0, args.offset as number) } : {}) });
      case 'job.cancel': {
        const job = this.jobs.cancel(id(), from.id);
        return this.jobs.view(job.id, { node: from.id, waitMs: 5_000 });
      }
      default: throw new MeshRequestError(`That instance does not know '${method}'. It may run an older version.`);
    }
  }

  /** The owner's own look at, and hold on, a job run here. */
  localJob(id: string, offset?: number): Promise<Omit<MeshJobView, 'instance'>> { return this.jobs.view(id, { offset }); }
  cancelLocalJob(id: string): MeshJob { return this.jobs.cancel(id); }

  // ---- MeshProvider: what this instance asks of others ----

  active(): boolean {
    return this.router !== undefined && (this.settings.read().peers.length > 0 || this.router.linkList().length > 0);
  }

  self(): { id: string; name: string } {
    return { id: this.settings.read().identity.id, name: this.name() };
  }

  nodes(): MeshNode[] {
    return this.router?.nodes() ?? [];
  }

  private find(instance: string): MeshNode {
    const wanted = instance.trim().toLowerCase();
    const nodes = this.nodes();
    const byId = nodes.find((node) => node.id === wanted);
    if (byId) return byId;
    const named = nodes.filter((node) => node.name.toLowerCase() === wanted);
    if (named.length === 1) return named[0];
    if (named.length > 1) throw new MeshRequestError(`${named.length} instances are called '${instance}'. Use the id: ${named.map((node) => node.id).join(', ')}.`, 409);
    throw new MeshRequestError(`No instance called '${instance}' is connected.${nodes.length ? ` Connected: ${nodes.map((node) => node.name).join(', ')}.` : ''}`, 404);
  }

  private ask(node: MeshNode, method: string, params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    if (!this.router) return Promise.reject(new MeshRequestError(this.inactive ?? 'The mesh is turned off.', 503));
    return this.router.request(node.id, method, params, { timeoutMs, signal });
  }

  async catalog(instance: string): Promise<MeshKnowledgeCatalog> {
    return await this.ask(this.find(instance), 'knowledge.catalog', {}) as MeshKnowledgeCatalog;
  }

  async queryKnowledge(input: { question: string; instance?: string; topic?: string; limit?: number }): Promise<Array<{ instance: string; articles: MeshArticle[]; error?: string }>> {
    const nodes = input.instance ? [this.find(input.instance)] : this.nodes().filter((node) => node.offers.knowledge);
    const { question, topic, limit } = input;
    return Promise.all(nodes.map(async (node) => {
      try {
        const batch = await this.ask(node, 'knowledge.query', { question, topic, limit }) as MeshArticleBatch;
        return { instance: node.name, articles: Array.isArray(batch?.articles) ? batch.articles : [] };
      } catch (error) {
        return { instance: node.name, articles: [], error: error instanceof Error ? error.message : String(error) };
      }
    }));
  }

  async fetchKnowledge(instance: string, selector: MeshKnowledgeSelector, target: { scope: 'global' | 'project'; projectId?: string; taskId?: string }): Promise<MeshKnowledgeImport> {
    const node = this.find(instance);
    return this.knowledge.file(await this.ask(node, 'knowledge.articles', selector, 120_000), node, target);
  }

  async startJob(instance: string, request: MeshJobRequest): Promise<MeshJobView> {
    const node = this.find(instance);
    return { instance: node.name, ...(await this.ask(node, 'job.start', request) as Omit<MeshJobView, 'instance'>) };
  }

  async job(instance: string, jobId: string, options: { waitSeconds?: number; offset?: number; signal?: AbortSignal } = {}): Promise<MeshJobView> {
    const until = Date.now() + (options.waitSeconds ?? 0) * 1_000;
    for (;;) {
      const node = this.find(instance);
      const waitMs = Math.max(0, Math.min(JOB_WAIT_STEP_MS, until - Date.now()));
      const view = await this.ask(node, 'job.view', { id: jobId, waitMs, offset: options.offset }, waitMs + 30_000, options.signal) as Omit<MeshJobView, 'instance'>;
      if (MESH_JOB_FINAL.has(view.job.status) || Date.now() >= until) return { instance: node.name, ...view };
    }
  }

  async cancelJob(instance: string, jobId: string): Promise<MeshJobView> {
    const node = this.find(instance);
    return { instance: node.name, ...(await this.ask(node, 'job.cancel', { id: jobId }) as Omit<MeshJobView, 'instance'>) };
  }
}

function refuseUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.on('error', () => {});
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
