import type { CodingSessionParams, WorkStatusFields } from '@syndatis-agent/session-view';
export type {
  SessionAttachment,
  SessionEvent,
  SessionMessage,
  SessionSnapshot,
  SessionStatus,
  SessionType,
} from '@syndatis-agent/session-view';

export interface ConnectionConfig {
  id: string;
  name: string;
  provider: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeout?: number;
  contextWindow?: number;
  maxCompletionTokens?: number;
  maxParallel?: number;
  /** OpenAI-family providers: Chat Completions (`chat`, the default) or the Responses API. */
  wireApi?: 'chat' | 'responses';
  /** `false`: deactivated (out of credit, say) — kept, but nothing new runs on it. Absent means active. */
  active?: boolean;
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

export interface ModelId { id: string }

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
  sessionsReassigned: number;
  movedTo: WorkspaceScope;
}

export interface ScopeChanges extends WorkStatusFields {
  name?: string;
  description?: string;
  archived?: boolean;
}

export interface WorkflowRegistryEntry {
  id: string;
  config: StateGraphConfig;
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
  | 'lmstudio'
  | 'ollama'
  | 'openai-compatible';

export type CreateSessionParams =
  | ({ type: 'coding' } & CodingSessionParams)
  | {
      type: 'chat';
      coordinator?: boolean;
      connectionId?: string;
      model?: string;
      effort?: string;
      personaId?: string;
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
  'openai', 'anthropic', 'mistral', 'gemini', 'lmstudio', 'ollama', 'openai-compatible',
];

export const ALL_PROVIDERS = [
  'openai', 'anthropic', 'mistral', 'gemini', 'lmstudio', 'ollama',
  'openrouter', 'openai-compatible', 'chutes',
] as const;

export interface RequestOptions {
  providerApiKey?: string;
}
