import type { SessionAttachment, SessionSnapshot } from '@syndatis-agent/session-view';

import type {
  ConnectionConfig,
  CreateSessionParams,
  McpServerConfig,
  ModelId,
  ModelProvider,
  NativePluginManifest,
  PersonaConfig,
  RecentChatSummary,
  RequestOptions,
  WorkflowRegistryEntry,
} from './types.js';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function errorMessage(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || !('error' in body)) return undefined;
  const error = (body as { error?: unknown }).error;
  return typeof error === 'string' && error ? error : undefined;
}

export async function decodeResponse<T>(response: Response): Promise<T> {
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  const body = text ? safeJson(text) : null;
  if (!response.ok) {
    throw new ApiError(
      errorMessage(body) ?? `HTTP ${response.status} ${response.statusText}`,
      response.status,
      body,
    );
  }
  return body as T;
}

export type SyndatisTransport = (
  path: string,
  init?: RequestInit,
  options?: RequestOptions,
) => Promise<Response>;

/** Environment-neutral API surface. URL discovery, cookies, and re-auth live in the transport. */
export class SyndatisClient {
  constructor(private readonly transport: SyndatisTransport) {}

  async request<T>(path: string, init: RequestInit = {}, options: RequestOptions = {}): Promise<T> {
    return decodeResponse<T>(await this.transport(path, init, options));
  }

  async getConnections(): Promise<ConnectionConfig[]> {
    return (await this.request<{ connections: ConnectionConfig[] }>('/api/connections')).connections;
  }

  async getConnection(id: string): Promise<ConnectionConfig> {
    return (await this.request<{ connection: ConnectionConfig }>(
      `/api/connections/${encodeURIComponent(id)}`,
    )).connection;
  }

  async saveConnection(config: ConnectionConfig): Promise<ConnectionConfig> {
    return (await this.request<{ connection: ConnectionConfig }>('/api/connections', {
      method: 'POST', body: JSON.stringify(config),
    })).connection;
  }

  async updateConnection(id: string, updates: Partial<ConnectionConfig>): Promise<ConnectionConfig> {
    return (await this.request<{ connection: ConnectionConfig }>(
      `/api/connections/${encodeURIComponent(id)}`,
      { method: 'PUT', body: JSON.stringify(updates) },
    )).connection;
  }

  async deleteConnection(id: string): Promise<void> {
    await this.request(`/api/connections/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async getPersonas(): Promise<PersonaConfig[]> {
    return (await this.request<{ personas: PersonaConfig[] }>('/api/personas')).personas;
  }

  async getPersona(id: string): Promise<PersonaConfig> {
    return (await this.request<{ persona: PersonaConfig }>(
      `/api/personas/${encodeURIComponent(id)}`,
    )).persona;
  }

  async getMcpServers(): Promise<McpServerConfig[]> {
    return (await this.request<{ servers: McpServerConfig[] }>('/api/mcp-servers')).servers;
  }

  async fetchModels(
    provider: ModelProvider,
    options: { providerApiKey?: string; baseUrl?: string } = {},
  ): Promise<ModelId[]> {
    const query = options.baseUrl ? `?baseUrl=${encodeURIComponent(options.baseUrl)}` : '';
    return (await this.request<{ models: ModelId[] }>(
      `/api/models/${provider}${query}`,
      undefined,
      { providerApiKey: options.providerApiKey },
    )).models;
  }

  async getNativePlugins(): Promise<NativePluginManifest[]> {
    return (await this.request<{ plugins: NativePluginManifest[] }>('/api/plugins')).plugins;
  }

  async listWorkflows(): Promise<WorkflowRegistryEntry[]> {
    return (await this.request<{ workflows: WorkflowRegistryEntry[] }>('/api/workflows')).workflows;
  }

  async createSession(params: CreateSessionParams): Promise<string> {
    return (await this.request<{ sessionId: string }>('/api/agent-sessions', {
      method: 'POST', body: JSON.stringify(params),
    })).sessionId;
  }

  async listSessions(): Promise<SessionSnapshot[]> {
    return (await this.request<{ sessions: SessionSnapshot[] }>('/api/agent-sessions')).sessions;
  }

  async getSession(id: string): Promise<SessionSnapshot> {
    return (await this.request<{ session: SessionSnapshot }>(
      `/api/agent-sessions/${encodeURIComponent(id)}`,
    )).session;
  }

  async sendMessage(
    id: string,
    content: string,
    attachments?: SessionAttachment[],
    options?: Record<string, unknown>,
  ): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content, ...(attachments?.length ? { attachments } : {}), ...(options ?? {}) }),
    });
  }

  async provideInput(id: string, payload: Record<string, unknown>): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/input`, {
      method: 'POST', body: JSON.stringify(payload),
    });
  }

  async interruptSession(id: string, reason?: string): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/interrupt`, {
      method: 'POST', body: JSON.stringify({ reason }),
    });
  }

  async compactSession(id: string): Promise<{ ok: boolean; message: string }> {
    return this.request(`/api/agent-sessions/${encodeURIComponent(id)}/compact`, { method: 'POST' });
  }

  async deleteSession(id: string): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async getRecentChats(limit = 50): Promise<RecentChatSummary[]> {
    return (await this.request<{ sessions: RecentChatSummary[] }>(
      `/api/chat-history/sessions?limit=${encodeURIComponent(String(limit))}`,
    )).sessions;
  }

  async generateChatTitle(sessionId: string): Promise<string> {
    return (await this.request<{ title: string }>(
      `/api/chat-history/sessions/${encodeURIComponent(sessionId)}/title`,
      { method: 'POST' },
    )).title;
  }
}
