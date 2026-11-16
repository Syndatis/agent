/**
 * Wire shapes for the routes the shared client does not carry: deliverables,
 * artifacts, disk space, completions, project files, workflow history and the
 * system routes. Mirrors `packages/desktop/src/lib/api.ts`.
 */

export interface DeliverableEntry {
  /** Path inside the deliverables folder, `/`-separated. */
  path: string;
  size: number;
  modified: string;
  /** Server path of its link; the link itself needs no credential. */
  href: string;
  url?: string;
}

export interface DeliverablesList {
  folder: string;
  folderHref: string;
  entries: DeliverableEntry[];
  truncated?: boolean;
}

export interface RecentDeliverable extends DeliverableEntry {
  /** A folder at the top of a deliverables folder (a page with its assets), linked as a whole. */
  isDir: boolean;
  directory: string;
  projectId: string;
  sessionId: string;
}

export interface RecentDeliverables {
  folders: Array<{ directory: string; projectId: string; sessionId: string; count: number; folderHref: string }>;
  entries: RecentDeliverable[];
  truncated?: boolean;
  total?: number;
}

export type ArtifactScope = 'task' | 'project' | 'global';

export interface ArtifactSummary {
  /** `global:<slug>`, `project:<projectId>:<slug>` or `task:<projectId>:<taskSlug>:<slug>`. */
  id: string;
  name: string;
  scope: ArtifactScope;
  projectId?: string;
  taskId?: string;
  description?: string;
  entry?: string;
  createdAt: string;
  updatedAt: string;
  fileCount: number;
  size: number;
  modified: string;
  /** Where it is kept on the server's disk. */
  path: string;
  /** Server path of its display link; the link itself needs no credential. */
  href: string;
  url?: string;
}

export interface ArtifactList {
  artifacts: ArtifactSummary[];
  truncated?: boolean;
  total?: number;
}

/** What a disk cleanup may remove (core `services/disk-space.ts`). */
export type ReclaimKind = 'build-trees' | 'scratch-logs' | 'work-artifacts';

export const RECLAIM_KINDS: ReadonlyArray<{ kind: ReclaimKind; label: string }> = [
  { kind: 'build-trees', label: 'Build trees git ignores' },
  { kind: 'scratch-logs', label: 'Scratch and log folders' },
  { kind: 'work-artifacts', label: 'Working-directory artifacts' },
];

/** `~/.synagent/disk.json`: when a disk counts as low, and what its cleanup may remove. */
export interface DiskConfig {
  enabled: boolean;
  thresholdPercent: number;
  checkMinutes: number;
  paths: string[];
  workingDirectories: boolean;
  kinds: ReclaimKind[];
  minAgeMinutes: number;
  cooldownMinutes: number;
  connectionId?: string;
}

export interface DiskReading {
  device: string;
  mount: string;
  paths: string[];
  totalBytes: number;
  freeBytes: number;
  freePercent: number;
  low: boolean;
}

export interface DiskCleanupRecord {
  device: string;
  mount: string;
  trigger: 'auto' | 'manual';
  startedAt: string;
  sessionId?: string;
  error?: string;
  /** The run's session status; 'gone' once the server unloaded it, 'not started' when it never ran. */
  status: string;
}

export interface DiskStatus {
  enabled: boolean;
  checkedAt?: string;
  config: DiskConfig;
  disks: DiskReading[];
  cleanups: DiskCleanupRecord[];
  error?: string;
}

/** A top-level session that finished (`/api/session-completions`). */
export interface CompletionNotice {
  id: string;
  title: string;
  kind: string;
  finishedAt: string;
  error: boolean;
  parentSessionId?: string;
  maintenance?: boolean;
}

export interface ProjectFileEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size?: number;
}

export interface ProjectListResult {
  path: string;
  parent: string;
  entries: ProjectFileEntry[];
}

export type ProjectReadResult =
  | { kind: 'text'; content: string; language: string }
  | { kind: 'image'; mime: string; dataUrl: string }
  | { kind: 'unsupported'; reason: 'binary' | 'too-large'; size: number };

/** A persisted workflow run (`/api/workflow-history/sessions`). */
export interface RecentWorkflowSummary {
  executionId: string;
  workflowPath: string;
  status: 'running' | 'paused' | 'completed' | 'error' | 'interrupted';
  title?: string | null;
  currentState?: string | null;
  startTime: string;
  updatedAt?: string | null;
  summary?: string;
  projectId?: string | null;
  taskId?: string | null;
  parentSessionId?: string | null;
}

export interface ServerHealth {
  status: string;
  bootId?: string;
  pid?: number;
  startedAt?: string;
}

export interface ServerRestart {
  bootId: string;
  scheduledAt: string;
  method: string;
}
