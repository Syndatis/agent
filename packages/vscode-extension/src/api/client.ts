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
import type { SessionAttachment } from '@syndatis-agent/session-view';

import { openSseStream, type SseSubscription } from './sse';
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
  async listDeliverables(sessionId: string): Promise<{
    folder: string;
    folderHref: string;
    entries: Array<{ path: string; size: number; modified: string; href: string }>;
  }> {
    return this.request(`/api/deliverables?sessionId=${encodeURIComponent(sessionId)}`);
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

  async createProject(name: string, description?: string): Promise<ProjectWithTasks> {
    const r = await this.request<{ project: Project; tasks: Task[] }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ name, description }),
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

  async sendMessage(
    id: string,
    content: string,
    attachments?: SessionAttachment[],
    options?: Record<string, unknown>,
  ): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      // `attachments` rides along only when there are some: an attachment-only
      // message is legal (empty content, files attached), and a text-only one
      // should not carry the key at all.
      body: JSON.stringify(
        attachments?.length ? { content, attachments, options } : { content, options },
      ),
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
   * Subscribe to a session's event stream. Reconnects on its own; the
   * caller only has to `close()` when the panel goes away.
   */
  subscribeSession(
    id: string,
    onEvent: (event: SessionEvent) => void,
    onError?: (err: unknown) => void,
  ): SseSubscription {
    const url = `${this.baseUrl}/api/agent-sessions/${encodeURIComponent(id)}/stream`;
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
      onUnauthorized: async () => {
        this.loginAttempt = undefined;
        this.sessionCookie = undefined;
        // Swallow: a failed re-login just means the next retry 401s again,
        // which the backoff already handles.
        await this.login().catch(() => undefined);
      },
    });
  }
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
