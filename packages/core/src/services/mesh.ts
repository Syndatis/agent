/**
 * The mesh: Syndatis Agent instances connected to one another. The links,
 * routing and jobs live on the server; core defines what a tool may ask of
 * them, and the server registers the implementation at startup. Without one
 * (the CLI, tests) the tools say the mesh is unavailable.
 */

/** How a node answers a request to run a command: never, after its user allows it, or at once. */
export type MeshExecutionMode = 'off' | 'ask' | 'allow';

export interface MeshCpu {
  model: string;
  threads: number;
}

export interface MeshGpu {
  name: string;
  /** Memory of its own; absent when it could not be read. */
  vramBytes?: number;
  vramUsedBytes?: number;
  /** System memory it may also use (an integrated GPU). */
  sharedBytes?: number;
}

export interface MeshDisk {
  totalBytes: number;
  freeBytes: number;
}

/** Averages over one window, 0–1. A resource nobody queued for reads 0. */
export interface MeshUsageWindow {
  cpu: number;
  queues: Record<string, number>;
  /** Hours of the window the instance was up and measuring. */
  hoursMeasured: number;
}

export interface MeshHardware {
  measuredAt: string;
  platform: string;
  cpus: MeshCpu[];
  gpus: MeshGpu[];
  npus: string[];
  memory: { totalBytes: number; availableBytes: number };
  disks: MeshDisk[];
  usage: { '6h': MeshUsageWindow; '24h': MeshUsageWindow; '7d': MeshUsageWindow };
  /** Who holds and who waits for each queue now, as counts. */
  queues: Record<string, { capacity: number; inUse: number; waiting: number }>;
}

export interface MeshOffer {
  knowledge: boolean;
  execution: MeshExecutionMode;
  /** Hardware queues a remote command may ask for. */
  resources: string[];
}

export interface MeshNode {
  id: string;
  name: string;
  version: string;
  /** Links between here and there; 1 is a direct connection. */
  hops: number;
  /** The neighbour requests to it go through, when it is not direct. */
  via?: string;
  offers: MeshOffer;
  /** Absent when the instance does not share it. */
  hardware?: MeshHardware;
}

export interface MeshArticle {
  /** Its id on the instance that sent it. */
  id: string;
  type: string;
  topic: string;
  title: string;
  content: string;
  evidence?: string;
  confidence: string;
  tags: string[];
  updatedAt: string;
  relevance?: number;
}

export interface MeshKnowledgeCatalog {
  topics: Array<{ type: string; topic: string; count: number }>;
  projects: Array<{ id: string; name: string; count: number }>;
}

/** What to fetch: exactly one of these names it. */
export interface MeshKnowledgeSelector {
  topic?: string;
  project?: string;
  question?: string;
  limit?: number;
}

export interface MeshKnowledgeImport {
  instance: string;
  received: number;
  added: Array<{ id: string; title: string }>;
  /** Already on file here: fetched before, or a claim that says the same. */
  duplicates: Array<{ title: string; duplicateOf?: string }>;
  refused: Array<{ title: string; reason: string }>;
  /** Left out by the sender because local details could not be removed. */
  withheld: number;
  /** Matching articles beyond the limit. */
  omitted: number;
}

export type MeshJobStatus =
  | 'awaiting-approval' | 'queued' | 'running'
  | 'done' | 'failed' | 'cancelled' | 'denied' | 'interrupted';

export const MESH_JOB_FINAL: ReadonlySet<MeshJobStatus> = new Set(['done', 'failed', 'cancelled', 'denied', 'interrupted']);

export interface MeshJobRequest {
  command: string;
  label?: string;
  /** Hardware queues to hold while it runs. */
  resources?: Array<{ resource: string; slots?: number }>;
  /** Text files written into the job's folder before it starts, by relative path. */
  files?: Record<string, string>;
  timeoutSeconds?: number;
}

export interface MeshJob {
  id: string;
  from: { id: string; name: string };
  command: string;
  label?: string;
  resources: Array<{ resource: string; slots: number }>;
  status: MeshJobStatus;
  /** Why it is in this state, when there is more to say. */
  note?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  signal?: string;
  outputBytes: number;
}

export interface MeshJobView {
  instance: string;
  job: MeshJob;
  /** Its output from `offset` on; without an offset, the end of it. */
  output: string;
  offset: number;
  nextOffset: number;
}

export interface MeshProvider {
  /** Whether any peer is configured or connected: the tools are left out of a chat otherwise. */
  active(): boolean;
  self(): { id: string; name: string };
  nodes(): MeshNode[];
  catalog(instance: string): Promise<MeshKnowledgeCatalog>;
  /** Ask one instance, or every one that shares knowledge. Nothing is stored. */
  queryKnowledge(input: { question: string; instance?: string; topic?: string; limit?: number }): Promise<Array<{ instance: string; articles: MeshArticle[]; error?: string }>>;
  /** Fetch articles and file them here. */
  fetchKnowledge(instance: string, selector: MeshKnowledgeSelector, target: { scope: 'global' | 'project'; projectId?: string; taskId?: string }): Promise<MeshKnowledgeImport>;
  startJob(instance: string, request: MeshJobRequest): Promise<MeshJobView>;
  /** The job as it is, after waiting up to `waitSeconds` for it to finish. */
  job(instance: string, jobId: string, options?: { waitSeconds?: number; offset?: number; signal?: AbortSignal }): Promise<MeshJobView>;
  cancelJob(instance: string, jobId: string): Promise<MeshJobView>;
}

let provider: MeshProvider | undefined;

export function setMeshProvider(next: MeshProvider | undefined): void {
  provider = next;
}

export function getMeshProvider(): MeshProvider | undefined {
  return provider;
}
