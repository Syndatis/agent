import type {
  AgentAuthStatus,
  CodingSessionParams,
  ExecutionSettings,
  SessionEvent,
  WorkspaceActivity,
  WorkStatusFields,
} from '@syndatis-agent/session-view';
export type {
  CompletionNotice,
  SessionAttachment,
  SessionEvent,
  SessionMessage,
  SessionSnapshot,
  SessionStatus,
  SessionType,
  TodoActor,
  TodoElement,
  TodoFlags,
  TodoInvalidation,
  TodoLegacyTasks,
  TodoNote,
  TodoPrerequisite,
  TodoScopeEntry,
  TodoScopeKind,
  TodoSnapshot,
  TodoStatus,
} from '@syndatis-agent/session-view';

export interface ConnectionConfig {
  id: string;
  name: string;
  provider: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeout?: number;
  /** Quiet-stream timeout of the stall watchdog, in ms; the first-token allowance scales from it. */
  stallTimeout?: number;
  contextWindow?: number;
  maxCompletionTokens?: number;
  maxParallel?: number;
  /** OpenAI-family providers: Chat Completions (`chat`, the default) or the Responses API. */
  wireApi?: 'chat' | 'responses';
  /** `false`: deactivated (out of credit, say) — kept, but nothing new runs on it. Absent means active. */
  active?: boolean;
  /** The text connection that answers while this one cannot. */
  fallbackConnectionId?: string;
  metadata?: Record<string, unknown>;
}

export interface PersonaConfig {
  id: string;
  name: string;
  description?: string;
  mcpServers?: string[];
  nativePlugins?: string[];
  allowedNativeTools?: string[];
  allowedSubagents?: string[];
  workflows?: Array<{ workflowId: string; pinnedParams?: Record<string, unknown> }>;
  systemPrompt?: string;
  promptFile?: string;
  connectionId?: string;
  provider?: string;
  baseUrl?: string;
  model?: string;
  metadata?: Record<string, unknown>;
}

export interface WorkflowParameter {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'connection' | 'projectDirectory';
  description?: string;
  required?: boolean;
  defaultValue?: unknown;
  multiline?: boolean;
  enum?: (string | number)[];
  label?: string;
  placeholder?: string;
}

export interface StateGraphConfig {
  name: string;
  version?: string;
  description?: string;
  inputParameters?: WorkflowParameter[];
  iterative?: boolean;
  descriptiveModeDefault?: boolean;
  defaultParams?: Record<string, unknown>;
  tags?: string[];
  [key: string]: unknown;
}

export interface McpServerConfig {
  name: string;
  /**
   * `stdio` (default) spawns `command`; `http` (Streamable HTTP) and `sse`
   * connect to `url`. `${VAR}` in `url` and `headers` expands from the
   * server's environment.
   */
  type?: 'stdio' | 'http' | 'sse' | 'streamable-http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  abilities?: Record<string, string[]>;
  capabilities?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

/** A listed model; `reasoning` when the provider's listing says whether it reasons (Mistral). */
export interface ModelId { id: string; reasoning?: boolean }

/** How an MCP server is reached; `streamable-http` is the same as `http`. */
export type McpTransport = 'stdio' | 'http' | 'sse';

/** The transport a stored MCP server config uses. */
export function transportOf(config: Pick<McpServerConfig, 'type'>): McpTransport {
  if (config.type === 'http' || config.type === 'streamable-http') return 'http';
  if (config.type === 'sse') return 'sse';
  return 'stdio';
}

export interface RecentChatSummary {
  sessionId: string;
  modelName?: string;
  systemPrompt?: string;
  title?: string;
  createdAt: string;
  updatedAt?: string;
  /** The DIRECTORY the chat ran in — not its project. */
  projectDirectory?: string;
  /** The project and task it is filed under; absent on rows predating them. */
  projectId?: string;
  taskId?: string;
  /** The session that spawned this one, when it was launched by another. */
  parentSessionId?: string;
  /** A reflection chat: the session it reflects on, titled as it was when the reflection opened. */
  reflectionOf?: { id: string; title: string };
}

/** A stored workflow run, as `GET /api/workflow-history/sessions` lists it. */
export interface RecentWorkflowSummary {
  executionId: string;
  workflowPath: string;
  status: 'running' | 'paused' | 'completed' | 'error' | 'interrupted';
  title?: string | null;
  currentState?: string | null;
  startTime: string;
  updatedAt?: string | null;
  summary?: string;
  /** The project and task it is filed under; absent or null on rows predating them. */
  projectId?: string | null;
  taskId?: string | null;
  /** The session that started it, when another one did. */
  parentSessionId?: string | null;
}

/**
 * A body of work the user named, and the knowledge scope beneath it.
 *
 * A project is NOT a directory: several projects can share a checkout and one
 * project can span several, which is why `projectDirectory` and `projectId`
 * are separate fields everywhere they meet.
 */
export interface Project extends WorkStatusFields {
  id: string;
  name: string;
  description?: string;
  /**
   * Absolute path a chat filed under this project opens in by default (a
   * project is usually tied to one repository). Still not the same as a
   * session's own `projectDirectory`; it is the fallback a scoped chat uses
   * before the global PROJECT_ROOT. Empty/unset means "no default".
   */
  defaultDirectory?: string;
  /** Hidden from the default view; its knowledge stays readable. */
  archived: boolean;
  /** Sessions filed here may message only sessions of this project. */
  restricted?: boolean;
  /** The General project and each project's Default task cannot be removed. */
  builtin: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A subject inside a project that spans more than one session. */
export interface Task extends WorkStatusFields {
  /** `<projectId>:<slug>`, so it is unique across projects and readable in a log. */
  id: string;
  projectId: string;
  name: string;
  description?: string;
  archived: boolean;
  builtin: boolean;
  createdAt: string;
  updatedAt: string;
}

/** What a session is filed under. */
export interface WorkspaceScope {
  projectId: string;
  taskId: string;
}

/** `GET /api/projects` serves each project with its tasks already attached. */
export interface ProjectWithTasks extends Project {
  tasks: Task[];
}

/**
 * The answer to deleting a project or a task. Knowledge filed under the scope
 * is destroyed — that is what scoping it meant — while the sessions are
 * re-filed under `movedTo`, never deleted.
 */
export interface ScopeDeletionResult {
  deleted: { projectIds: string[]; taskIds: string[] };
  knowledgeDeleted: number;
  /** A project's rules; absent when a task was deleted. */
  rulesDeleted?: number;
  artifactsDeleted?: number;
  todosDeleted?: number;
  /** Lists kept whole because a run that can still come back is bound into them. */
  todosKept?: Array<{ list: string; at?: string; neededBy?: string[] }>;
  sessionsReassigned: number;
  movedTo: WorkspaceScope;
  /** How many requests the deletion took, when it was finished by sending it again. */
  attempts?: number;
  /** An earlier attempt ended without its outcome on file, so these counts miss what it removed. */
  countsIncomplete?: boolean;
  /** Finished, but the journal could not be updated: send the same DELETE once more. */
  recordError?: string;
}

export interface ScopeChanges extends WorkStatusFields {
  name?: string;
  description?: string;
  archived?: boolean;
  /** Projects only: sessions filed here may message only sessions of this project. */
  restricted?: boolean;
}

export interface WorkflowRegistryEntry<W = StateGraphConfig> {
  id: string;
  config: W;
}

export interface NativePluginManifest {
  name: string;
  version?: string;
  description?: string;
  abilities: string[];
  tools: Array<{ name: string; description?: string }>;
}

export interface ChatWorkflowToolSpec {
  workflowId: string;
  pinnedParams?: Record<string, unknown>;
}

export type ModelProvider =
  | 'openai'
  | 'anthropic'
  | 'mistral'
  | 'gemini'
  | 'openai-compatible';

export type CreateSessionParams =
  | ({ type: 'coding' } & CodingSessionParams)
  | {
      type: 'chat';
      coordinator?: boolean;
      connectionId?: string;
      model?: string;
      effort?: string;
      /** Persona this chat runs as; delegation policy is resolved server-side. */
      personaId?: string;
      /**
       * Let this chat spawn any configured persona (orchestrator included).
       * Subagent access is fail-closed by default; a persona-less chat that is
       * meant to orchestrate must opt in here.
       */
      allowAllSubagents?: boolean;
      systemPrompt?: string;
      title?: string;
      projectDirectory?: string;
      /**
       * The body of work this chat belongs to, and the knowledge scope every
       * tool call in it reads and writes. Distinct from `projectDirectory`,
       * which only says where the work happens. Unknown or omitted ids
       * resolve server-side to General / Default.
       */
      projectId?: string;
      taskId?: string;
      mcpServers?: string[];
      nativePlugins?: string[];
      toolProfile?: 'default' | 'parallel' | 'coding';
      workflows?: ChatWorkflowToolSpec[];
      /**
       * Require a `wfDescription` on every tool call in the chat and its
       * subagents. Server default is on; only ever send `false`.
       */
      descriptiveMode?: boolean;
    }
  | {
      type: 'workflow';
      workflowId?: string;
      workflowPath?: string;
      params?: Record<string, unknown>;
      title?: string;
      connectionId?: string;
      model?: string;
      effort?: string;
      /**
       * The project and task this run is filed under. A workflow run is a
       * session like any other and its knowledge is scoped the same way;
       * omitted, the server files it under General / Default.
       */
      projectId?: string;
      taskId?: string;
      descriptiveMode?: boolean;
      logToFile?: boolean;
      iterative?: boolean;
    };

export const MODEL_LISTING_PROVIDERS: ModelProvider[] = [
  'openai', 'anthropic', 'mistral', 'gemini', 'openai-compatible',
];

/** The text providers. LM Studio, Ollama, OpenRouter and Chutes are `openai-compatible` at a preset base URL. */
export const ALL_PROVIDERS = [
  'openai', 'anthropic', 'mistral', 'gemini', 'openai-compatible',
] as const;

/** A well-known server an `openai-compatible` connection can point at. Mirrors core's `OPENAI_COMPATIBLE_PRESETS`. */
export interface OpenAICompatiblePreset {
  id: string;
  label: string;
  baseUrl: string;
  requiresApiKey: boolean;
}

/** The base URLs the connection forms offer for an `openai-compatible` connection, by server name. */
export const OPENAI_COMPATIBLE_PRESETS: readonly OpenAICompatiblePreset[] = [
  { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', requiresApiKey: false },
  { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', requiresApiKey: false },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', requiresApiKey: true },
  { id: 'chutes', label: 'Chutes', baseUrl: 'https://llm.chutes.ai/v1', requiresApiKey: true },
];

export interface RequestOptions {
  providerApiKey?: string;
}

/**
 * An update to a stored record (core `services/merge-updates.ts`): a key left
 * out keeps its stored value, and a key set to `null` removes the field.
 */
export type RecordUpdates<T> = { [K in keyof T]?: T[K] | null };

/**
 * The record types a {@link SyndatisClient} reads and writes. The defaults
 * are the wire shapes declared here; a client that holds richer definitions
 * of the same JSON (the desktop and the CLI use core's) names those instead.
 */
export interface ClientRecords {
  connection: object;
  persona: object;
  workflow: object;
}

export interface WireRecords {
  connection: ConnectionConfig;
  persona: PersonaConfig;
  workflow: StateGraphConfig;
}

/** `POST /api/sessions`: the login. `sessionCookie` is for clients that cannot read `Set-Cookie`. */
export interface LoginResponse {
  sessionId: string;
  sessionCookie?: string;
}

// ---- connections ----

/** Which input modalities a connection's model accepts, as probed (core `types/connection.ts`). */
export interface ConnectionModalities {
  image?: boolean;
  audio?: boolean;
  /** When the answer was last established (ISO-8601). */
  probedAt?: string;
  source?: 'probe' | 'catalog' | 'manual';
  /** The provider's own words when the answer was "no". */
  detail?: string;
}

/**
 * `POST /api/connections/test`: a model connection is sent a request; a
 * coding-agent connection is asked whether its agent is ready.
 */
export interface ConnectionTestResult {
  success: boolean;
  error?: string;
  response?: string;
  modalities?: ConnectionModalities;
  auth?: AgentAuthStatus;
}

/**
 * The default native connection: what workflows, personas and one-shot
 * requests run on. `id` is the one chosen (null if none); `effectiveId` is
 * the one used, and `source` says why.
 */
export interface NativeDefault {
  id: string | null;
  effectiveId: string | null;
  source: 'native' | 'starred' | 'environment' | 'first-active' | 'none';
}

/**
 * The prefix of the value a connection read gives out in place of its saved
 * API key (`********stored-key:<id>`). Sent back, or left out, it keeps the
 * saved key; it is never a key itself.
 */
export const STORED_KEY_PREFIX = '********stored-key:';

/** Whether `value` is the placeholder a connection read gives out for its saved key. */
export function isStoredKeyPlaceholder(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(STORED_KEY_PREFIX);
}

// ---- MCP servers ----

/**
 * The prefix of the value an MCP server read gives out in place of each saved
 * `env` or `headers` value (`********stored-value:<server>:<env|headers>:<key>`).
 * Sent back, it keeps the saved value; it is never a value itself.
 */
export const STORED_VALUE_PREFIX = '********stored-value:';

/** Whether `value` is the placeholder an MCP server read gives out for a saved env or header value. */
export function isStoredValuePlaceholder(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(STORED_VALUE_PREFIX);
}

/** What a form shows in place of a saved MCP env or header value. */
export const SAVED_VALUE_TEXT = '(saved value, unchanged)';

/**
 * An `env` or `headers` map as a form shows it: each saved value as
 * {@link SAVED_VALUE_TEXT}. `saved` keeps the placeholders by key, for
 * {@link withSavedValues} to put back.
 */
export function showSavedValues(values: Record<string, string> | undefined): {
  shown: Record<string, string>;
  saved: Record<string, string>;
} {
  const shown: Record<string, string> = {};
  const saved: Record<string, string> = {};
  for (const [key, value] of Object.entries(values ?? {})) {
    if (isStoredValuePlaceholder(value)) saved[key] = value;
    shown[key] = isStoredValuePlaceholder(value) ? SAVED_VALUE_TEXT : value;
  }
  return { shown, saved };
}

/**
 * An `env` or `headers` map from a form: a value still reading
 * {@link SAVED_VALUE_TEXT} goes back as the placeholder it stood for, so the
 * saved value is kept. `problems` names each entry that must not be sent:
 * text typed around the saved value (neither the old value nor a new one), or
 * the text under a name that had no saved value. Those stay in `values` as
 * typed, so the form can show them again; a form sends nothing while
 * `problems` has any.
 */
export function withSavedValues(values: Record<string, string>, saved: Record<string, string>): {
  values: Record<string, string>;
  problems: string[];
} {
  const out: Record<string, string> = {};
  const problems: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    const restored = value === SAVED_VALUE_TEXT && Object.hasOwn(saved, key);
    out[key] = restored ? saved[key] : value;
    if (restored) continue;
    if (value === SAVED_VALUE_TEXT) problems.push(`${key} has no saved value: enter its value.`);
    else if (value.includes(SAVED_VALUE_TEXT)) problems.push(`${key}: replace all of "${SAVED_VALUE_TEXT}" with the new value, or leave it as it is.`);
  }
  return { values: out, problems };
}

/** `POST /api/mcp-servers/test` when the server connected; a failure is a 502 carrying the reason. */
export interface McpTestResult {
  ok: boolean;
  toolCount?: number;
  transport?: McpTransport;
}

// ---- agent sessions ----

/** A reflection chat opened on a session, as `GET /:id/reflections` lists it. */
export interface ReflectionSummary {
  id: string;
  title: string;
  status: string;
  updatedAt: string;
  createdAt: string;
}

/** A followup chat opened from a session, as `GET /:id/followups` lists it. */
export interface FollowupSummary {
  id: string;
  title: string;
  status: string;
  updatedAt: string;
  createdAt: string;
}

/** Parameters for `POST /api/agent-sessions/:id/followup`. */
export interface FollowupParams {
  connectionId?: string;
  model?: string;
  effort?: string;
  title?: string;
  /** Ask the previous model to write a handoff note summarizing the work up to date first. */
  handoffNote?: boolean;
}

/**
 * A change of a chat's connection, model or effort (`PATCH /:id/connection`).
 * `null` puts a model or an effort back to its default; a key left out (or
 * an empty string) is unchanged.
 */
export interface ConnectionSwitch {
  model?: string | null;
  effort?: string | null;
  note?: string;
}

export interface ConnectionSwitchResult {
  ok: true;
  connectionId?: string;
  model?: string;
  effort?: string;
  continued: boolean;
}

/** One stored event of a session, with its sequence number. */
export interface StoredSessionEvent {
  seq: number;
  event: SessionEvent;
}

/** `GET /api/agent-sessions/overview`: every project, and the activity of the sessions filed under them. */
export interface WorkspaceOverviewData {
  generatedAt: string;
  projects: ProjectWithTasks[];
  sessions: WorkspaceActivity[];
  historyLimits: { chats: number; workflows: number };
  historyMayBeTruncated: boolean;
}

/** A deletion that stopped part-way; the same DELETE finishes it. */
export interface PendingDeletion {
  kind: 'project' | 'task';
  id: string;
  name: string;
  attempts?: number;
}


// ---- deliverables (files runs publish for the user) ----

export interface DeliverableEntry {
  /** Path inside the deliverables folder, `/`-separated. */
  path: string;
  size: number;
  modified: string;
  /** Server path of its link; the link itself needs no credential. */
  href: string;
  /** The link on the address the server knows itself by. */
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
  /** A folder at the top of a deliverables folder (an HTML page with its assets), linked as a whole. */
  isDir: boolean;
  /** The working directory whose folder holds it, and the project and session it is filed under. */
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

// ---- artifacts (folders runs keep up to date for the user) ----

export type ArtifactScope = 'task' | 'project' | 'global';

export interface ArtifactSummary {
  /** `global:<slug>`, `project:<projectId>:<slug>` or `task:<projectId>:<taskSlug>:<slug>`. */
  id: string;
  name: string;
  scope: ArtifactScope;
  projectId?: string;
  taskId?: string;
  description?: string;
  /** The file it opens with (a page, or a script run in a generated page). */
  entry?: string;
  createdAt: string;
  updatedAt: string;
  fileCount: number;
  size: number;
  /** Its newest change: a file's, or the record's. */
  modified: string;
  /** Where it is kept on the server's disk. */
  path: string;
  /** Server path of its display link; the link itself needs no credential. */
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

// ---- the research map ----

/** One area of the user's research (server `services/research/ResearchMap.ts`). */
export interface AreaSummary {
  id: string;
  name: string;
  description: string;
  /** Its share of the largest area's sessions plus its share of the largest one's topics. */
  score: number;
  topics: number;
  entries: number;
  sessions: number;
  projects: Array<{ id: string; name: string }>;
  topTopics: string[];
  updatedAt: string;
  /** `behind`: enough was filed since that it is worth writing again. */
  note?: { at: string; behind: boolean };
  writingNote: boolean;
}

/** An area with the subgroups inside it. Their fields are absent from a server older than subgroups. */
export interface AreaNode extends AreaSummary {
  subgroups?: AreaSummary[];
  subgroupEdges?: AreaEdge[];
  /** What is in the area but in none of its subgroups. */
  loose?: { topics: number; sessions: number };
  splitting?: boolean;
  splitError?: string;
  canSplit?: boolean;
}

export interface AreaEdge {
  from: string;
  to: string;
  /** How they relate; absent when they only share projects. */
  how?: string;
  overlap: number;
}

export interface ResearchMapView {
  /** `projects`: no model has grouped it yet, so each area is a project. */
  source: 'model' | 'projects';
  generatedAt?: string;
  connection?: string;
  grouping: boolean;
  error?: string;
  knowledge: { available: boolean; error?: string };
  /** Largest first. */
  areas: AreaNode[];
  edges: AreaEdge[];
  unplaced: { topics: number; sessions: number };
}

export interface AreaDetail extends AreaSummary {
  /** The area this is a subgroup of. */
  parent?: { id: string; name: string };
  topicList: Array<{ name: string; entries: number; updatedAt: string }>;
  sessionList: Array<{ id: string; title: string; kind: string; projectId: string; projectName: string; updatedAt: string }>;
  directories: string[];
  related: Array<{ id: string; name: string; how?: string }>;
  noteText?: string;
  noteConnection?: string;
  noteError?: string;
}

// ---- scheduled jobs ----

/** When a job acts (core `services/jobs.ts`). */
export type JobTrigger =
  | { kind: 'at'; at: string }
  | { kind: 'every'; minutes: number }
  | { kind: 'cron'; schedule: string }
  | { kind: 'hook'; minutes: number; command: string; cwd: string; when: JobHookCondition; timeoutSeconds: number };

export type JobHookCondition = 'success' | 'failure' | 'change';

export type JobAction =
  | { kind: 'message'; sessionId: string; prompt: string }
  | { kind: 'chat'; prompt: string; connectionId?: string; projectDirectory?: string };

export interface JobRun {
  at: string;
  outcome: 'fired' | 'skipped' | 'error';
  note?: string;
  sessionId?: string;
}

export interface Job {
  id: string;
  name: string;
  projectId: string;
  taskId: string;
  trigger: JobTrigger;
  action: JobAction;
  repeat: boolean;
  maxRuns?: number;
  status: 'active' | 'paused' | 'finished';
  statusNote?: string;
  createdAt: string;
  createdBy?: string;
  nextAt?: string;
  fireCount: number;
  lastCheck?: { at: string; exitCode: number | null; met: boolean; output: string; error?: string };
  runs: JobRun[];
}

/** What a client sends to create one: the check's folder and time limit have defaults. */
export interface JobInput {
  name: string;
  trigger: Exclude<JobTrigger, { kind: 'hook' }> | { kind: 'hook'; minutes: number; command: string; cwd?: string; when?: JobHookCondition; timeoutSeconds?: number };
  action: JobAction;
  repeat?: boolean;
  maxRuns?: number;
  projectId?: string;
  taskId?: string;
}

export interface JobChanges {
  name?: string;
  prompt?: string;
  status?: 'active' | 'paused';
}

export interface JobList {
  jobs: Job[];
  /** False when another server of this installation fires them, or the schedule is off. */
  running: boolean;
}

// ---- disk space ----

/** What a disk cleanup may remove (core `services/disk-space.ts`). What sessions keep (`.synagent/artifacts` and the rest) is never on the list. */
export type ReclaimKind = 'build-trees' | 'scratch-logs';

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

/** The disk settings to save: only those given; `connectionId: null` means the default connection. */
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

// ---- the mesh: other instances connected to this one (core `services/mesh.ts`) ----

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

export interface MeshPeer {
  id: string;
  url: string;
  enabled: boolean;
  /** `refused`: the key or the address has to be changed; `waiting`: tried again at `nextAttemptAt`. */
  state: 'connecting' | 'connected' | 'waiting' | 'refused' | 'off';
  error?: string;
  nextAttemptAt?: string;
  nodeId?: string;
  nodeName?: string;
}

export interface MeshNodeSettings {
  name?: string;
  execution?: MeshExecutionMode;
  blocked?: boolean;
}

export interface MeshStatus {
  enabled: boolean;
  /** Why the mesh is not running although it is enabled. */
  inactive?: string;
  self: { id: string; name: string; customName: string; defaultName: string; hardware?: MeshHardware };
  sharing: MeshSharing;
  peers: MeshPeer[];
  /** Direct connections others made to this instance. */
  inbound: Array<{ id: string; name: string; since: string }>;
  nodes: MeshNode[];
  nodeSettings: Record<string, MeshNodeSettings>;
  /** Commands others ran or asked to run here, newest first. */
  jobs: MeshJob[];
}

export interface MeshSettingsPatch {
  enabled?: boolean;
  /** Empty: the app's title or the host name. */
  name?: string;
  sharing?: Partial<MeshSharing>;
}

export interface MeshAnswer {
  instance: string;
  articles: MeshArticle[];
  error?: string;
}

// ---- updates from the upstream repository ----

export interface UpdateConfig {
  /** Check the repository for new commits every `checkMinutes`. */
  watch: boolean;
  /** Update, rebuild and restart when a check finds new commits and no session is running. */
  autoUpdate: boolean;
  checkMinutes: number;
  repository: string;
  branch: string;
}

export type UpdateConfigPatch = Partial<UpdateConfig>;

export interface UpdateCommit {
  sha: string;
  subject: string;
  author: string;
  date: string;
}

export interface UpdateRun {
  trigger: 'auto' | 'manual';
  state: 'updating' | 'restarting' | 'done' | 'failed';
  /** What it is doing now, or what failed. */
  step?: string;
  from: string | null;
  to: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  /** The end of the failed command's output. */
  output?: string;
}

export interface UpdateStatus {
  /** Whether the server may check on a schedule at all. */
  enabled: boolean;
  config: UpdateConfig;
  checkedAt?: string;
  root?: string;
  remote?: string;
  checkoutBranch?: string | null;
  /** The commit the server booted on. */
  running: string | null;
  checkout?: string;
  upstream?: string;
  /** Upstream commits the running server does not have. */
  behind: number;
  /** The newest of them, newest first. */
  commits: UpdateCommit[];
  /** The checkout has commits of its own and lacks upstream ones: no fast-forward. */
  diverged: boolean;
  dirty: boolean;
  /** Workspace packages the repository does not track (a private extension); with any, the install is not frozen. */
  localPackages?: string[];
  /** Running sessions an automatic update waits for. */
  waitingFor: number;
  update?: UpdateRun;
  error?: string;
}

// ---- project files (the server's file system) ----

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

// ---- the server itself ----

/** `GET /api/health`, which needs no credential. Older servers leave out the boot fields. */
export interface ServerHealth {
  status: string;
  pid?: number;
  bootId?: string;
  /** The boot this one replaced when the server restarted itself. */
  previousBootId?: string;
  startedAt?: string;
  uptimeSeconds?: number;
  version?: string;
  host?: string;
  port?: number;
  managed?: boolean;
  todos?: Record<string, unknown>;
}

/** `GET /api/system/status`. */
export interface RestartStatus {
  bootId: string;
  startedAt?: string;
  pending: boolean;
}

/** `POST /api/system/restart`: the server answers before it goes. */
export interface ServerRestart {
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

/** One queued resource (the GPU, the NPU): who holds it, for how long, and who waits. */
export interface HardwareQueueStatus {
  resource: string;
  capacity: number;
  inUse: number;
  holders: HardwareHolder[];
  waiters: HardwareWaiter[];
}

// ---- workflow editor ----

export interface WorkflowEditorMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  timestamp: string;
}

export interface WorkflowValidation {
  isValid: boolean;
  issues: string[];
}

export interface WorkflowEditorSnapshot<W = StateGraphConfig> {
  id: string;
  status: 'idle' | 'running' | 'error';
  createdAt: string;
  updatedAt: string;
  draft: W;
  baseWorkflowId?: string;
  connectionId: string;
  messages: WorkflowEditorMessage[];
  validation: WorkflowValidation;
}

export interface WorkflowEditResult<W = StateGraphConfig> {
  success: boolean;
  config: W;
  message?: string;
  error?: string;
  validation: WorkflowValidation;
}

export interface WorkflowTestRun {
  params?: Record<string, unknown>;
  title?: string;
  connectionId?: string;
  model?: string;
  effort?: string;
}

// ---- self-improvement ----

/** A worker's connection; model and effort apply to a Claude Code or Codex connection. */
export interface SelfImprovementWorker extends ExecutionSettings {
  connectionId: string;
}

export interface SelfImprovementRequest {
  mode: 'general' | 'targeted';
  goals?: string;
  connectionId: string;
  projectId: string;
  taskId: string;
  /** Up to two connections that implement the plan, in order: native, Claude Code or Codex ones. */
  workers?: SelfImprovementWorker[];
  /** @deprecated Sent by older clients; use `workers`. */
  claude?: ExecutionSettings;
  /** @deprecated Sent by older clients; use `workers`. */
  codex?: ExecutionSettings;
}

// ---- knowledge base (core `services/knowledge/types.ts`) ----

/** Where a claim is valid, and therefore who can read it. */
export type KnowledgeScope = 'global' | 'project' | 'task';

/** How well the claim was checked when it was written. */
export type KnowledgeConfidence = 'verified' | 'likely' | 'unverified';

/**
 * - `active`: the current claim on its subject.
 * - `superseded`: replaced or retired; kept as history, not listed by default.
 * - `conflict`: two positions nobody could settle from evidence, which the
 *   user owes a decision on.
 */
export type KnowledgeStatus = 'active' | 'superseded' | 'conflict';

export interface KnowledgeEntry {
  id: string;
  scope: KnowledgeScope;
  /** The project id or task id the scope names; absent for global. */
  scopeId?: string;
  /**
   * What kind of entry: `library`, `tool`, `api`, `hardware`, `convention`,
   * `project`, `dataset`, `record`, or one written by its own tools
   * (`activity-log`, `guideline`, `skill`, `skill-file`).
   */
  type: string;
  /**
   * `general` for what agents write now (older entries carry theirs as a
   * `subtype:<x>` tag); the activity log keeps its project id here, a
   * guideline its area.
   */
  subtype: string;
  /** The subject itself: `ggml`, `d3`, `cmake`… */
  topic: string;
  title: string;
  /** The claim in full: what is true, for which version, with what caveats. */
  content: string;
  /** How it was established: sources, files, commands, observations. */
  evidence?: string;
  confidence: KnowledgeConfidence;
  status: KnowledgeStatus;
  /** For a `conflict` entry: the two positions, and what would settle them. */
  conflictNote?: string;
  tags: string[];
  /** Who wrote it: a persona id, `chat`, or a workflow name. */
  origin?: string;
  /** Provenance only: a directory is not a project. */
  workingDirectory?: string;
  version: number;
  supersededBy?: string;
  /** Free-form note, e.g. why an entry was retired. */
  note?: string;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeTopic {
  type: string;
  subtype: string;
  topic: string;
  /** Live entries (active + conflict). */
  count: number;
  conflicts: number;
  updatedAt: string;
}

/**
 * One scope that holds knowledge, as `/scopes` reports it: core's
 * `ScopeSummary` plus what the user calls the scope and whether the project
 * or task it names still exists. An orphaned scope's entries are live.
 */
export interface KnowledgeScopeSummary {
  scope: KnowledgeScope;
  /** Absent for global. */
  scopeId?: string;
  name: string;
  entries: number;
  conflicts: number;
  /** Near-duplicate clusters the nightly sweep found here that await review (absent from older servers). */
  duplicates?: number;
  /** Most recent write in this scope. */
  updatedAt: string;
  orphaned: boolean;
}

/** An entry's place in the version history and in any unsettled conflict. */
export interface KnowledgeRelations {
  /** Newer entries that replaced this one. */
  supersededBy: string[];
  /** Older entries this one replaced. */
  supersedes: string[];
  /** For a conflict entry, the positions it holds. */
  conflictsWith: string[];
}

/** `GET /api/knowledge/status`: whether the engine is reachable at all. */
export interface KnowledgeAvailability {
  available: boolean;
  /** Why not, in the server's own words. */
  error?: string;
}

/**
 * `GET /api/knowledge/health`. `off` and `not-installed` are choices, not faults;
 * `search-down` means questions are answered by matching words.
 */
export interface KnowledgeHealth {
  state: 'ok' | 'off' | 'not-installed' | 'engine-down' | 'search-down';
  /** When it started failing (ISO time). */
  since?: string;
  error?: string;
}

/** Narrowing for `GET /api/knowledge/entries`. */
export interface KnowledgeEntryQuery {
  type?: string;
  subtype?: string;
  topic?: string;
  scope?: KnowledgeScope;
  scopeId?: string;
  /** Free text: a question, matched by meaning rather than by substring. */
  q?: string;
  limit?: number;
  includeSuperseded?: boolean;
}

/** The body of `PATCH /api/knowledge/entries/:id`. A reason is required. */
export interface KnowledgeEntryChanges {
  reason: string;
  title?: string;
  content?: string;
  evidence?: string;
  type?: string;
  subtype?: string;
  topic?: string;
  scope?: KnowledgeScope;
  scopeId?: string;
}

/** Narrowing for `GET /api/knowledge/topics`. */
export interface KnowledgeTopicFilter {
  type?: string;
  subtype?: string;
  scope?: KnowledgeScope;
  scopeId?: string;
}

// ---- appearance: the instance's title and color profiles ----

/** The seed colors a profile stores (core `lib/palette.ts`); each a `#rrggbb` string. */
export interface PaletteSeeds {
  mode: 'light' | 'dark';
  accent: string;
  sidebar: string;
  background: string;
  surface: string;
  text: string;
  success: string;
  warning: string;
  error: string;
  info: string;
}

export interface ColorProfile {
  id: string;
  name: string;
  description?: string;
  seeds: PaletteSeeds;
  /** Ships with the app: it can be used and copied, not changed or deleted. */
  builtin?: boolean;
}

export interface Appearance {
  title: string;
  defaultTitle: string;
  activeProfile: string;
  /** The built-in profiles, then the saved ones. */
  profiles: ColorProfile[];
}

export type ColorProfileInput = Pick<ColorProfile, 'name' | 'description' | 'seeds'>;

/** Ask the default native connection's model for palettes. */
export interface PaletteRequest {
  description: string;
  /** 1–5, default 3. */
  count?: number;
  /** A palette to start from. */
  base?: PaletteSeeds;
}

export interface PaletteProposals {
  proposals: Array<ColorProfileInput & {
    /** Seeds changed so that text can be read. */
    adjustments: Array<{ color: string; from: string; to: string; reason: string }>;
  }>;
  /** What the model offered that could not be used. */
  rejected: number;
  connection: { id: string; name: string };
}
