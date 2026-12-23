import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { FileService, invalidInput, JsonFileStore, type MeshExecutionMode, notFoundError } from '@syndatis-agent/core/services';

import { createIdentity, meshAddress, MeshLinkError, type MeshIdentity } from './link.js';

/** An instance this one connects to on its own, at startup and whenever the connection is lost. */
export interface MeshPeerSettings {
  id: string;
  url: string;
  /** A key the other instance issued. */
  apiKey: string;
  enabled: boolean;
  /** The node that answered there last. */
  nodeId?: string;
  nodeName?: string;
}

/** What is settled for one node in particular. */
export interface MeshNodeSettings {
  name?: string;
  /** Overrides the execution mode for its commands. */
  execution?: MeshExecutionMode;
  blocked?: boolean;
}

export interface MeshSharing {
  /** Answer questions from, and hand over articles of, the global knowledge base. */
  knowledge: boolean;
  /** Projects whose own knowledge is shared as well. */
  projects: string[];
  hardware: boolean;
  execution: MeshExecutionMode;
  /** Hardware queues a remote command may ask for. */
  resources: string[];
}

export interface MeshSettings {
  /** Off: no connection is made or accepted. */
  enabled: boolean;
  /** Shown to the other instances; the app's title or the host name when empty. */
  name: string;
  identity: MeshIdentity;
  peers: MeshPeerSettings[];
  sharing: MeshSharing;
  nodes: Record<string, MeshNodeSettings>;
}

export const DEFAULT_SHARING: MeshSharing = {
  knowledge: true, projects: [], hardware: true, execution: 'ask', resources: ['gpu', 'npu', 'cpu'],
};

const MODES: readonly string[] = ['off', 'ask', 'allow'];
const isMode = (value: unknown): value is MeshExecutionMode => typeof value === 'string' && MODES.includes(value);
const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((v) => typeof v === 'string') ? [...new Set(value.map((v: string) => v.trim()).filter(Boolean))] : undefined;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

function normaliseSharing(value: unknown): MeshSharing {
  const raw = record(value);
  return {
    knowledge: raw.knowledge !== false,
    projects: strings(raw.projects) ?? [],
    hardware: raw.hardware !== false,
    // A value this version does not know must not read as permission.
    execution: raw.execution === undefined ? DEFAULT_SHARING.execution : isMode(raw.execution) ? raw.execution : 'off',
    resources: strings(raw.resources) ?? DEFAULT_SHARING.resources,
  };
}

function normalise(value: unknown): MeshSettings {
  const raw = record(value);
  const identity = record(raw.identity);
  const peers = Array.isArray(raw.peers) ? raw.peers.map(record) : [];
  return {
    enabled: raw.enabled !== false,
    name: typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : '',
    identity: typeof identity.id === 'string' && typeof identity.publicKey === 'string' && typeof identity.privateKey === 'string'
      ? identity as unknown as MeshIdentity : { id: '', publicKey: '', privateKey: '' },
    peers: peers.flatMap((peer) => typeof peer.url === 'string' && typeof peer.apiKey === 'string' ? [{
      id: typeof peer.id === 'string' ? peer.id : randomUUID(), url: peer.url, apiKey: peer.apiKey, enabled: peer.enabled !== false,
      ...(typeof peer.nodeId === 'string' ? { nodeId: peer.nodeId } : {}),
      ...(typeof peer.nodeName === 'string' ? { nodeName: peer.nodeName } : {}),
    }] : []),
    sharing: normaliseSharing(raw.sharing),
    nodes: Object.fromEntries(Object.entries(record(raw.nodes)).map(([id, node]) => {
      const n = record(node);
      return [id, {
        ...(typeof n.name === 'string' ? { name: n.name } : {}),
        ...(n.execution === undefined ? {} : { execution: isMode(n.execution) ? n.execution : 'off' as const }),
        ...(n.blocked === true ? { blocked: true } : {}),
      }];
    })),
  };
}

export function meshSettingsFile(): string {
  return process.env.SYNDATIS_MESH_FILE || join(FileService.getSynagentDir(), 'mesh.json');
}

function address(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) throw invalidInput('`url` is required: the address of the other instance.');
  try {
    return meshAddress(input);
  } catch (error) {
    if (error instanceof MeshLinkError) throw invalidInput(error.message);
    throw error;
  }
}

function key(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) throw invalidInput('`apiKey` is required: a key issued by the other instance.');
  return input.trim();
}

/** `~/.synagent/mesh.json`: this node's identity, the peers it dials and what it shares. */
export class MeshSettingsStore {
  private readonly store: JsonFileStore<MeshSettings>;

  constructor(file: string = meshSettingsFile()) {
    this.store = new JsonFileStore<MeshSettings>(file, { normalise, clone: (data) => structuredClone(data), action: 'changing the mesh' });
  }

  read(): MeshSettings {
    return this.store.read();
  }

  private change<T>(edit: (settings: MeshSettings) => T): T {
    const settings = this.store.readForWrite();
    const result = edit(settings);
    this.store.write(settings);
    return result;
  }

  /** This node's identity, made on first use. */
  identity(): MeshIdentity {
    const { identity } = this.store.readForWrite();
    return identity.id ? identity : this.change((settings) => (settings.identity = createIdentity()));
  }

  update(patch: unknown): MeshSettings {
    const raw = record(patch);
    const sharing = record(raw.sharing);
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw invalidInput('`enabled` must be true or false.');
    if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.trim().length > 60)) throw invalidInput('`name` must be text of at most 60 characters.');
    for (const flag of ['knowledge', 'hardware']) {
      if (sharing[flag] !== undefined && typeof sharing[flag] !== 'boolean') throw invalidInput(`\`sharing.${flag}\` must be true or false.`);
    }
    for (const listed of ['projects', 'resources']) {
      if (sharing[listed] !== undefined && !strings(sharing[listed])) throw invalidInput(`\`sharing.${listed}\` must be a list of names.`);
    }
    if (sharing.execution !== undefined && !isMode(sharing.execution)) throw invalidInput('`sharing.execution` must be off, ask or allow.');
    return this.change((settings) => {
      if (raw.enabled !== undefined) settings.enabled = raw.enabled as boolean;
      if (raw.name !== undefined) settings.name = (raw.name as string).trim();
      settings.sharing = normaliseSharing({ ...settings.sharing, ...sharing });
      return structuredClone(settings);
    });
  }

  addPeer(input: unknown): MeshPeerSettings {
    const raw = record(input);
    const peer: MeshPeerSettings = { id: randomUUID(), url: address(raw.url), apiKey: key(raw.apiKey), enabled: true };
    return this.change((settings) => {
      if (settings.peers.some((p) => p.url === peer.url)) throw invalidInput(`${peer.url} is already on the list.`);
      settings.peers.push(peer);
      return peer;
    });
  }

  updatePeer(id: string, patch: unknown): MeshPeerSettings {
    const raw = record(patch);
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw invalidInput('`enabled` must be true or false.');
    return this.change((settings) => {
      const peer = settings.peers.find((p) => p.id === id);
      if (!peer) throw notFoundError('No such connection.');
      if (raw.url !== undefined) peer.url = address(raw.url);
      if (raw.apiKey !== undefined) peer.apiKey = key(raw.apiKey);
      if (raw.enabled !== undefined) peer.enabled = raw.enabled as boolean;
      return { ...peer };
    });
  }

  /** Remember who answered at a peer's address. */
  recordPeerNode(id: string, node: { id: string; name: string }): void {
    const known = this.read().peers.find((p) => p.id === id);
    if (!known || (known.nodeId === node.id && known.nodeName === node.name)) return;
    this.change((settings) => {
      const peer = settings.peers.find((p) => p.id === id);
      if (peer) Object.assign(peer, { nodeId: node.id, nodeName: node.name });
    });
  }

  removePeer(id: string): MeshPeerSettings {
    return this.change((settings) => {
      const at = settings.peers.findIndex((p) => p.id === id);
      if (at < 0) throw notFoundError('No such connection.');
      return settings.peers.splice(at, 1)[0];
    });
  }

  /** Settle what one node may do; `execution: null` goes back to the general setting. */
  updateNode(id: string, patch: unknown): void {
    const raw = record(patch);
    if (!/^[0-9a-f]{32}$/.test(id)) throw invalidInput('That is not a node id.');
    if (raw.execution !== undefined && raw.execution !== null && !isMode(raw.execution)) throw invalidInput('`execution` must be off, ask, allow or null.');
    if (raw.blocked !== undefined && typeof raw.blocked !== 'boolean') throw invalidInput('`blocked` must be true or false.');
    this.change((settings) => {
      const node = settings.nodes[id] ?? {};
      if (typeof raw.name === 'string') node.name = raw.name.slice(0, 80);
      if (raw.execution === null) delete node.execution;
      else if (raw.execution !== undefined) node.execution = raw.execution as MeshExecutionMode;
      if (raw.blocked === false) delete node.blocked;
      else if (raw.blocked) node.blocked = true;
      if (node.execution === undefined && !node.blocked) delete settings.nodes[id];
      else settings.nodes[id] = node;
    });
  }
}
