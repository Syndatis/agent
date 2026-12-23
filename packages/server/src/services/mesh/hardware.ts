/** What this machine has and how busy it has been, as told to the other instances. No path, mount or host name is in it. */
import { readdir, readFile } from 'node:fs/promises';
import * as os from 'node:os';
import { join } from 'node:path';

import { runCommand } from '@syndatis-agent/core/lib/run-command';
import {
  FileService, type HardwareQueueStatus, JsonFileStore, loadDiskConfig, measureDisks, type MeshDisk, type MeshGpu, type MeshHardware,
  type MeshUsageWindow, storageRoots,
} from '@syndatis-agent/core/services';

const SAMPLE_MS = 15_000;
const BUCKET_MS = 5 * 60_000;
const KEEP_MS = 7 * 24 * 60 * 60_000;
const WINDOWS = { '6h': 6, '24h': 24, '7d': 7 * 24 } as const;
const NAMES_TTL_MS = 60 * 60_000;

/** Five minutes of samples: sums, and how many. */
interface Bucket {
  t: number;
  n: number;
  cpu: number;
  queues: Record<string, number>;
}

export function usageFile(): string {
  return process.env.SYNDATIS_HARDWARE_USAGE_FILE || join(FileService.getSynagentDir(), 'hardware-usage.json');
}

function readBuckets(value: unknown): Bucket[] {
  const raw = (value as { buckets?: unknown } | undefined)?.buckets;
  if (!Array.isArray(raw)) return [];
  return raw.filter((b): b is Bucket => !!b && typeof b === 'object' && Number.isFinite((b as Bucket).t) && (b as Bucket).n > 0
    && Number.isFinite((b as Bucket).cpu) && !!(b as Bucket).queues && typeof (b as Bucket).queues === 'object');
}

export interface UsageRecorderOptions {
  file?: string;
  queues: () => HardwareQueueStatus[];
  /** Cumulative processor time since boot. */
  cpuTimes?: () => { busy: number; total: number };
  now?: () => number;
}

function cpuTimes(): { busy: number; total: number } {
  let busy = 0;
  let total = 0;
  for (const { times } of os.cpus()) {
    const sum = times.user + times.nice + times.sys + times.idle + times.irq;
    total += sum;
    busy += sum - times.idle;
  }
  return { busy, total };
}

/** Samples CPU load and queue occupation and keeps a week of five-minute sums, across restarts. */
export class UsageRecorder {
  private readonly store: JsonFileStore<{ buckets: Bucket[] }>;
  private readonly times: () => { busy: number; total: number };
  private readonly now: () => number;
  private buckets: Bucket[];
  private last: { busy: number; total: number };
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly options: UsageRecorderOptions) {
    this.store = new JsonFileStore(options.file ?? usageFile(), {
      normalise: (raw) => ({ buckets: readBuckets(raw) }), clone: (data) => structuredClone(data), action: 'recording hardware usage',
    });
    this.times = options.cpuTimes ?? cpuTimes;
    this.now = options.now ?? Date.now;
    this.buckets = this.store.read().buckets;
    this.last = this.times();
  }

  start(): void {
    this.timer ??= setInterval(() => this.sample(), SAMPLE_MS);
    this.timer.unref();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.save();
  }

  sample(): void {
    const times = this.times();
    const total = times.total - this.last.total;
    const cpu = total > 0 ? Math.min(1, Math.max(0, (times.busy - this.last.busy) / total)) : 0;
    this.last = times;
    const t = Math.floor(this.now() / BUCKET_MS) * BUCKET_MS;
    let bucket = this.buckets.at(-1);
    if (!bucket || bucket.t !== t) {
      const finished = bucket !== undefined;
      bucket = { t, n: 0, cpu: 0, queues: {} };
      this.buckets = [...this.buckets.filter((b) => b.t > t - KEEP_MS && b.t < t), bucket];
      if (finished) this.save();
    }
    bucket.n += 1;
    bucket.cpu += cpu;
    for (const queue of this.options.queues()) {
      bucket.queues[queue.resource] = (bucket.queues[queue.resource] ?? 0) + Math.min(1, queue.inUse / Math.max(1, queue.capacity));
    }
  }

  averages(): MeshHardware['usage'] {
    const window = (hours: number): MeshUsageWindow => {
      const from = this.now() - hours * 60 * 60_000;
      const inside = this.buckets.filter((b) => b.t + BUCKET_MS > from && b.n > 0);
      const samples = inside.reduce((sum, b) => sum + b.n, 0);
      const names = new Set(['gpu', ...inside.flatMap((b) => Object.keys(b.queues))]);
      const mean = (sum: number) => (samples ? Math.round(sum / samples * 1_000) / 1_000 : 0);
      return {
        cpu: mean(inside.reduce((sum, b) => sum + b.cpu, 0)),
        queues: Object.fromEntries([...names].sort().map((name) => [name, mean(inside.reduce((sum, b) => sum + (b.queues[name] ?? 0), 0))])),
        hoursMeasured: Math.round(Math.min(hours, samples * SAMPLE_MS / 3_600_000) * 100) / 100,
      };
    };
    return { '6h': window(WINDOWS['6h']), '24h': window(WINDOWS['24h']), '7d': window(WINDOWS['7d']) };
  }

  private save(): void {
    try {
      this.store.write({ buckets: this.buckets });
    } catch (error) {
      console.warn('[mesh] could not save hardware usage:', error instanceof Error ? error.message : error);
    }
  }
}

// ---- what the machine has ----

const readNumber = async (file: string): Promise<number | undefined> => {
  const value = Number((await readFile(file, 'utf8').catch(() => '')).trim());
  return Number.isFinite(value) && value > 0 ? value : undefined;
};

async function output(command: string, args: string[]): Promise<string> {
  const result = await runCommand({ command, args, timeoutMs: 8_000 });
  return result.exitCode === 0 ? result.stdout.text : '';
}

/** PCI address to device name, from `lspci -mm -D`. */
export function parseLspci(text: string): Map<string, { kind: string; name: string }> {
  const devices = new Map<string, { kind: string; name: string }>();
  for (const line of text.split('\n')) {
    const address = line.split(' ', 1)[0];
    const [kind, vendor, device] = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    if (!address || !device) continue;
    const maker = /\[([^\]]+)\]\s*$/.exec(vendor)?.[1] ?? vendor.replace(/,? (Corporation|Inc\.?|Co\.?,? Ltd\.?)$/i, '');
    const model = /\[([^\]]+)\]\s*$/.exec(device)?.[1] ?? device;
    devices.set(address, { kind, name: `${maker} ${model}` });
  }
  return devices;
}

export function parseNvidiaSmi(text: string): MeshGpu[] {
  return text.split('\n').flatMap((line) => {
    const [name, total, used] = line.split(',').map((part) => part.trim());
    const bytes = (mib: string | undefined) => (Number.isFinite(Number(mib)) && mib ? Number(mib) * 2 ** 20 : undefined);
    return name && total ? [{ name, vramBytes: bytes(total), vramUsedBytes: bytes(used) }] : [];
  });
}

let pci: { at: number; devices: Promise<Map<string, { kind: string; name: string }>> } | undefined;
function pciDevices(): Promise<Map<string, { kind: string; name: string }>> {
  if (!pci || Date.now() - pci.at > NAMES_TTL_MS) pci = { at: Date.now(), devices: output('lspci', ['-mm', '-D']).then(parseLspci) };
  return pci.devices;
}

async function linuxGpus(): Promise<MeshGpu[]> {
  const nvidia = parseNvidiaSmi(await output('nvidia-smi', ['--query-gpu=name,memory.total,memory.used', '--format=csv,noheader,nounits']));
  const cards = (await readdir('/sys/class/drm').catch(() => [])).filter((name) => /^card\d+$/.test(name)).sort();
  const others = await Promise.all(cards.map(async (card): Promise<MeshGpu | undefined> => {
    const device = `/sys/class/drm/${card}/device`;
    const vendor = (await readFile(`${device}/vendor`, 'utf8').catch(() => '')).trim();
    if (!vendor || (vendor === '0x10de' && nvidia.length)) return undefined;
    const address = /PCI_SLOT_NAME=(\S+)/.exec(await readFile(`${device}/uevent`, 'utf8').catch(() => ''))?.[1];
    const [vram, used, shared] = await Promise.all(['vram_total', 'vram_used', 'gtt_total'].map((name) => readNumber(`${device}/mem_info_${name}`)));
    const maker = { '0x1002': 'AMD', '0x8086': 'Intel', '0x10de': 'NVIDIA' }[vendor];
    // A display adapter of a virtual machine or a BMC is no accelerator.
    if (!maker) return undefined;
    return {
      name: (address && (await pciDevices()).get(address)?.name) || `${maker} GPU`,
      ...(vram ? { vramBytes: vram } : {}), ...(used ? { vramUsedBytes: used } : {}), ...(shared ? { sharedBytes: shared } : {}),
    };
  }));
  return [...nvidia, ...others.filter((gpu): gpu is MeshGpu => !!gpu)];
}

async function linuxNpus(): Promise<string[]> {
  const nodes = (await readdir('/sys/class/accel').catch(() => [])).filter((name) => /^accel\d+$/.test(name)).sort();
  return Promise.all(nodes.map(async (node) => {
    const address = /PCI_SLOT_NAME=(\S+)/.exec(await readFile(`/sys/class/accel/${node}/device/uevent`, 'utf8').catch(() => ''))?.[1];
    return (address && (await pciDevices()).get(address)?.name) || 'NPU';
  }));
}

let slowGpus: { at: number; gpus: Promise<MeshGpu[]> } | undefined;
/** Names from tools that take seconds, asked once an hour. */
function gpusFromTool(): Promise<MeshGpu[]> {
  if (slowGpus && Date.now() - slowGpus.at < NAMES_TTL_MS) return slowGpus.gpus;
  const read = async (): Promise<MeshGpu[]> => {
    if (process.platform === 'darwin') {
      const text = await output('system_profiler', ['SPDisplaysDataType', '-json']);
      const cards = (JSON.parse(text || '{}') as { SPDisplaysDataType?: Array<{ sppci_model?: string; _name?: string }> }).SPDisplaysDataType ?? [];
      return cards.map((card) => ({ name: card.sppci_model ?? card._name ?? 'GPU', sharedBytes: os.totalmem() }));
    }
    const nvidia = parseNvidiaSmi(await output('nvidia-smi', ['--query-gpu=name,memory.total,memory.used', '--format=csv,noheader,nounits']));
    const names = await output('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController).Name']);
    return [...nvidia, ...names.split(/\r?\n/).map((name) => name.trim()).filter((name) => name && !(nvidia.length && /nvidia/i.test(name))).map((name) => ({ name }))];
  };
  slowGpus = { at: Date.now(), gpus: read().catch(() => []) };
  return slowGpus.gpus;
}

async function disks(): Promise<MeshDisk[]> {
  const measured = await measureDisks(await storageRoots(await loadDiskConfig())).catch(() => []);
  return measured.map(({ totalBytes, freeBytes }) => ({ totalBytes, freeBytes }));
}

async function availableMemory(): Promise<number> {
  const kib = /^MemAvailable:\s+(\d+)/m.exec(await readFile('/proc/meminfo', 'utf8').catch(() => ''))?.[1];
  return kib ? Number(kib) * 1024 : os.freemem();
}

export async function readHardware(usage: UsageRecorder, queues: HardwareQueueStatus[]): Promise<MeshHardware> {
  const cpus = new Map<string, number>();
  for (const { model } of os.cpus()) cpus.set(model.trim(), (cpus.get(model.trim()) ?? 0) + 1);
  const linux = process.platform === 'linux';
  const [gpus, npus, diskList, availableBytes] = await Promise.all([linux ? linuxGpus() : gpusFromTool(), linux ? linuxNpus() : [], disks(), availableMemory()]);
  return {
    measuredAt: new Date().toISOString(),
    platform: `${os.platform()} ${os.arch()}`,
    cpus: [...cpus].map(([model, threads]) => ({ model: model || 'CPU', threads })),
    gpus, npus,
    memory: { totalBytes: os.totalmem(), availableBytes },
    disks: diskList,
    usage: usage.averages(),
    queues: Object.fromEntries(queues.map((q) => [q.resource, { capacity: q.capacity, inUse: q.inUse, waiting: q.waiters.length }])),
  };
}
