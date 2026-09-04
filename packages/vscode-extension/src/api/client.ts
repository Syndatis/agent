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

import { openSseStream, type SseSubscription } from './sse';
import {
  type ConnectionConfig,
  type CreateSessionParams,
  type McpServerConfig,
  type ModelId,
  type ModelProvider,
  type NativePluginManifest,
  type PersonaConfig,
  type RecentChatSummary,
  type SessionEvent,
  type SessionSnapshot,
  type WorkflowRegistryEntry,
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
  ): Promise<{ success: boolean; error?: string; response?: string }> {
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

  async testMcpServer(config: McpServerConfig): Promise<{ ok: boolean }> {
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

  async sendMessage(id: string, content: string, options?: Record<string, unknown>): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content, options }),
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
