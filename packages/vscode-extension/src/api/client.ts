/**
 * HTTP client for @syndatis-agent/server.
 *
 * Mirrors packages/desktop/src/lib/api.ts, minus the Tauri/browser server-URL
 * discovery: in an editor the base URL is just a setting, and the API key
 * lives in SecretStorage.
 *
 * Auth. The server's `requireAuth` accepts a raw `x-api-key` header ONLY when
 * it equals the process's `SIDECAR_AUTH_TOKEN`. Every other credential — the
 * keys in `~/.synagent/api_keys.sqlite` — is exchanged at `POST /api/sessions`
 * for an express-session cookie, and it is that cookie which authorises later
 * requests.
 *
 * Node's fetch has no cookie jar, so we keep the one the login hands back and
 * replay it ourselves. Without this a DB-backed key logs in successfully and
 * then 401s on every subsequent call.
 *
 * The session store is in-memory server-side, so a server restart invalidates
 * the cookie; a 401 therefore triggers one silent re-login and retry rather
 * than being reported as a bad key.
 */
import {
  ApiError,
  SyndatisClient as SharedSyndatisClient,
  type RequestOptions,
} from '@syndatis-agent/api-client';
import type {
  AgentLogin,
  AgentStatusReport,
  ChatGoal,
  DashboardData,
  DeliveryMode,
  ExecutorModelCatalog,
  GoalState,
  SessionAttachment,
  TaskExecutor,
  TaskPauseRecord,
  TaskStatusReport,
} from '@syndatis-agent/session-view';

import { openSseStream, type SseSubscription } from './sse';
import type { TodoInvalidation, TodoSnapshot } from './todo-types';
import {
  type ConnectionConfig,
  type CreateSessionParams,
  type KnowledgeAvailability,
  type KnowledgeEntry,
  type KnowledgeEntryChanges,
  type KnowledgeEntryQuery,
  type KnowledgeRelations,
  type KnowledgeScope,
  type KnowledgeScopeSummary,
  type KnowledgeTopic,
  type McpServerConfig,
  type ModelId,
  type ModelProvider,
  type NativePluginManifest,
  type PersonaConfig,
  type Project,
  type ProjectWithTasks,
  type RecentChatSummary,
  type ScopeChanges,
  type ScopeDeletionResult,
  type SessionEvent,
  type SessionSnapshot,
  type Task,
  type WorkflowRegistryEntry,
  type WorkspaceScope,
} from './types';
import type {
  ArtifactList,
  ArtifactScope,
  CompletionNotice,
  DeliverablesList,
  DiskConfig,
  DiskCleanupRecord,
  DiskStatus,
  ProjectListResult,
  ProjectReadResult,
  RecentDeliverables,
  RecentWorkflowSummary,
  ServerHealth,
  ServerRestart,
} from './workspace-types';

/** A reflection chat opened on a session, as `GET /:id/reflections` lists it. */
export interface ReflectionSummary {
  id: string;
  title: string;
  status: string;
  updatedAt: string;
  createdAt: string;
}

export interface ClientConfig {
  baseUrl: string;
  apiKey: string;
  /**
   * Called when a request can't reach the server at all (connection refused /
   * network error), as opposed to a rejected credential. Lets the owning
   * ServerLink flip out of `connected` and start its reconnect backoff, so a
   * server restart heals on its own instead of leaving views empty until a
   * manual window reload.
   */
  onConnectionLost?: () => void;
}

/**
 * Auth login. Named apart from the agent-session routes: the pre-existing
 * `POST /api/sessions` mints an express-session, while agent sessions live
 * under `/api/agent-sessions`.
 */
const LOGIN_PATH = '/api/sessions';

interface LoginResponse {
  sessionId: string;
  /** Signed `connect.sid=...` value, for clients that can't read Set-Cookie. */
  sessionCookie?: string;
}

export class SyndatisClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly onConnectionLost?: () => void;
  /** Resolves once the POST /api/sessions handshake has been attempted. */
  private loginAttempt: Promise<void> | undefined;
  /** `connect.sid=s:<sid>.<sig>`, as handed back by the login call. */
  private sessionCookie: string | undefined;
  private readonly shared: SharedSyndatisClient;

  constructor(config: ClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.onConnectionLost = config.onConnectionLost;
    this.shared = new SharedSyndatisClient((path, init, options) =>
      this.transport(path, init, options));
  }

  get server(): string {
    return this.baseUrl;
  }

  // ---- low level ----

  /**
   * Auth headers for any request. The api key covers the sidecar-token path;
   * the cookie covers DB-backed keys. Sending both is harmless and means one
   * code path serves either kind of credential.
   */
  headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { 'x-api-key': this.apiKey, ...extra };
    if (this.sessionCookie) headers['cookie'] = this.sessionCookie;
    return headers;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    opts: RequestOptions = {},
  ): Promise<T> {
    return this.shared.request<T>(path, init, opts);
  }

  private async transport(
    path: string,
    init: RequestInit = {},
    opts: RequestOptions = {},
  ): Promise<Response> {
    const headers: Record<string, string> = this.headers();
    if (init.body != null) headers['content-type'] = 'application/json';
    if (opts.providerApiKey) headers['x-provider-api-key'] = opts.providerApiKey;

    const send = async (): Promise<Response> => {
      try {
        return await fetch(`${this.baseUrl}${path}`, { ...init, headers: this.headers(headers) });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.onConnectionLost?.();
        throw new ApiError(`Failed to reach Syndatis server at ${this.baseUrl}: ${detail}`, 0, detail);
      }
    };
    let res = await send();

    // A restarted server drops its in-memory session store, so a previously
    // good cookie starts coming back 401. Re-handshake once before believing
    // the credential is actually bad. The login call itself is excluded to
    // avoid recursing.
    if (res.status === 401 && path !== LOGIN_PATH) {
      this.loginAttempt = undefined;
      this.sessionCookie = undefined;
      try {
        await this.login();
      } catch {
        return res;
      }
      res = await send();
    }
    return res;
  }

  /**
   * Exchange the api key for a session. Idempotent and memoised.
   *
   * The response carries the signed cookie explicitly (`sessionCookie`) for
   * exactly this case — clients that can't read `Set-Cookie`. We stash it and
   * replay it on every later request; a SIDECAR_AUTH_TOKEN would have been
   * accepted on the header alone, but a DB-backed key would not.
   */
  async login(): Promise<void> {
    if (!this.loginAttempt) {
      this.loginAttempt = this.request<LoginResponse>(LOGIN_PATH, { method: 'POST' }).then(
        (body) => {
          const cookie = body?.sessionCookie;
          if (typeof cookie === 'string' && cookie.length > 0) {
            this.sessionCookie = cookie;
          }
        },
        (err: unknown) => {
          // Reset so a later call can retry against a restarted server.
          this.loginAttempt = undefined;
          throw err;
        },
      );
    }
    return this.loginAttempt;
  }

  /** Cheap liveness + auth probe used by the status bar and first-run flow. */
  async ping(): Promise<void> {
    await this.login();
    await this.request<{ connections: ConnectionConfig[] }>('/api/connections');
  }

  // ---- connections ----

  async getConnections(): Promise<ConnectionConfig[]> {
    const r = await this.request<{ connections: ConnectionConfig[] }>('/api/connections');
    return r.connections;
  }

  async saveConnection(config: ConnectionConfig): Promise<ConnectionConfig> {
    const r = await this.request<{ connection: ConnectionConfig }>('/api/connections', {
      method: 'POST',
      body: JSON.stringify(config),
    });
    return r.connection;
  }

  async updateConnection(
    id: string,
    updates: Partial<ConnectionConfig>,
  ): Promise<ConnectionConfig> {
    const r = await this.request<{ connection: ConnectionConfig }>(
      `/api/connections/${encodeURIComponent(id)}`,
      { method: 'PUT', body: JSON.stringify(updates) },
    );
    return r.connection;
  }

  /** Activate or deactivate a connection (one out of credit, say) without deleting it. */
  async setConnectionActive(id: string, active: boolean): Promise<ConnectionConfig> {
    const r = await this.request<{ connection: ConnectionConfig }>(`/api/connections/${encodeURIComponent(id)}/active`, {
      method: 'PUT',
      body: JSON.stringify({ active }),
    });
    return r.connection;
  }

  async deleteConnection(id: string): Promise<void> {
    await this.request(`/api/connections/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async duplicateConnection(id: string, newName?: string): Promise<ConnectionConfig> {
    const r = await this.request<{ connection: ConnectionConfig }>(
      `/api/connections/${encodeURIComponent(id)}/duplicate`,
      { method: 'POST', body: JSON.stringify({ newName }) },
    );
    return r.connection;
  }

  async testConnection(
    config: ConnectionConfig,
  ): Promise<{ success: boolean; error?: string; response?: string; modalities?: { image?: boolean; audio?: boolean; probedAt?: string; source?: string; detail?: string } }> {
    return this.request('/api/connections/test', {
      method: 'POST',
      body: JSON.stringify(config),
    });
  }

  async getDefaultConnectionId(): Promise<string | null> {
    const r = await this.request<{ id: string | null }>('/api/connections/default');
    return r.id;
  }

  async setDefaultConnectionId(id: string | null): Promise<string | null> {
    const r = await this.request<{ id: string | null }>('/api/connections/default', {
      method: 'PUT',
      body: JSON.stringify({ id }),
    });
    return r.id;
  }

  /**
   * The default native connection: what workflows, personas and one-shot
   * requests run on. `id` is the one chosen; `effectiveId` the one used.
   */
  async getDefaultNativeConnection(): Promise<{ id: string | null; effectiveId: string | null; source: string }> {
    return this.request('/api/connections/default-native');
  }

  async setDefaultNativeConnectionId(id: string | null): Promise<{ id: string | null; effectiveId: string | null; source: string }> {
    return this.request('/api/connections/default-native', {
      method: 'PUT',
      body: JSON.stringify({ id }),
    });
  }

  // ---- personas ----

  async getPersonas(): Promise<PersonaConfig[]> {
    const r = await this.request<{ personas: PersonaConfig[] }>('/api/personas');
    return r.personas;
  }

  async getPersonaPrompt(id: string): Promise<string> {
    const r = await this.request<{ prompt: string }>(
      `/api/personas/${encodeURIComponent(id)}/prompt`,
    );
    return r.prompt;
  }

  async savePersona(config: PersonaConfig): Promise<PersonaConfig> {
    const r = await this.request<{ persona: PersonaConfig }>('/api/personas', {
      method: 'POST',
      body: JSON.stringify(config),
    });
    return r.persona;
  }

  async updatePersona(id: string, updates: Partial<PersonaConfig>): Promise<PersonaConfig> {
    const r = await this.request<{ persona: PersonaConfig }>(
      `/api/personas/${encodeURIComponent(id)}`,
      { method: 'PUT', body: JSON.stringify(updates) },
    );
    return r.persona;
  }

  async deletePersona(id: string): Promise<void> {
    await this.request(`/api/personas/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async duplicatePersona(id: string, newName?: string): Promise<PersonaConfig> {
    const r = await this.request<{ persona: PersonaConfig }>(
      `/api/personas/${encodeURIComponent(id)}/duplicate`,
      { method: 'POST', body: JSON.stringify({ newName }) },
    );
    return r.persona;
  }

  // ---- MCP servers ----

  async getMcpServers(): Promise<McpServerConfig[]> {
    const r = await this.request<{ servers: McpServerConfig[] }>('/api/mcp-servers');
    return r.servers;
  }

  async saveMcpServer(config: McpServerConfig): Promise<McpServerConfig> {
    const r = await this.request<{ server: McpServerConfig }>('/api/mcp-servers', {
      method: 'POST',
      body: JSON.stringify(config),
    });
    return r.server;
  }

  async updateMcpServer(
    name: string,
    updates: Partial<McpServerConfig>,
  ): Promise<McpServerConfig> {
    const r = await this.request<{ server: McpServerConfig }>(
      `/api/mcp-servers/${encodeURIComponent(name)}`,
      { method: 'PUT', body: JSON.stringify(updates) },
    );
    return r.server;
  }

  async deleteMcpServer(name: string): Promise<void> {
    await this.request(`/api/mcp-servers/${encodeURIComponent(name)}`, { method: 'DELETE' });
  }

  async duplicateMcpServer(name: string, newName?: string): Promise<McpServerConfig> {
    const r = await this.request<{ server: McpServerConfig }>(
      `/api/mcp-servers/${encodeURIComponent(name)}/duplicate`,
      { method: 'POST', body: JSON.stringify({ newName }) },
    );
    return r.server;
  }

  /** A 502 carrying the reason when the connection fails. */
  async testMcpServer(
    config: McpServerConfig,
  ): Promise<{ ok: boolean; toolCount?: number; transport?: 'stdio' | 'http' | 'sse' }> {
    return this.request('/api/mcp-servers/test', {
      method: 'POST',
      body: JSON.stringify(config),
    });
  }

  // ---- models / plugins ----

  async fetchModels(
    provider: ModelProvider,
    opts: { providerApiKey?: string; baseUrl?: string } = {},
  ): Promise<ModelId[]> {
    const qs = opts.baseUrl ? `?baseUrl=${encodeURIComponent(opts.baseUrl)}` : '';
    const r = await this.request<{ models: ModelId[] }>(
      `/api/models/${provider}${qs}`,
      { method: 'GET' },
      { providerApiKey: opts.providerApiKey },
    );
    return r.models;
  }

  async getNativePlugins(): Promise<NativePluginManifest[]> {
    const r = await this.request<{ plugins: NativePluginManifest[] }>('/api/plugins');
    return r.plugins;
  }

  // ---- workflows ----

  async listWorkflows(): Promise<WorkflowRegistryEntry[]> {
    const r = await this.request<{ workflows: WorkflowRegistryEntry[] }>('/api/workflows');
    return r.workflows;
  }

  // ---- projects and tasks (the user's grouping of their work) ----

  /**
   * What a session's deliverables folder holds (files its runs published for
   * the user), newest first. Each `href` opens without credentials.
   */
  async listDeliverables(sessionId: string): Promise<DeliverablesList> {
    return this.request(`/api/deliverables?sessionId=${encodeURIComponent(sessionId)}`);
  }

  /**
   * What the deliverables folders of every directory a project's chats ran in
   * hold (all projects without one), newest first.
   */
  async listRecentDeliverables(options: { projectId?: string; limit?: number } = {}): Promise<RecentDeliverables> {
    return this.request(`/api/deliverables/recent${query({ projectId: options.projectId, limit: options.limit })}`);
  }

  /** Artifacts on file, most recently updated first: one project's (with its tasks'), one task's, one scope's, or all. */
  async listArtifacts(
    options: { projectId?: string; taskId?: string; scope?: ArtifactScope; limit?: number } = {},
  ): Promise<ArtifactList> {
    return this.request(`/api/artifacts${query(options)}`);
  }

  /** Delete an artifact and everything in it. */
  async deleteArtifact(id: string): Promise<void> {
    await this.request(`/api/artifacts${query({ id })}`, { method: 'DELETE' });
  }

  /**
   * A link the server answers without credentials (a deliverable's or an
   * artifact's `href`), made absolute on this client's server.
   */
  linkUrl(href: string): string {
    return `${this.baseUrl}${href}`;
  }

  /**
   * Every project with its tasks already attached, so the Sessions tree can
   * be built from one round trip rather than one per project.
   */
  async listProjects(includeArchived = false): Promise<ProjectWithTasks[]> {
    const r = await this.request<{ projects: ProjectWithTasks[] }>(
      `/api/projects${includeArchived ? '?includeArchived=1' : ''}`,
    );
    return r.projects;
  }

  async createProject(name: string, description?: string, defaultDirectory?: string): Promise<ProjectWithTasks> {
    const r = await this.request<{ project: Project; tasks: Task[] }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ name, description, ...(defaultDirectory ? { defaultDirectory } : {}) }),
    });
    // The project and its freshly-minted Default task come back separately;
    // the tree only ever wants them together.
    return { ...r.project, tasks: r.tasks ?? [] };
  }

  async updateProject(id: string, changes: ScopeChanges): Promise<void> {
    await this.request(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(changes),
    });
  }

  /** Set (or clear with '') the directory a chat filed under the project opens in. */
  async setProjectDirectory(projectId: string, directory: string): Promise<Project> {
    const r = await this.request<{ project: Project }>(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ defaultDirectory: directory }),
    });
    return r.project;
  }

  /**
   * Delete a project, its tasks, and the knowledge filed under them. Its
   * sessions are re-filed, not deleted.
   *
   * `force` is the answer to a 503: the knowledge base was unreachable, so
   * the entries cannot be purged and would resurface under a later project of
   * the same name. Never pass it without asking — that is the whole reason
   * the server refuses rather than deleting quietly.
   */
  async deleteProject(id: string, force = false): Promise<ScopeDeletionResult> {
    return this.request(
      `/api/projects/${encodeURIComponent(id)}${force ? '?force=1' : ''}`,
      { method: 'DELETE' },
    );
  }

  async listTasks(projectId: string, includeArchived = false): Promise<Task[]> {
    const r = await this.request<{ tasks: Task[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/tasks${includeArchived ? '?includeArchived=1' : ''}`,
    );
    return r.tasks;
  }

  async createTask(projectId: string, name: string, description?: string): Promise<Task> {
    const r = await this.request<{ task: Task }>(
      `/api/projects/${encodeURIComponent(projectId)}/tasks`,
      { method: 'POST', body: JSON.stringify({ name, description }) },
    );
    return r.task;
  }

  async updateTask(id: string, changes: ScopeChanges): Promise<void> {
    await this.request(`/api/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(changes),
    });
  }

  /** As `deleteProject`, for one task. See there for what `force` costs. */
  async deleteTask(id: string, force = false): Promise<ScopeDeletionResult> {
    return this.request(
      `/api/tasks/${encodeURIComponent(id)}${force ? '?force=1' : ''}`,
      { method: 'DELETE' },
    );
  }

  /**
   * Re-file a chat under another project/task. The knowledge already recorded
   * under the old task stays there: it was filed where it was true, and moving
   * a conversation is not a claim about its knowledge.
   */
  async setChatScope(sessionId: string, scope: Partial<WorkspaceScope>): Promise<WorkspaceScope> {
    const r = await this.request<{ scope: WorkspaceScope }>(
      `/api/chat-history/sessions/${encodeURIComponent(sessionId)}/scope`,
      { method: 'PATCH', body: JSON.stringify(scope) },
    );
    return r.scope;
  }

  // ---- chat history (persisted past sessions) ----

  /**
   * Chats persisted to the server's history store.
   *
   * Separate from listSessions(), which only reports what the server
   * currently holds in memory — after a restart that is empty, while every
   * transcript is still on disk here.
   */
  async getRecentChats(limit = 50): Promise<RecentChatSummary[]> {
    const r = await this.request<{ sessions: RecentChatSummary[] }>(
      `/api/chat-history/sessions?limit=${limit}`,
    );
    return r.sessions;
  }

  /** Set a chat's title by hand. */
  async renameChat(sessionId: string, title: string): Promise<void> {
    await this.request(`/api/chat-history/sessions/${encodeURIComponent(sessionId)}/title`, {
      method: 'PUT',
      body: JSON.stringify({ title }),
    });
  }

  /** Ask the server to generate a title from the transcript. */
  async generateChatTitle(sessionId: string): Promise<string> {
    const r = await this.request<{ sessionId: string; title: string }>(
      `/api/chat-history/sessions/${encodeURIComponent(sessionId)}/title`,
      { method: 'POST' },
    );
    return r.title;
  }

  /**
   * Repoint a chat's working directory (where its file and shell tools run).
   * Applies from its next turn and persists for resume. Returns the directory
   * the server stored.
   */
  async setSessionWorkingDirectory(sessionId: string, directory: string): Promise<string> {
    const r = await this.request<{ directory: string }>(
      `/api/chat-history/sessions/${encodeURIComponent(sessionId)}/working-directory`,
      { method: 'PATCH', body: JSON.stringify({ directory }) },
    );
    return r.directory;
  }

  // ---- workflow history (persisted workflow runs) ----

  /** Workflow runs persisted to the server, newest first; a restart leaves them out of `listSessions`. */
  async listRecentWorkflows(limit = 50): Promise<RecentWorkflowSummary[]> {
    const r = await this.request<{ sessions: RecentWorkflowSummary[] }>(`/api/workflow-history/sessions?limit=${limit}`);
    return r.sessions;
  }

  // ---- project files (the server's file system) ----

  /**
   * List a directory on the server. With `sessionId` the listing is confined
   * to that session's working directory (and starts there); without, it is
   * the server's directory picker and starts in its home directory.
   */
  async listProjectFiles(path?: string, sessionId?: string): Promise<ProjectListResult> {
    return this.request(`/api/project-files/list${query({ path, sessionId })}`);
  }

  /** Read one file inside a session's working directory. */
  async readProjectFile(path: string, sessionId: string): Promise<ProjectReadResult> {
    return this.request(`/api/project-files/read${query({ path, sessionId })}`);
  }

  // ---- dashboard ----

  /** Running and paused tasks across every project, and the activity of the last `hours`. */
  async getDashboard(hours = 24): Promise<DashboardData> {
    return this.request(`/api/dashboard?hours=${encodeURIComponent(String(hours))}`);
  }

  /** The dashboard's own coordinator chat, created on first use. */
  async getDashboardChat(): Promise<string> {
    const r = await this.request<{ sessionId: string }>('/api/dashboard/chat', { method: 'POST', body: '{}' });
    return r.sessionId;
  }

  /** Stop a task and everything running under it, recording where each stood. */
  async pauseTask(sessionId: string): Promise<TaskPauseRecord> {
    const r = await this.request<{ pause: TaskPauseRecord }>(
      `/api/dashboard/tasks/${encodeURIComponent(sessionId)}/pause`,
      { method: 'POST', body: '{}' },
    );
    return r.pause;
  }

  /** Resume a paused task; it is sent where it stood, plus the note. */
  async resumeTask(sessionId: string, note?: string): Promise<void> {
    await this.request(`/api/dashboard/tasks/${encodeURIComponent(sessionId)}/resume`, {
      method: 'POST',
      body: JSON.stringify(note ? { note } : {}),
    });
  }

  /** A quick status report on a task from the default native connection's model. */
  async getTaskStatusReport(sessionId: string): Promise<TaskStatusReport> {
    const r = await this.request<{ report: TaskStatusReport }>(
      `/api/dashboard/tasks/${encodeURIComponent(sessionId)}/status`,
      { method: 'POST', body: '{}' },
    );
    return r.report;
  }

  // ---- disk space ----

  async getDiskStatus(): Promise<DiskStatus> {
    return this.request('/api/disk');
  }

  /** Save disk settings (only the ones given; `connectionId: null` = the default) and measure again. */
  async saveDiskSettings(
    patch: Partial<Omit<DiskConfig, 'connectionId'>> & { connectionId?: string | null },
  ): Promise<DiskStatus> {
    return this.request('/api/disk/config', { method: 'PUT', body: JSON.stringify(patch) });
  }

  /** Start a disk cleanup now, of `device` or of the fullest disk. */
  async startDiskCleanup(device?: string): Promise<Omit<DiskCleanupRecord, 'status'>> {
    return this.request('/api/disk/cleanup', { method: 'POST', body: JSON.stringify(device ? { device } : {}) });
  }

  // ---- completions and the server itself ----

  /** Top-level sessions that finished since `since`. */
  async getSessionCompletions(since?: string): Promise<{ generatedAt: string; completions: CompletionNotice[] }> {
    return this.request(`/api/session-completions${query({ since })}`);
  }

  async getServerHealth(): Promise<ServerHealth> {
    return this.request('/api/health');
  }

  /** Ask the server to restart itself; it answers before it goes. */
  async restartServer(): Promise<ServerRestart> {
    return this.request('/api/system/restart', { method: 'POST', body: '{}' });
  }

  // ---- CLI connections (Claude Code, Codex): sign-in and usage ----

  async getAgentStatus(connectionId: string, opts: { usage?: boolean } = {}): Promise<AgentStatusReport> {
    return this.request(`/api/connections/${encodeURIComponent(connectionId)}/agent${opts.usage ? '?usage=1' : ''}`);
  }

  /** Start signing the CLI in; poll {@link getAgentLogin} until it leaves `waiting`. */
  async startAgentLogin(connectionId: string): Promise<AgentLogin> {
    const r = await this.request<{ login: AgentLogin }>(
      `/api/connections/${encodeURIComponent(connectionId)}/agent/login`,
      { method: 'POST', body: '{}' },
    );
    return r.login;
  }

  async getAgentLogin(connectionId: string, loginId: string): Promise<AgentLogin> {
    const r = await this.request<{ login: AgentLogin }>(
      `/api/connections/${encodeURIComponent(connectionId)}/agent/login/${encodeURIComponent(loginId)}`,
    );
    return r.login;
  }

  async cancelAgentLogin(connectionId: string, loginId: string): Promise<AgentLogin> {
    const r = await this.request<{ login: AgentLogin }>(
      `/api/connections/${encodeURIComponent(connectionId)}/agent/login/${encodeURIComponent(loginId)}`,
      { method: 'DELETE' },
    );
    return r.login;
  }

  /** The models and efforts a CLI offers (Claude Code, Codex), or the native executor's. */
  async getExecutorModels(executor: TaskExecutor, connectionId?: string): Promise<ExecutorModelCatalog> {
    return this.request(`/api/executors/${executor}/models${query({ connectionId })}`);
  }

  // ---- TODO lists (read-only) ----

  /** The list a session works in (the server resolves a delegate's to its caller's), with the lists it can look at. */
  async getTodoSnapshot(sessionId: string): Promise<TodoSnapshot> {
    return this.request(`/api/todos${query({ sessionId })}`);
  }

  /** One list by the address the server named for it. */
  async getTodoList(list: string): Promise<TodoSnapshot> {
    return this.request(`/api/todos/list${query({ list })}`);
  }

  /**
   * Invalidations for several lists on one connection. Each connection opens
   * with every list's current revision and replays nothing, so `onOpen` (each
   * connection, the first included) is when to load a fresh snapshot.
   */
  subscribeTodoLists(
    lists: string[],
    onChange: (change: TodoInvalidation) => void,
    handlers: { onOpen?: () => void; onError?: (err: unknown) => void } = {},
  ): SseSubscription {
    const params = new URLSearchParams();
    for (const list of lists) params.append('list', list);
    return openSseStream(`${this.baseUrl}/api/todos/stream?${params.toString()}`, () => this.headers(), {
      onEvent: (raw) => {
        try {
          const change = JSON.parse(raw) as Partial<TodoInvalidation>;
          if (typeof change.list === 'string' && typeof change.rev === 'number') {
            onChange({ list: change.list, rev: change.rev });
          }
        } catch {
          // A malformed frame is not worth tearing the stream down for.
        }
      },
      onOpen: handlers.onOpen,
      onError: handlers.onError,
      onUnauthorized: () => this.relogin(),
    });
  }

  // ---- knowledge base ----

  /**
   * Whether the engine is reachable.
   *
   * Asked before anything is rendered, because every other route answers 503
   * when the base is down and "could not ask" must not be shown as "nothing on
   * file". This one route never fails for that reason, so it is the only place
   * the distinction can be established cheaply.
   */
  async getKnowledgeStatus(): Promise<KnowledgeAvailability> {
    return this.request<KnowledgeAvailability>('/api/knowledge/status');
  }

  async listKnowledgeScopes(): Promise<KnowledgeScopeSummary[]> {
    const r = await this.request<{ scopes: KnowledgeScopeSummary[] }>('/api/knowledge/scopes');
    return r.scopes;
  }

  async listKnowledgeTopics(
    filter: { type?: string; subtype?: string; scope?: KnowledgeScope; scopeId?: string } = {},
  ): Promise<KnowledgeTopic[]> {
    const r = await this.request<{ topics: KnowledgeTopic[] }>(
      `/api/knowledge/topics${query(filter)}`,
    );
    return r.topics;
  }

  async listKnowledgeEntries(q: KnowledgeEntryQuery = {}): Promise<KnowledgeEntry[]> {
    const r = await this.request<{ entries: KnowledgeEntry[] }>(
      `/api/knowledge/entries${query({
        ...q,
        limit: q.limit,
        // The server tests for the string '1', not for the parameter's
        // presence, so a bare flag would silently list active entries only.
        includeSuperseded: q.includeSuperseded ? '1' : undefined,
      })}`,
    );
    return r.entries;
  }

  async getKnowledgeEntry(
    id: string,
  ): Promise<{ entry: KnowledgeEntry; relations: KnowledgeRelations }> {
    return this.request(`/api/knowledge/entries/${encodeURIComponent(id)}`);
  }

  /** Conflict entries nobody has settled yet — what the user owes a decision on. */
  async listKnowledgeConflicts(): Promise<KnowledgeEntry[]> {
    const r = await this.request<{ entries: KnowledgeEntry[] }>('/api/knowledge/conflicts');
    return r.entries;
  }

  /**
   * Correct or re-file an entry. The result is a NEW version; the old text
   * stays on file as history, which is why the reason is part of the type
   * rather than an optional extra — the server rejects a request without one.
   */
  async updateKnowledgeEntry(id: string, changes: KnowledgeEntryChanges): Promise<KnowledgeEntry> {
    const r = await this.request<{ entry: KnowledgeEntry }>(
      `/api/knowledge/entries/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(changes) },
    );
    return r.entry;
  }

  /** Take an entry out of circulation, keeping it as superseded history. */
  async retireKnowledgeEntry(id: string, reason: string): Promise<KnowledgeEntry> {
    const r = await this.request<{ entry: KnowledgeEntry }>(
      `/api/knowledge/entries/${encodeURIComponent(id)}`,
      { method: 'DELETE', body: JSON.stringify({ reason }) },
    );
    return r.entry;
  }

  /** Destroy an entry and its history. Nothing brings it back; prefer retiring. */
  async deleteKnowledgeEntry(id: string): Promise<void> {
    await this.request(`/api/knowledge/entries/${encodeURIComponent(id)}?hard=1`, {
      method: 'DELETE',
    });
  }

  // ---- agent sessions ----

  async createSession(params: CreateSessionParams): Promise<string> {
    const r = await this.request<{ sessionId: string }>('/api/agent-sessions', {
      method: 'POST',
      body: JSON.stringify(params),
    });
    return r.sessionId;
  }

  async listSessions(): Promise<SessionSnapshot[]> {
    const r = await this.request<{ sessions: SessionSnapshot[] }>('/api/agent-sessions');
    return r.sessions;
  }

  async getSession(id: string): Promise<SessionSnapshot> {
    const r = await this.request<{ session: SessionSnapshot }>(
      `/api/agent-sessions/${encodeURIComponent(id)}`,
    );
    return r.session;
  }

  /**
   * `delivery` says how a busy chat takes the message: `queue` (a turn of
   * its own once it comes to rest) or `steer` (into the running turn). An
   * idle session ignores it and starts a turn.
   */
  async sendMessage(
    id: string,
    content: string,
    attachments?: SessionAttachment[],
    options?: Record<string, unknown>,
    delivery?: DeliveryMode,
  ): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      // `attachments` rides along only when there are some: an attachment-only
      // message is legal (empty content, files attached), and a text-only one
      // should not carry the key at all.
      body: JSON.stringify({
        content,
        ...(attachments?.length ? { attachments } : {}),
        options,
        ...(delivery ? { delivery } : {}),
      }),
    });
  }

  /**
   * Open a reflection chat on a session: a chat that reads its status and
   * whole history and can nudge it while it runs. Returns the new chat's id.
   */
  async reflectOnSession(
    id: string,
    params: { connectionId?: string; model?: string; effort?: string; title?: string } = {},
  ): Promise<string> {
    const r = await this.request<{ sessionId: string }>(`/api/agent-sessions/${encodeURIComponent(id)}/reflect`, {
      method: 'POST',
      body: JSON.stringify(params),
    });
    return r.sessionId;
  }

  /** The reflection chats opened on a session, newest first. */
  async listReflections(id: string): Promise<ReflectionSummary[]> {
    const r = await this.request<{ reflections: ReflectionSummary[] }>(`/api/agent-sessions/${encodeURIComponent(id)}/reflections`);
    return r.reflections;
  }

  /** Take back a message a busy chat still holds; 404 once it was delivered or cannot be taken back. */
  async cancelQueuedMessage(id: string, queueId: string): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(queueId)}`, {
      method: 'DELETE',
    });
  }

  async provideInput(
    id: string,
    option: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/input`, {
      method: 'POST',
      body: JSON.stringify({ option, params }),
    });
  }

  async interruptSession(id: string, reason?: string): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/interrupt`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  async compactSession(id: string): Promise<{ ok: boolean; message: string }> {
    return this.request(`/api/agent-sessions/${encodeURIComponent(id)}/compact`, {
      method: 'POST',
    });
  }

  async deleteSession(id: string): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /**
   * Move a chat to another connection (and model). A running chat's turn is
   * stopped and it carries on on the new connection, given `note`.
   *
   * Without a `connectionId` only the model and effort change, on the
   * connection the chat already has: the one change a chat on a CLI
   * connection (Claude Code, Codex) takes, from its next turn. `null` puts a
   * model or an effort back to its default; a key left out is unchanged.
   */
  async switchSessionConnection(
    id: string,
    connectionId: string | undefined,
    options: { model?: string | null; effort?: string | null; note?: string } = {},
  ): Promise<{ ok: true; connectionId?: string; model?: string; effort?: string; continued: boolean }> {
    return this.request(`/api/agent-sessions/${encodeURIComponent(id)}/connection`, {
      method: 'PATCH',
      body: JSON.stringify(connectionSwitchBody(connectionId, options)),
    });
  }

  /** Set, change or clear (state "off") a top-level chat's goal. */
  async setSessionGoal(id: string, change: { state: GoalState | 'off'; text?: string }): Promise<ChatGoal | null> {
    const r = await this.request<{ goal: ChatGoal | null }>(`/api/agent-sessions/${encodeURIComponent(id)}/goal`, {
      method: 'PUT',
      body: JSON.stringify(change),
    });
    return r.goal;
  }

  /** Resume an interrupted workflow run from its persisted snapshot. */
  async resumeSession(id: string): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/resume`, { method: 'POST', body: '{}' });
  }

  /**
   * A collapsed subagent run's events, for its box: the newest few thousand
   * (`omitted` counts the earlier ones), long results cut as in the outline.
   */
  async getRunEvents(
    sessionId: string,
    runId: string,
    fromSeq: number,
    toSeq: number,
  ): Promise<{ events: Array<{ seq: number; event: SessionEvent }>; omitted: number }> {
    return this.request(
      `/api/agent-sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/events${query({ from: fromSeq, to: toSeq })}`,
    );
  }

  /** One event whole: a tool result or argument the outline cut short. */
  async getSessionEvent(sessionId: string, seq: number): Promise<{ seq: number; event: SessionEvent }> {
    return this.request(`/api/agent-sessions/${encodeURIComponent(sessionId)}/events/${seq}`);
  }

  /** Drop the session credential and log in again; failures are left to the next attempt. */
  private async relogin(): Promise<void> {
    this.loginAttempt = undefined;
    this.sessionCookie = undefined;
    await this.login().catch(() => undefined);
  }

  /**
   * Subscribe to a session's event stream. Reconnects on its own; the
   * caller only has to `close()` when the panel goes away.
   *
   * `outline` asks for the outline replay: every finished subagent run comes
   * as its start and its end (the end marked `collapsed`), and long results
   * come cut. The run's steps and a cut result are read on demand
   * ({@link getRunEvents}, {@link getSessionEvent}).
   */
  subscribeSession(
    id: string,
    onEvent: (event: SessionEvent) => void,
    onError?: (err: unknown) => void,
    options: { outline?: boolean } = {},
  ): SseSubscription {
    const url = `${this.baseUrl}/api/agent-sessions/${encodeURIComponent(id)}/stream${options.outline ? '?outline=1' : ''}`;
    return openSseStream(url, () => this.headers(), {
      onEvent: (raw, id) => {
        try {
          const event = JSON.parse(raw) as SessionEvent;
          // Carry the SSE sequence id onto the event so the reducer can dedupe
          // replays. The server always frames one, but stay defensive.
          if (event.seq === undefined && id !== undefined && /^\d+$/.test(id)) {
            event.seq = Number(id);
          }
          onEvent(event);
        } catch {
          // A malformed frame is not worth tearing the stream down for.
        }
      },
      onError,
      // A failed re-login just means the next retry 401s again, which the
      // backoff already handles.
      onUnauthorized: () => this.relogin(),
    });
  }
}

/**
 * The body of `PATCH /:id/connection`: a key is sent only when it changes
 * something. `null` is sent (it resets a model or an effort to its default);
 * `undefined` and the empty string are left out.
 */
export function connectionSwitchBody(
  connectionId: string | undefined,
  options: { model?: string | null; effort?: string | null; note?: string },
): Record<string, string | null> {
  return {
    ...(connectionId ? { connectionId } : {}),
    ...(options.model || options.model === null ? { model: options.model } : {}),
    ...(options.effort || options.effort === null ? { effort: options.effort } : {}),
    ...(options.note ? { note: options.note } : {}),
  };
}

/**
 * A query string from the parameters that carry a value.
 *
 * Empty and undefined parameters are dropped rather than sent blank: the
 * knowledge routes treat `?topic=` as no filter, but `?scope=` would be read
 * as a scope they cannot parse, and the two failure modes are not worth
 * telling apart at the call sites.
 */
function query(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}
