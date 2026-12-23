import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { KnowledgeBase, type KnowledgeStore, type MeshHardware, type Project, RoundRobinHardwareQueue } from '@syndatis-agent/core/services';
import { vi } from 'vitest';

import { MeshService, type MeshServiceOptions } from '../../../../src/services/mesh/MeshService.js';
import { MeshSettingsStore } from '../../../../src/services/mesh/settings.js';

// Core's own fake, by a path the type checker does not follow: it lies outside this package.
const fake = new URL('../../../../../core/test/unit/knowledgeStoreFake.ts', import.meta.url).href;
const { InMemoryKnowledgeStore } = await import(fake) as { InMemoryKnowledgeStore: new () => KnowledgeStore };
export const memoryKnowledgeBase = () => new KnowledgeBase(new InMemoryKnowledgeStore());

export const HARDWARE: MeshHardware = {
  measuredAt: '2026-12-22T10:00:00.000Z', platform: 'linux x64', cpus: [{ model: 'Test CPU', threads: 8 }], gpus: [{ name: 'Test GPU', vramBytes: 24 * 2 ** 30 }],
  npus: [], memory: { totalBytes: 64 * 2 ** 30, availableBytes: 32 * 2 ** 30 }, disks: [{ totalBytes: 2 ** 40, freeBytes: 2 ** 39 }],
  usage: {
    '6h': { cpu: 0.5, queues: { gpu: 0.25 }, hoursMeasured: 6 }, '24h': { cpu: 0.4, queues: { gpu: 0.2 }, hoursMeasured: 24 },
    '7d': { cpu: 0.3, queues: { gpu: 0.1 }, hoursMeasured: 100 },
  },
  queues: {},
};

export interface Instance {
  name: string;
  key: string;
  keys: string[];
  url: string;
  mesh: MeshService;
  queue: RoundRobinHardwareQueue;
  kb: KnowledgeBase;
  projects: Project[];
  authorize: ReturnType<typeof vi.fn>;
  stop: () => Promise<void>;
  /** A new process on the same port and settings. */
  restart: () => Promise<void>;
}

const running: Instance[] = [];

export async function instance(name: string): Promise<Instance> {
  const directory = mkdtempSync(join(tmpdir(), 'syndatis-mesh-'));
  const keys = [`key-of-${name}-0123456789abcdef`];
  const projects: Project[] = [];
  const out = { name, key: keys[0], keys, projects } as Instance;
  out.queue = new RoundRobinHardwareQueue();
  out.kb = memoryKnowledgeBase();
  out.authorize = vi.fn(async () => ({ allowed: true }));
  let server: Server;
  const up = async (port = 0) => {
    const settings = new MeshSettingsStore(join(directory, 'mesh.json'));
    settings.update({ name });
    const options: MeshServiceOptions = {
      version: '1.0.0', settings, directory, usageFile: join(directory, 'usage.json'), apiKeys: async () => out.keys, queue: () => out.queue,
      permissions: { authorize: out.authorize as never }, open: async () => ({ kb: out.kb }), projects: () => out.projects, hardware: async () => HARDWARE,
      workingDirectories: async () => ['/devel/work/engine'],
    };
    out.mesh = new MeshService(options);
    server = createServer((_req, res) => res.writeHead(404).end());
    out.mesh.attach(server);
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    out.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await out.mesh.start();
  };
  const down = async () => {
    await out.mesh.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  out.stop = async () => { await down(); rmSync(directory, { recursive: true, force: true }); };
  out.restart = async () => { const port = Number(new URL(out.url).port); await down(); await up(port); };
  await up();
  running.push(out);
  return out;
}

export async function stopAll(): Promise<void> {
  for (const one of running.splice(0)) await one.stop();
}

export const connect = (from: Instance, to: Instance) => from.mesh.addPeer({ url: to.url, apiKey: to.key });
export const names = (one: Instance) => one.mesh.nodes().map((node) => node.name).sort();
export const sees = (one: Instance, ...expected: string[]) =>
  vi.waitFor(() => { if (names(one).join() !== [...expected].sort().join()) throw new Error(`${one.name} sees ${names(one).join() || 'nobody'}`); }, { timeout: 8_000, interval: 20 });
