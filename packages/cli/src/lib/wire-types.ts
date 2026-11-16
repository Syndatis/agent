/**
 * Shapes of the server answers the terminal reads that `@syndatis-agent/api-client`
 * does not type yet: TODO snapshots, deliverables, artifacts, disk, the
 * hardware queue, MCP servers and the restart endpoints. They mirror what
 * `packages/desktop/src/lib/api.ts` reads from the same routes.
 */
import type { TodoDerived, TodoElement, TodoNote } from '@syndatis-agent/core/services/todo/types';

export type { TodoElement, TodoNote };

// ---- TODO ----

export type TodoStatus = TodoElement['status'];
export type TodoFlags = Partial<TodoDerived>;
export type TodoScopeKind = 'session' | 'task' | 'project';

/** One of the lists a session can look at, as the server names it. */
export interface TodoScopeEntry {
  scope: TodoScopeKind;
  list: string;
  name?: string;
  rev: number;
  open: number;
  total: number;
}

export interface TodoSnapshot {
  list: string;
  scope: TodoScopeKind;
  ownerId: string;
  rev: number;
  counts: { total: number; open: number; finished: number; blocked: number };
  elements: TodoElement[];
  derived: Record<string, TodoFlags>;
  /** A delegate's assignment element; `null` or absent otherwise. */
  focus?: string | null;
  scopes?: TodoScopeEntry[];
  legacyTasks?: { path: string; entries?: number };
}

export interface TodoInvalidation {
  list: string;
  rev: number;
}

// ---- deliverables and artifacts ----

export interface DeliverableEntry {
  path: string;
  size: number;
  modified: string;
  href: string;
  url: string;
}

export interface DeliverablesList {
  folder: string;
  folderHref: string;
  folderUrl: string;
  entries: DeliverableEntry[];
  truncated?: boolean;
}

export interface RecentDeliverable extends DeliverableEntry {
  isDir: boolean;
  directory: string;
  projectId: string;
  sessionId: string;
}

export interface RecentDeliverables {
  folders: Array<{ directory: string; projectId: string; sessionId: string; count: number; folderHref: string; folderUrl: string }>;
  entries: RecentDeliverable[];
  truncated?: boolean;
  total?: number;
}

export type ArtifactScope = 'task' | 'project' | 'global';

export interface ArtifactSummary {
  id: string;
  name: string;
  scope: ArtifactScope;
  projectId?: string | null;
  taskId?: string | null;
  description?: string;
  entry?: string;
  createdAt: string;
  updatedAt: string;
  fileCount: number;
  size: number;
  modified: string;
  path: string;
  href: string;
  url: string;
}

export interface ArtifactList {
  artifacts: ArtifactSummary[];
  truncated?: boolean;
  total?: number;
}

export interface ArtifactFiles {
  id: string;
  name: string;
  href: string;
  url: string;
  files: Array<{ path: string; size: number; modified: string; href: string; url: string }>;
  truncated?: boolean;
}

// ---- disk space ----

export type ReclaimKind = 'build-trees' | 'scratch-logs' | 'work-artifacts';
export const RECLAIM_KINDS: readonly ReclaimKind[] = ['build-trees', 'scratch-logs', 'work-artifacts'];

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

export type DiskConfigPatch = Partial<Omit<DiskConfig, 'connectionId'>> & { connectionId?: string | null };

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
  status?: string;
}

export interface DiskStatus {
  enabled: boolean;
  checkedAt?: string;
  config: DiskConfig;
  disks: DiskReading[];
  cleanups: DiskCleanupRecord[];
  error?: string;
}

// ---- server ----

export interface ServerHealth {
  status: string;
  pid?: number;
  bootId?: string;
  startedAt?: string;
  uptimeSeconds?: number;
  version?: string;
  host?: string;
  port?: number;
  managed?: boolean;
  todos?: Record<string, unknown>;
}

export interface RestartStatus {
  bootId: string;
  startedAt?: string;
  pending: boolean;
}

export interface RestartTicket {
  bootId: string;
  scheduledAt: string;
  method: string;
}

export interface HardwareHolder {
  id: string;
  resource: string;
  sessionId: string;
  slots: number;
  label?: string;
  acquiredAt: string;
  title?: string;
  heldMs: number;
}

export interface HardwareWaiter {
  sessionId: string;
  resource: string;
  slots: number;
  label?: string;
  /** 1-based place in the grant order for this resource. */
  position: number;
  waitingMs: number;
  title?: string;
}

export interface HardwareQueueStatus {
  resource: string;
  capacity: number;
  inUse: number;
  holders: HardwareHolder[];
  waiters: HardwareWaiter[];
}

// ---- connections ----

/** The default native connection: chosen (`id`), used (`effectiveId`), and why. */
export interface NativeDefault {
  id: string | null;
  effectiveId: string | null;
  source: 'native' | 'starred' | 'environment' | 'first-active' | 'none';
}

// ---- workflow runs ----

export interface RecentWorkflowSummary {
  executionId: string;
  workflowPath: string;
  status: string;
  title?: string | null;
  currentState?: string | null;
  startTime: string;
  updatedAt?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  parentSessionId?: string | null;
}
