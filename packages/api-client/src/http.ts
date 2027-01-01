import type {
  AgentLogin,
  AgentStatusReport,
  ChatGoal,
  DashboardData,
  DeliveryMode,
  ExecutorModelCatalog,
  GoalState,
  SessionAttachment,
  SessionInfo,
  SessionSnapshot,
  TaskExecutor,
  TaskPauseRecord,
  TaskStatusReport,
  WorkStatusFields,
} from '@syndatis-agent/session-view';

import type {
  Appearance,
  ArtifactFiles,
  ArtifactList,
  ArtifactScope,
  ClientRecords,
  ColorProfile,
  ColorProfileInput,
  CompletionNotice,
  ConnectionSwitch,
  ConnectionSwitchResult,
  ConnectionTestResult,
  CreateSessionParams,
  DeliverablesList,
  DiskCleanupRecord,
  DiskConfigPatch,
  AreaDetail,
  DiskStatus,
  ResearchMapView,
  Job,
  JobChanges,
  JobInput,
  JobList,
  MeshAnswer,
  MeshExecutionMode,
  MeshJob,
  MeshJobRequest,
  MeshJobView,
  MeshKnowledgeCatalog,
  MeshKnowledgeImport,
  MeshKnowledgeSelector,
  MeshPeer,
  MeshSettingsPatch,
  MeshStatus,
  FollowupParams,
  FollowupSummary,
  HardwareQueueStatus,
  KnowledgeAvailability,
  KnowledgeHealth,
  KnowledgeEntry,
  KnowledgeEntryChanges,
  KnowledgeEntryQuery,
  KnowledgeRelations,
  KnowledgeScopeSummary,
  KnowledgeTopic,
  KnowledgeTopicFilter,
  LoginResponse,
  McpServerConfig,
  McpTestResult,
  ModelId,
  ModelProvider,
  NativeDefault,
  NativePluginManifest,
  PaletteProposals,
  PaletteRequest,
  PendingDeletion,
  Project,
  ProjectListResult,
  ProjectReadResult,
  ProjectWithTasks,
  RecentChatSummary,
  RecentDeliverables,
  RecentWorkflowSummary,
  RecordUpdates,
  ReflectionSummary,
  RequestOptions,
  RestartStatus,
  ScopeChanges,
  ScopeDeletionResult,
  SelfImprovementRequest,
  ServerHealth,
  ServerRestart,
  StoredSessionEvent,
  Task,
  TodoSnapshot,
  UpdateConfigPatch,
  UpdateStatus,
  WireRecords,
  WorkflowEditorSnapshot,
  WorkflowEditResult,
  WorkflowRegistryEntry,
  WorkflowTestRun,
  WorkspaceOverviewData,
  WorkspaceScope,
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

/**
 * The reason a failed response gives: its `error`, else its `message` (the
 * compact route answers a refusal as `{ ok: false, message }`).
 */
export function errorMessage(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const { error, message } = body as { error?: unknown; message?: unknown };
  if (typeof error === 'string' && error) return error;
  return typeof message === 'string' && message ? message : undefined;
}

/** The error a failed response stands for, with the server's reason when its body gives one. */
export async function responseError(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => '');
  const body = text ? safeJson(text) : null;
  return new ApiError(
    errorMessage(body) ?? (typeof body === 'string' && body ? body : `HTTP ${response.status} ${response.statusText}`),
    response.status,
    body,
  );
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

/** The login route. A transport that logs in again on a 401 must not do so for this one. */
export const LOGIN_PATH = '/api/sessions';

/**
 * A query string from the parameters that carry a value: `undefined` and
 * the empty string are left out (`?scope=` would be read as a scope the
 * server cannot parse), and a list is sent as a repeated parameter.
 */
export function query(params: Record<string, string | number | boolean | readonly string[] | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    if (Array.isArray(value)) {
      for (const item of value) search.append(key, item);
    } else {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

/**
 * The body of `PATCH /:id/connection`: a key is sent only when it changes
 * something. `null` is sent (it resets a model or an effort to its default);
 * `undefined` and the empty string are left out.
 */
export function connectionSwitchBody(connectionId: string | undefined, options: ConnectionSwitch): Record<string, string | null> {
  return {
    ...(connectionId ? { connectionId } : {}),
    ...(options.model || options.model === null ? { model: options.model } : {}),
    ...(options.effort || options.effort === null ? { effort: options.effort } : {}),
    ...(options.note ? { note: options.note } : {}),
  };
}

const segment = encodeURIComponent;
const json = (body: unknown): RequestInit['body'] => JSON.stringify(body);

/**
 * The server's REST routes, environment-neutral. URL discovery, credentials,
 * cookies and logging in again live in the transport each client hands in.
 *
 * `R` names the record types a client reads and writes (connections,
 * personas, workflows); see {@link ClientRecords}.
 */
export class SyndatisClient<R extends ClientRecords = WireRecords> {
  constructor(private readonly transport: SyndatisTransport) {}

  async request<T>(path: string, init: RequestInit = {}, options: RequestOptions = {}): Promise<T> {
    return decodeResponse<T>(await this.transport(path, init, options));
  }

  /** The response itself, for a body that is not JSON; a failure is thrown as an {@link ApiError}. */
  async raw(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await this.transport(path, init);
    if (!response.ok) throw await responseError(response);
    return response;
  }

  // ---- auth ----

  /**
   * Exchange the transport's credential for an express-session (`POST
   * /api/sessions`). A raw `x-api-key` is accepted on other routes only
   * when it is the server's launch token; every other key needs this.
   */
  async openAuthSession(): Promise<LoginResponse> {
    return this.request<LoginResponse>(LOGIN_PATH, { method: 'POST' });
  }

  // ---- connections ----

  async getConnections(): Promise<R['connection'][]> {
    return (await this.request<{ connections: R['connection'][] }>('/api/connections')).connections;
  }

  async getConnection(id: string): Promise<R['connection']> {
    return (await this.request<{ connection: R['connection'] }>(`/api/connections/${segment(id)}`)).connection;
  }

  async saveConnection(config: R['connection']): Promise<R['connection']> {
    return (await this.request<{ connection: R['connection'] }>('/api/connections', {
      method: 'POST', body: json(config),
    })).connection;
  }

  /** A key left out is unchanged; `null` removes the field. The key placeholder a read gave out keeps the saved key. */
  async updateConnection(id: string, updates: RecordUpdates<R['connection']>): Promise<R['connection']> {
    return (await this.request<{ connection: R['connection'] }>(`/api/connections/${segment(id)}`, {
      method: 'PUT', body: json(updates),
    })).connection;
  }

  async deleteConnection(id: string): Promise<void> {
    await this.request(`/api/connections/${segment(id)}`, { method: 'DELETE' });
  }

  async duplicateConnection(id: string, newName?: string): Promise<R['connection']> {
    return (await this.request<{ connection: R['connection'] }>(`/api/connections/${segment(id)}/duplicate`, {
      method: 'POST', body: json({ newName }),
    })).connection;
  }

  /** Activate or deactivate a connection (one out of credit, say) without deleting it. */
  async setConnectionActive(id: string, active: boolean): Promise<R['connection']> {
    return (await this.request<{ connection: R['connection'] }>(`/api/connections/${segment(id)}/active`, {
      method: 'PUT', body: json({ active }),
    })).connection;
  }

  async testConnection(config: R['connection']): Promise<ConnectionTestResult> {
    return this.request('/api/connections/test', { method: 'POST', body: json(config) });
  }

  /** The connection as JSON with its key, the one way a key leaves the server. */
  async exportConnection(id: string): Promise<string> {
    return (await this.request<{ json: string }>(`/api/connections/${segment(id)}/export`)).json;
  }

  async importConnection(text: string): Promise<R['connection']> {
    return (await this.request<{ connection: R['connection'] }>('/api/connections/import', {
      method: 'POST', body: json({ json: text }),
    })).connection;
  }

  /** The connection starred as the server default (where new chats start), or null. */
  async getDefaultConnectionId(): Promise<string | null> {
    return (await this.request<{ id: string | null }>('/api/connections/default')).id;
  }

  /** Star a connection as the server default, or clear the star with null. */
  async setDefaultConnectionId(id: string | null): Promise<string | null> {
    return (await this.request<{ id: string | null }>('/api/connections/default', {
      method: 'PUT', body: json({ id }),
    })).id;
  }

  async getDefaultNativeConnection(): Promise<NativeDefault> {
    return this.request('/api/connections/default-native');
  }

  /** Choose a text connection as the native default, or clear the choice with null. */
  async setDefaultNativeConnectionId(id: string | null): Promise<NativeDefault> {
    return this.request('/api/connections/default-native', { method: 'PUT', body: json({ id }) });
  }

  /** Whether a coding-agent connection is ready (signed in, or has its key), and its plan usage when `usage` is asked for (Claude Code and Codex report it). */
  async getAgentStatus(id: string, options: { usage?: boolean } = {}): Promise<AgentStatusReport> {
    return this.request(`/api/connections/${segment(id)}/agent${options.usage ? '?usage=1' : ''}`);
  }

  /** Start signing the CLI in; poll {@link getAgentLogin} until it leaves `waiting`. */
  async startAgentLogin(id: string): Promise<AgentLogin> {
    return (await this.request<{ login: AgentLogin }>(`/api/connections/${segment(id)}/agent/login`, {
      method: 'POST', body: '{}',
    })).login;
  }

  async getAgentLogin(id: string, loginId: string): Promise<AgentLogin> {
    return (await this.request<{ login: AgentLogin }>(
      `/api/connections/${segment(id)}/agent/login/${segment(loginId)}`,
    )).login;
  }

  async cancelAgentLogin(id: string, loginId: string): Promise<AgentLogin> {
    return (await this.request<{ login: AgentLogin }>(
      `/api/connections/${segment(id)}/agent/login/${segment(loginId)}`,
      { method: 'DELETE' },
    )).login;
  }

  // ---- personas ----

  /** The list leaves out `nativePlugins` and `workflows`; {@link getPersona} has them. */
  async getPersonas(): Promise<R['persona'][]> {
    return (await this.request<{ personas: R['persona'][] }>('/api/personas')).personas;
  }

  async getPersona(id: string): Promise<R['persona']> {
    return (await this.request<{ persona: R['persona'] }>(`/api/personas/${segment(id)}`)).persona;
  }

  /** The persona's system prompt, from its prompt file or inline. */
  async getPersonaPrompt(id: string): Promise<string> {
    return (await this.request<{ prompt: string }>(`/api/personas/${segment(id)}/prompt`)).prompt;
  }

  /** A `systemPrompt` is saved to the persona's prompt file. */
  async savePersona(config: R['persona']): Promise<R['persona']> {
    return (await this.request<{ persona: R['persona'] }>('/api/personas', {
      method: 'POST', body: json(config),
    })).persona;
  }

  /** A key left out is unchanged; `null` removes the field. */
  async updatePersona(id: string, updates: RecordUpdates<R['persona']>): Promise<R['persona']> {
    return (await this.request<{ persona: R['persona'] }>(`/api/personas/${segment(id)}`, {
      method: 'PUT', body: json(updates),
    })).persona;
  }

  async deletePersona(id: string): Promise<void> {
    await this.request(`/api/personas/${segment(id)}`, { method: 'DELETE' });
  }

  async duplicatePersona(id: string, newName?: string): Promise<R['persona']> {
    return (await this.request<{ persona: R['persona'] }>(`/api/personas/${segment(id)}/duplicate`, {
      method: 'POST', body: json({ newName }),
    })).persona;
  }

  async exportPersona(id: string): Promise<string> {
    return (await this.request<{ json: string }>(`/api/personas/${segment(id)}/export`)).json;
  }

  async importPersona(text: string): Promise<R['persona']> {
    return (await this.request<{ persona: R['persona'] }>('/api/personas/import', {
      method: 'POST', body: json({ json: text }),
    })).persona;
  }

  // ---- MCP servers ----

  async getMcpServers(): Promise<McpServerConfig[]> {
    return (await this.request<{ servers: McpServerConfig[] }>('/api/mcp-servers')).servers;
  }

  async getMcpServer(name: string): Promise<McpServerConfig> {
    return (await this.request<{ server: McpServerConfig }>(`/api/mcp-servers/${segment(name)}`)).server;
  }

  async saveMcpServer(config: McpServerConfig): Promise<McpServerConfig> {
    return (await this.request<{ server: McpServerConfig }>('/api/mcp-servers', {
      method: 'POST', body: json(config),
    })).server;
  }

  /** A key left out is unchanged; `null` removes the field (a command after a switch to HTTP, say). */
  async updateMcpServer(name: string, updates: RecordUpdates<McpServerConfig>): Promise<McpServerConfig> {
    return (await this.request<{ server: McpServerConfig }>(`/api/mcp-servers/${segment(name)}`, {
      method: 'PUT', body: json(updates),
    })).server;
  }

  async deleteMcpServer(name: string): Promise<void> {
    await this.request(`/api/mcp-servers/${segment(name)}`, { method: 'DELETE' });
  }

  async duplicateMcpServer(name: string, newName?: string): Promise<McpServerConfig> {
    return (await this.request<{ server: McpServerConfig }>(`/api/mcp-servers/${segment(name)}/duplicate`, {
      method: 'POST', body: json({ newName }),
    })).server;
  }

  /** Connect as configured and count the tools. A server that does not connect is a 502 carrying the reason. */
  async testMcpServer(config: McpServerConfig): Promise<McpTestResult> {
    return this.request('/api/mcp-servers/test', { method: 'POST', body: json(config) });
  }

  // ---- models, plugins, executors, prompts ----

  /**
   * A provider's models. `providerApiKey` may be the placeholder a
   * connection read gives out for its saved key: the server reads it as that
   * key. A saved connection can instead be named by `connectionId`, whose key
   * the server uses with that connection's own base URL.
   */
  async fetchModels(
    provider: ModelProvider,
    options: { providerApiKey?: string; baseUrl?: string; connectionId?: string } = {},
  ): Promise<ModelId[]> {
    return (await this.request<{ models: ModelId[] }>(
      `/api/models/${provider}${query({ baseUrl: options.baseUrl, connectionId: options.connectionId })}`,
      { method: 'GET' },
      { providerApiKey: options.providerApiKey },
    )).models;
  }

  async getNativePlugins(): Promise<NativePluginManifest[]> {
    return (await this.request<{ plugins: NativePluginManifest[] }>('/api/plugins')).plugins;
  }

  /** The models and efforts a coding agent offers (Claude Code, Codex, Antigravity, Mistral Agents), or the native executor's. */
  async getExecutorModels(executor: TaskExecutor, connectionId?: string): Promise<ExecutorModelCatalog> {
    return this.request(`/api/executors/${segment(executor)}/models${query({ connectionId })}`);
  }

  async generateSystemPrompt(text: string, connectionId: string, mcpServers?: string[]): Promise<string> {
    return (await this.request<{ prompt: string }>('/api/prompts/generate', {
      method: 'POST', body: json({ query: text, connectionId, mcpServers }),
    })).prompt;
  }

  // ---- workflows ----

  async listWorkflows(): Promise<WorkflowRegistryEntry<R['workflow']>[]> {
    return (await this.request<{ workflows: WorkflowRegistryEntry<R['workflow']>[] }>('/api/workflows')).workflows;
  }

  /** Create (`id` null) or replace a registry workflow. */
  async saveWorkflow(id: string | null, config: R['workflow']): Promise<WorkflowRegistryEntry<R['workflow']>> {
    return this.request(id ? `/api/workflows/${segment(id)}` : '/api/workflows', {
      method: id ? 'PUT' : 'POST', body: json({ id, config }),
    });
  }

  // ---- workflow editor (LLM-driven) ----

  async createWorkflowEditor(params: {
    connectionId: string;
    baseWorkflowId?: string;
    draftName?: string;
  }): Promise<{ id: string; snapshot: WorkflowEditorSnapshot<R['workflow']> }> {
    return this.request('/api/workflow-editor', { method: 'POST', body: json(params) });
  }

  async sendWorkflowEditorMessage(id: string, content: string): Promise<void> {
    await this.request(`/api/workflow-editor/${segment(id)}/messages`, { method: 'POST', body: json({ content }) });
  }

  async applyWorkflowEdit(id: string, tool: string, args: Record<string, unknown>): Promise<WorkflowEditResult<R['workflow']>> {
    return this.request(`/api/workflow-editor/${segment(id)}/edits`, { method: 'POST', body: json({ tool, args }) });
  }

  async setWorkflowEditorDraft(id: string, config: R['workflow']): Promise<{ snapshot: WorkflowEditorSnapshot<R['workflow']> }> {
    return this.request(`/api/workflow-editor/${segment(id)}/draft`, { method: 'POST', body: json({ config }) });
  }

  async saveWorkflowEditor(
    id: string,
    workflowId?: string,
  ): Promise<{ id: string; path: string; snapshot: WorkflowEditorSnapshot<R['workflow']> }> {
    return this.request(`/api/workflow-editor/${segment(id)}/save`, { method: 'POST', body: json({ id: workflowId }) });
  }

  async testRunWorkflowEditor(id: string, payload: WorkflowTestRun): Promise<{ sessionId: string }> {
    return this.request(`/api/workflow-editor/${segment(id)}/test-run`, { method: 'POST', body: json(payload) });
  }

  /** `keepalive` lets the request outlive the page that sends it, so closing the editor ends its session. */
  async deleteWorkflowEditor(id: string, options: { keepalive?: boolean } = {}): Promise<void> {
    await this.request(`/api/workflow-editor/${segment(id)}`, {
      method: 'DELETE',
      ...(options.keepalive ? { keepalive: true } : {}),
    });
  }

  // ---- agent sessions ----

  async createSession(params: CreateSessionParams): Promise<string> {
    return (await this.request<{ sessionId: string }>('/api/agent-sessions', {
      method: 'POST', body: json(params),
    })).sessionId;
  }

  /** What the server holds in memory; stored sessions it unloaded are in the chat and workflow history. */
  async listSessions(): Promise<SessionSnapshot[]> {
    return (await this.request<{ sessions: SessionSnapshot[] }>('/api/agent-sessions')).sessions;
  }

  async getSession(id: string): Promise<SessionSnapshot> {
    return (await this.request<{ session: SessionSnapshot }>(`/api/agent-sessions/${segment(id)}`)).session;
  }

  /**
   * `attachments` ride the body only when there are some: an attachment-only
   * message is legal (empty content), and the server checks the array (10
   * files, 8 MB each, 20 MB in all). `delivery` says how a busy chat takes
   * the message: `queue` (a turn of its own once it comes to rest) or `steer`
   * (into the running turn); an idle session ignores it and starts a turn.
   */
  async sendMessage(
    id: string,
    content: string,
    attachments?: SessionAttachment[],
    options?: Record<string, unknown>,
    delivery?: DeliveryMode,
  ): Promise<void> {
    await this.request(`/api/agent-sessions/${segment(id)}/messages`, {
      method: 'POST',
      body: json({
        content,
        ...(attachments?.length ? { attachments } : {}),
        options,
        ...(delivery ? { delivery } : {}),
      }),
    });
  }

  /**
   * Answer the question a session waits on: the option chosen and the
   * parameters the question asked for. A question that takes several options
   * (`HumanInputRequest.multiple`) is answered with the list of every option
   * chosen, and no parameters.
   */
  async provideInput(id: string, option: string | string[], params?: Record<string, unknown>): Promise<void> {
    await this.request(`/api/agent-sessions/${segment(id)}/input`, {
      method: 'POST', body: json(Array.isArray(option) ? { options: option } : { option, params }),
    });
  }

  async interruptSession(id: string, reason?: string): Promise<void> {
    await this.request(`/api/agent-sessions/${segment(id)}/interrupt`, {
      method: 'POST', body: json({ reason }),
    });
  }

  /** A compaction the session refused (mid-turn, nothing to summarise) answers `ok: false` with its reason. */
  async compactSession(id: string): Promise<{ ok: boolean; message: string }> {
    try {
      return await this.request(`/api/agent-sessions/${segment(id)}/compact`, { method: 'POST' });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) return { ok: false, message: err.message };
      throw err;
    }
  }

  /** Delete a session, live or stored (a chat or a workflow run). */
  async deleteSession(id: string): Promise<void> {
    await this.request(`/api/agent-sessions/${segment(id)}`, { method: 'DELETE' });
  }

  /**
   * Open a reflection chat on a session: a chat that reads its status and
   * whole history and can nudge it while it runs. Returns the new chat's id.
   */
  async reflectOnSession(
    id: string,
    params: { connectionId?: string; model?: string; effort?: string; title?: string } = {},
  ): Promise<string> {
    return (await this.request<{ sessionId: string }>(`/api/agent-sessions/${segment(id)}/reflect`, {
      method: 'POST', body: json(params),
    })).sessionId;
  }

  /** When a session started, its turns so far, what it runs on, and its project and task. */
  async getSessionInfo(id: string): Promise<SessionInfo> {
    return (await this.request<{ info: SessionInfo }>(`/api/agent-sessions/${segment(id)}/info`)).info;
  }

  /** The reflection chats opened on a session, newest first. */
  async listReflections(id: string): Promise<ReflectionSummary[]> {
    return (await this.request<{ reflections: ReflectionSummary[] }>(`/api/agent-sessions/${segment(id)}/reflections`)).reflections;
  }

  /**
   * Open a followup chat from a session on a chosen connection, with read-only
   * history tools for the previous session and an optional handoff note from
   * the previous model. Returns the new chat's id.
   */
  async followupSession(id: string, params: FollowupParams = {}): Promise<string> {
    return (await this.request<{ sessionId: string }>(`/api/agent-sessions/${segment(id)}/followup`, {
      method: 'POST', body: json(params),
    })).sessionId;
  }

  /** The followup chats opened from a session, newest first. */
  async listFollowups(id: string): Promise<FollowupSummary[]> {
    return (await this.request<{ followups: FollowupSummary[] }>(`/api/agent-sessions/${segment(id)}/followups`)).followups;
  }

  /** Take back a message a busy chat still holds; 404 once it was delivered or cannot be taken back. */
  async cancelQueuedMessage(id: string, queueId: string): Promise<void> {
    await this.request(`/api/agent-sessions/${segment(id)}/queue/${segment(queueId)}`, { method: 'DELETE' });
  }

  /**
   * Move a chat to another connection (and model). A running chat's turn is
   * stopped and it carries on on the new connection, given `note`.
   *
   * Without a `connectionId` only the model and effort change, on the
   * connection the chat already has: the one change a chat on a CLI
   * connection (a coding agent) takes, from its next turn.
   */
  async switchSessionConnection(
    id: string,
    connectionId: string | undefined,
    options: ConnectionSwitch = {},
  ): Promise<ConnectionSwitchResult> {
    return this.request(`/api/agent-sessions/${segment(id)}/connection`, {
      method: 'PATCH', body: json(connectionSwitchBody(connectionId, options)),
    });
  }

  /** Set, change or clear (state "off") a top-level chat's goal. */
  async setSessionGoal(id: string, change: { state: GoalState | 'off'; text?: string }): Promise<ChatGoal | null> {
    return (await this.request<{ goal: ChatGoal | null }>(`/api/agent-sessions/${segment(id)}/goal`, {
      method: 'PUT', body: json(change),
    })).goal;
  }

  /** Resume an interrupted workflow run from its saved snapshot. */
  async resumeSession(id: string): Promise<void> {
    await this.request(`/api/agent-sessions/${segment(id)}/resume`, { method: 'POST', body: '{}' });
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
  ): Promise<{ events: StoredSessionEvent[]; omitted: number }> {
    return this.request(`/api/agent-sessions/${segment(sessionId)}/runs/${segment(runId)}/events${query({ from: fromSeq, to: toSeq })}`);
  }

  /**
   * What came before a windowed replay: the `turns` user turns before
   * `before`, as an outline, oldest first, at most `events` of them; `more`
   * says whether anything is stored before `fromSeq`.
   */
  async getEarlierEvents(
    sessionId: string,
    before: number,
    turns: number,
    events?: number,
  ): Promise<{ events: StoredSessionEvent[]; fromSeq: number; more: boolean }> {
    return this.request(`/api/agent-sessions/${segment(sessionId)}/earlier${query({ before, turns, events })}`);
  }

  /** One event whole: a tool result or argument the outline cut short. */
  async getSessionEvent(sessionId: string, seq: number): Promise<StoredSessionEvent> {
    return this.request(`/api/agent-sessions/${segment(sessionId)}/events/${seq}`);
  }

  /** Every project and the sessions filed under it, or one project's (and task's) only. */
  async getWorkspaceOverview(scope?: { projectId: string; taskId?: string }): Promise<WorkspaceOverviewData> {
    return this.request(`/api/agent-sessions/overview${scope ? query({ projectId: scope.projectId, taskId: scope.taskId }) : ''}`);
  }

  /**
   * A short-lived ticket for one stream path, for a client whose stream
   * cannot carry headers (`EventSource`): the long-lived key never appears
   * in a URL.
   */
  async createStreamTicket(path: string): Promise<{ ticket: string; expiresAt: string }> {
    return this.request('/api/stream-tickets', { method: 'POST', body: json({ path }) });
  }

  // ---- chat history (stored chats) ----

  /**
   * Chats on file, newest first. Unlike {@link listSessions} it survives a
   * restart: what the server holds in memory then is empty, while every
   * transcript is still stored.
   */
  async getRecentChats(limit = 50): Promise<RecentChatSummary[]> {
    return (await this.request<{ sessions: RecentChatSummary[] }>(`/api/chat-history/sessions${query({ limit })}`)).sessions;
  }

  /**
   * The `roots` most recently active top-level chats and every session under
   * them. `limit` is for a server that predates `roots` (it ignores it):
   * enough rows that the chats are not crowded out by their own sub-sessions.
   */
  async getRecentChatTrees(roots: number): Promise<RecentChatSummary[]> {
    return (await this.request<{ sessions: RecentChatSummary[] }>(
      `/api/chat-history/sessions${query({ roots, limit: roots * 10 })}`,
    )).sessions;
  }

  /** Set a chat's title by hand. Returns the title the server stored (trimmed). */
  async setChatTitle(sessionId: string, title: string): Promise<string> {
    return (await this.request<{ title: string }>(`/api/chat-history/sessions/${segment(sessionId)}/title`, {
      method: 'PUT', body: json({ title }),
    })).title;
  }

  /** Have the default native connection's model title the chat from its transcript. */
  async generateChatTitle(sessionId: string): Promise<string> {
    return (await this.request<{ title: string }>(`/api/chat-history/sessions/${segment(sessionId)}/title`, {
      method: 'POST',
    })).title;
  }

  /**
   * Re-file a chat under another project or task. The knowledge already
   * recorded under the old task stays there: it was filed where it was true.
   */
  async setChatScope(sessionId: string, scope: Partial<WorkspaceScope>): Promise<WorkspaceScope> {
    return (await this.request<{ scope: WorkspaceScope }>(`/api/chat-history/sessions/${segment(sessionId)}/scope`, {
      method: 'PATCH', body: json(scope),
    })).scope;
  }

  /**
   * Repoint a chat's working directory (where its file and shell tools run).
   * Applies from its next turn and is kept for a resume. Returns the
   * directory the server stored.
   */
  async setSessionWorkingDirectory(sessionId: string, directory: string): Promise<string> {
    return (await this.request<{ directory: string }>(
      `/api/chat-history/sessions/${segment(sessionId)}/working-directory`,
      { method: 'PATCH', body: json({ directory }) },
    )).directory;
  }

  // ---- workflow history (stored workflow runs) ----

  /** Workflow runs on file, newest first; a restart leaves them out of {@link listSessions}. */
  async listRecentWorkflows(limit = 50): Promise<RecentWorkflowSummary[]> {
    return (await this.request<{ sessions: RecentWorkflowSummary[] }>(`/api/workflow-history/sessions${query({ limit })}`)).sessions;
  }

  /** One stored run, without its agent snapshot. */
  async getWorkflowExecution(executionId: string): Promise<RecentWorkflowSummary & Record<string, unknown>> {
    return (await this.request<{ execution: RecentWorkflowSummary & Record<string, unknown> }>(
      `/api/workflow-history/sessions/${segment(executionId)}`,
    )).execution;
  }

  // ---- projects and tasks (the user's grouping of their work) ----

  /**
   * Every project with its tasks attached. Archived rows are left out unless
   * asked for; archiving only hides a row, so a caller resolving a name to a
   * scope should ask for them.
   */
  async listProjects(includeArchived = false): Promise<ProjectWithTasks[]> {
    return (await this.request<{ projects: ProjectWithTasks[] }>(
      `/api/projects${includeArchived ? '?includeArchived=1' : ''}`,
    )).projects;
  }

  /** Creates the project and its built-in Default task in one call. */
  async createProject(name: string, description?: string, defaultDirectory?: string): Promise<ProjectWithTasks> {
    const r = await this.request<{ project: Project; tasks?: Task[] }>('/api/projects', {
      method: 'POST',
      body: json({ name, description, ...(defaultDirectory ? { defaultDirectory } : {}) }),
    });
    // The project and its Default task come back separately; callers want them together.
    return { ...r.project, tasks: r.tasks ?? [] };
  }

  /** `defaultDirectory: ''` clears the directory a chat filed under the project opens in. */
  async updateProject(id: string, changes: ScopeChanges & { defaultDirectory?: string }): Promise<Project> {
    return (await this.request<{ project: Project }>(`/api/projects/${segment(id)}`, {
      method: 'PATCH', body: json(changes),
    })).project;
  }

  /** Set (or clear with '') the directory a chat filed under the project opens in. */
  async setProjectDirectory(projectId: string, directory: string): Promise<Project> {
    return this.updateProject(projectId, { defaultDirectory: directory });
  }

  /** Close or open a project to session-to-session messages from outside it. */
  async setProjectRestricted(projectId: string, restricted: boolean): Promise<Project> {
    return this.updateProject(projectId, { restricted });
  }

  /** Set a project's or a task's work status fields. */
  async updateWorkStatus(kind: 'projects' | 'tasks', id: string, fields: WorkStatusFields): Promise<void> {
    await this.request(`/api/${kind}/${segment(id)}`, { method: 'PATCH', body: json(fields) });
  }

  /**
   * Delete a project, its tasks and the knowledge filed under them; its
   * sessions are re-filed, not deleted.
   *
   * `force` answers a 503 (the knowledge base was unreachable, so its entries
   * cannot be purged and would come back under a later project of the same
   * name). Never pass it without asking the user: that is why the server
   * refuses rather than deleting quietly.
   */
  async deleteProject(id: string, options: { force?: boolean } = {}): Promise<ScopeDeletionResult> {
    return this.request(`/api/projects/${segment(id)}${options.force ? '?force=1' : ''}`, { method: 'DELETE' });
  }

  /** Deletions that stopped part-way; the same DELETE finishes one, also after its registry entry is gone. */
  async listPendingDeletions(): Promise<PendingDeletion[]> {
    return (await this.request<{ pending?: PendingDeletion[] }>('/api/projects/deletions')).pending ?? [];
  }

  async createTask(projectId: string, name: string, description?: string): Promise<Task> {
    return (await this.request<{ task: Task }>(`/api/projects/${segment(projectId)}/tasks`, {
      method: 'POST', body: json({ name, description }),
    })).task;
  }

  async updateTask(id: string, changes: ScopeChanges): Promise<Task> {
    return (await this.request<{ task: Task }>(`/api/tasks/${segment(id)}`, {
      method: 'PATCH', body: json(changes),
    })).task;
  }

  /** As {@link deleteProject}, for one task. */
  async deleteTask(id: string, options: { force?: boolean } = {}): Promise<ScopeDeletionResult> {
    return this.request(`/api/tasks/${segment(id)}${options.force ? '?force=1' : ''}`, { method: 'DELETE' });
  }

  // ---- project files (the server's file system) ----

  /** The global default project directory (`PROJECT_ROOT`), or null. */
  async getProjectRoot(): Promise<string | null> {
    return (await this.request<{ path: string | null }>('/api/project-files/root')).path;
  }

  /** Set (or clear with null) the global default project directory. */
  async setProjectRoot(path: string | null): Promise<string | null> {
    return (await this.request<{ path: string | null }>('/api/project-files/root', {
      method: 'PUT', body: json({ path }),
    })).path;
  }

  /**
   * List a directory on the server. With `sessionId` the listing is confined
   * to that session's working directory (and starts there); without, it is
   * the directory picker and starts in the home directory.
   */
  async listProjectFiles(path?: string, sessionId?: string): Promise<ProjectListResult> {
    return this.request(`/api/project-files/list${query({ path, sessionId })}`);
  }

  /** Read one file inside a session's working directory. */
  async readProjectFile(path: string, sessionId: string): Promise<ProjectReadResult> {
    return this.request(`/api/project-files/read${query({ path, sessionId })}`);
  }

  /** A file's own bytes, inside a session's working directory, with the server's content type. */
  async openProjectFile(path: string, sessionId: string): Promise<Response> {
    return this.raw(`/api/project-files/raw${query({ path, sessionId })}`);
  }

  // ---- deliverables (files runs publish for the user) ----

  /** What a session's deliverables folder holds, newest first. Each `href` opens without credentials. */
  async listDeliverables(sessionId: string): Promise<DeliverablesList> {
    return this.request(`/api/deliverables${query({ sessionId })}`);
  }

  /** The link of a file in a session's deliverables folder, or null when it is not one. */
  async getDeliverableLink(sessionId: string, path: string): Promise<{ href: string; url: string } | null> {
    try {
      return await this.request<{ href: string; url: string }>(`/api/deliverables/link${query({ sessionId, path })}`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }

  /**
   * What the deliverables folders of every directory a project's chats ran in
   * hold (all projects without one), newest first.
   */
  async listRecentDeliverables(options: { projectId?: string; limit?: number } = {}): Promise<RecentDeliverables> {
    return this.request(`/api/deliverables/recent${query({ projectId: options.projectId, limit: options.limit })}`);
  }

  // ---- artifacts (folders runs keep up to date for the user) ----

  /** Artifacts on file, most recently updated first: one project's (with its tasks'), one task's, one scope's, or all. */
  async listArtifacts(
    options: { projectId?: string; taskId?: string; scope?: ArtifactScope; limit?: number } = {},
  ): Promise<ArtifactList> {
    return this.request(`/api/artifacts${query({ ...options })}`);
  }

  async getArtifactFiles(id: string): Promise<ArtifactFiles> {
    return this.request(`/api/artifacts/files${query({ id })}`);
  }

  /** Delete an artifact and everything in it. */
  async deleteArtifact(id: string): Promise<void> {
    await this.request(`/api/artifacts${query({ id })}`, { method: 'DELETE' });
  }

  // ---- dashboard ----

  /** Running and paused tasks across every project, and the activity of the last `hours`. */
  async getDashboard(hours = 24): Promise<DashboardData> {
    return this.request(`/api/dashboard${query({ hours })}`);
  }

  /** The dashboard's own coordinator chat, created on first use. */
  async getDashboardChat(): Promise<string> {
    return (await this.request<{ sessionId: string }>('/api/dashboard/chat', { method: 'POST', body: '{}' })).sessionId;
  }

  /** Start the dashboard chat over; returns the new chat's id. */
  async restartDashboardChat(currentSessionId: string): Promise<string> {
    return (await this.request<{ sessionId: string }>('/api/dashboard/chat/restart', {
      method: 'POST', body: json({ sessionId: currentSessionId }),
    })).sessionId;
  }

  /** Stop a task and everything running under it, recording where each stood. */
  async pauseTask(sessionId: string): Promise<TaskPauseRecord> {
    return (await this.request<{ pause: TaskPauseRecord }>(`/api/dashboard/tasks/${segment(sessionId)}/pause`, {
      method: 'POST', body: '{}',
    })).pause;
  }

  /** Resume a paused task; it is sent where it stood, plus the note. */
  async resumeTask(sessionId: string, note?: string): Promise<void> {
    await this.request(`/api/dashboard/tasks/${segment(sessionId)}/resume`, {
      method: 'POST', body: json(note ? { note } : {}),
    });
  }

  /** A quick status report on a task from the default native connection's model; the task is not touched. */
  async getTaskStatusReport(sessionId: string): Promise<TaskStatusReport> {
    return (await this.request<{ report: TaskStatusReport }>(`/api/dashboard/tasks/${segment(sessionId)}/status`, {
      method: 'POST', body: '{}',
    })).report;
  }

  // ---- appearance ----

  async getAppearance(): Promise<Appearance> {
    return this.request('/api/appearance');
  }

  /** Rename the instance (a blank title restores the default) or switch its color profile. */
  async updateAppearance(changes: { title?: string; activeProfile?: string }): Promise<Appearance> {
    return this.request('/api/appearance', { method: 'PUT', body: json(changes) });
  }

  async addColorProfile(profile: ColorProfileInput, activate = false): Promise<{ profile: ColorProfile; appearance: Appearance }> {
    return this.request('/api/appearance/profiles', { method: 'POST', body: json({ ...profile, activate }) });
  }

  async updateColorProfile(id: string, profile: ColorProfileInput): Promise<Appearance> {
    return this.request(`/api/appearance/profiles/${encodeURIComponent(id)}`, { method: 'PUT', body: json(profile) });
  }

  async deleteColorProfile(id: string): Promise<Appearance> {
    return this.request(`/api/appearance/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async proposePalettes(request: PaletteRequest, signal?: AbortSignal): Promise<PaletteProposals> {
    return this.request('/api/appearance/propose', { method: 'POST', body: json(request), ...(signal ? { signal } : {}) });
  }

  // ---- the research map ----

  async getResearchMap(): Promise<ResearchMapView> {
    return this.request('/api/research-map');
  }

  /** Have the default model draw the areas afresh; the answer comes at once, the map later. */
  async regroupResearchMap(): Promise<ResearchMapView> {
    return this.request('/api/research-map/regroup', { method: 'POST', body: '{}' });
  }

  async getResearchArea(id: string): Promise<AreaDetail> {
    return this.request(`/api/research-map/areas/${encodeURIComponent(id)}`);
  }

  /** Have the model divide an area into subgroups, in the background. */
  async splitResearchArea(id: string): Promise<ResearchMapView> {
    return this.request(`/api/research-map/areas/${encodeURIComponent(id)}/subgroups`, { method: 'POST', body: '{}' });
  }

  /** Have the default model write the area's note, in the background. */
  async writeResearchNote(id: string): Promise<AreaDetail> {
    return this.request(`/api/research-map/areas/${encodeURIComponent(id)}/note`, { method: 'POST', body: '{}' });
  }

  /** Open a chat that knows these areas and may work in their folders. */
  async startResearchChat(areas: string[], connectionId?: string): Promise<{ sessionId: string }> {
    return this.request('/api/research-map/chat', { method: 'POST', body: json({ areas, ...(connectionId ? { connectionId } : {}) }) });
  }

  // ---- scheduled jobs ----

  async listJobs(): Promise<JobList> {
    return this.request('/api/jobs');
  }

  async createJob(input: JobInput): Promise<Job> {
    return this.request('/api/jobs', { method: 'POST', body: json(input) });
  }

  async updateJob(id: string, changes: JobChanges): Promise<Job> {
    return this.request(`/api/jobs/${encodeURIComponent(id)}`, { method: 'PATCH', body: json(changes) });
  }

  async deleteJob(id: string): Promise<{ ok: true }> {
    return this.request(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /** Fire it now; its schedule stays. */
  async runJob(id: string): Promise<Job> {
    return this.request(`/api/jobs/${encodeURIComponent(id)}/run`, { method: 'POST', body: '{}' });
  }

  // ---- disk space ----

  async getDiskStatus(): Promise<DiskStatus> {
    return this.request('/api/disk');
  }

  /** Save the settings given and measure again. */
  async saveDiskSettings(patch: DiskConfigPatch): Promise<DiskStatus> {
    return this.request('/api/disk/config', { method: 'PUT', body: json(patch) });
  }

  /** Measure the disks again now. */
  async checkDisk(): Promise<DiskStatus> {
    return this.request('/api/disk/check', { method: 'POST', body: '{}' });
  }

  /** Start a disk cleanup now, of `device` or of the fullest disk. */
  async startDiskCleanup(device?: string): Promise<Omit<DiskCleanupRecord, 'status'>> {
    return this.request('/api/disk/cleanup', { method: 'POST', body: json(device ? { device } : {}) });
  }

  // ---- the mesh of connected instances ----

  async getMeshStatus(): Promise<MeshStatus> {
    return this.request('/api/mesh');
  }

  async saveMeshSettings(patch: MeshSettingsPatch): Promise<MeshStatus> {
    return this.request('/api/mesh/settings', { method: 'PUT', body: json(patch) });
  }

  /** Connect to an instance with a key it issued; answers once the first attempt has an outcome. */
  async addMeshPeer(peer: { url: string; apiKey: string }): Promise<MeshPeer> {
    return this.request('/api/mesh/peers', { method: 'POST', body: json(peer) });
  }

  async updateMeshPeer(id: string, patch: { url?: string; apiKey?: string; enabled?: boolean }): Promise<MeshPeer> {
    return this.request(`/api/mesh/peers/${encodeURIComponent(id)}`, { method: 'PUT', body: json(patch) });
  }

  async reconnectMeshPeer(id: string): Promise<MeshPeer> {
    return this.request(`/api/mesh/peers/${encodeURIComponent(id)}/connect`, { method: 'POST', body: '{}' });
  }

  async removeMeshPeer(id: string): Promise<void> {
    await this.request(`/api/mesh/peers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  /** Settle what one instance may do here; `execution: null` goes back to the general setting. */
  async updateMeshNode(id: string, patch: { execution?: MeshExecutionMode | null; blocked?: boolean }): Promise<MeshStatus> {
    return this.request(`/api/mesh/nodes/${encodeURIComponent(id)}`, { method: 'PUT', body: json(patch) });
  }

  async getMeshCatalog(node: string): Promise<MeshKnowledgeCatalog> {
    return this.request(`/api/mesh/nodes/${encodeURIComponent(node)}/knowledge`);
  }

  /** Ask one instance, or every one that shares its knowledge. Nothing is stored. */
  async queryMeshKnowledge(query: { question: string; instance?: string; topic?: string; limit?: number }): Promise<MeshAnswer[]> {
    return (await this.request<{ answers: MeshAnswer[] }>('/api/mesh/knowledge/query', { method: 'POST', body: json(query) })).answers;
  }

  /** Copy articles into this server's base: into a project, or as global entries without one. */
  async fetchMeshKnowledge(instance: string, selector: MeshKnowledgeSelector, projectId?: string): Promise<MeshKnowledgeImport> {
    return this.request('/api/mesh/knowledge/fetch', { method: 'POST', body: json({ instance, ...selector, ...(projectId ? { projectId } : {}) }) });
  }

  async startMeshJob(node: string, request: MeshJobRequest): Promise<MeshJobView> {
    return this.request(`/api/mesh/nodes/${encodeURIComponent(node)}/jobs`, { method: 'POST', body: json(request) });
  }

  /** A command on another instance; `wait` holds the answer up to that many seconds (30 at most) for its end. */
  async getMeshJob(node: string, job: string, options: { offset?: number; wait?: number } = {}): Promise<MeshJobView> {
    const query = new URLSearchParams(Object.entries(options).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
    return this.request(`/api/mesh/nodes/${encodeURIComponent(node)}/jobs/${encodeURIComponent(job)}?${query}`);
  }

  async cancelMeshJob(node: string, job: string): Promise<MeshJobView> {
    return this.request(`/api/mesh/nodes/${encodeURIComponent(node)}/jobs/${encodeURIComponent(job)}/cancel`, { method: 'POST', body: '{}' });
  }

  /** A command another instance runs here. */
  async getLocalMeshJob(job: string): Promise<Omit<MeshJobView, 'instance'>> {
    return this.request(`/api/mesh/jobs/${encodeURIComponent(job)}`);
  }

  async cancelLocalMeshJob(job: string): Promise<MeshJob> {
    return this.request(`/api/mesh/jobs/${encodeURIComponent(job)}/cancel`, { method: 'POST', body: '{}' });
  }

  // ---- updates from the upstream repository ----

  /** Where the server, its checkout and the upstream stand, as last checked (no fetch). */
  async getUpdateStatus(): Promise<UpdateStatus> {
    return this.request('/api/updates');
  }

  /** Fetch the upstream repository now and compare. */
  async checkForUpdates(): Promise<UpdateStatus> {
    return this.request('/api/updates/check', { method: 'POST', body: '{}' });
  }

  /** Save the update settings given. */
  async saveUpdateSettings(patch: UpdateConfigPatch): Promise<UpdateStatus> {
    return this.request('/api/updates/config', { method: 'PUT', body: json(patch) });
  }

  /** Update, rebuild and restart now; the status follows the run. */
  async startUpdate(): Promise<UpdateStatus> {
    return this.request('/api/updates/update', { method: 'POST', body: '{}' });
  }

  // ---- TODO lists (read only) ----

  /**
   * The list a session works in. The server resolves it (a delegate's is its
   * caller's), so a client never builds a list address: it reads `list` and
   * `scopes` from here.
   */
  async getTodoSnapshot(sessionId: string): Promise<TodoSnapshot> {
    return this.request(`/api/todos${query({ sessionId })}`);
  }

  /** One list by the address the server named for it (a task's or a project's list, from `scopes`). */
  async getTodoList(list: string): Promise<TodoSnapshot> {
    return this.request(`/api/todos/list${query({ list })}`);
  }

  // ---- knowledge base ----

  /**
   * Whether the engine is reachable. Every other knowledge route answers 503
   * when it is down, and "could not ask" must not read as "nothing on file";
   * this one never fails for that reason.
   */
  async getKnowledgeStatus(): Promise<KnowledgeAvailability> {
    return this.request('/api/knowledge/status');
  }

  /** What the knowledge base's last calls met; starts no engine. */
  async getKnowledgeHealth(): Promise<KnowledgeHealth> {
    return this.request('/api/knowledge/health');
  }

  /** Try the engine and a search by meaning now. */
  async checkKnowledgeHealth(): Promise<KnowledgeHealth> {
    return this.request('/api/knowledge/health/check', { method: 'POST' });
  }

  async listKnowledgeScopes(): Promise<KnowledgeScopeSummary[]> {
    return (await this.request<{ scopes: KnowledgeScopeSummary[] }>('/api/knowledge/scopes')).scopes;
  }

  async listKnowledgeTopics(filter: KnowledgeTopicFilter = {}): Promise<KnowledgeTopic[]> {
    return (await this.request<{ topics: KnowledgeTopic[] }>(`/api/knowledge/topics${query({ ...filter })}`)).topics;
  }

  async listKnowledgeEntries(entries: KnowledgeEntryQuery = {}): Promise<KnowledgeEntry[]> {
    return (await this.request<{ entries: KnowledgeEntry[] }>(`/api/knowledge/entries${query({
      ...entries,
      // The server tests for the string '1', not for the parameter's presence.
      includeSuperseded: entries.includeSuperseded ? '1' : undefined,
    })}`)).entries;
  }

  async getKnowledgeEntry(id: string): Promise<{ entry: KnowledgeEntry; relations: KnowledgeRelations }> {
    return this.request(`/api/knowledge/entries/${segment(id)}`);
  }

  /** Conflict entries nobody has settled yet: what the user owes a decision on. */
  async listKnowledgeConflicts(): Promise<KnowledgeEntry[]> {
    return (await this.request<{ entries: KnowledgeEntry[] }>('/api/knowledge/conflicts')).entries;
  }

  /** Correct or re-file an entry. The result is a new version; the old text stays on file as history. */
  async updateKnowledgeEntry(id: string, changes: KnowledgeEntryChanges): Promise<KnowledgeEntry> {
    return (await this.request<{ entry: KnowledgeEntry }>(`/api/knowledge/entries/${segment(id)}`, {
      method: 'PATCH', body: json(changes),
    })).entry;
  }

  /** Take an entry out of circulation, keeping it as superseded history. */
  async retireKnowledgeEntry(id: string, reason: string): Promise<KnowledgeEntry> {
    return (await this.request<{ entry: KnowledgeEntry }>(`/api/knowledge/entries/${segment(id)}`, {
      method: 'DELETE', body: json({ reason }),
    })).entry;
  }

  /** Destroy an entry and its history. Nothing brings it back; prefer retiring. */
  async deleteKnowledgeEntry(id: string): Promise<void> {
    await this.request(`/api/knowledge/entries/${segment(id)}?hard=1`, { method: 'DELETE' });
  }

  // ---- the server itself ----

  async getServerHealth(signal?: AbortSignal): Promise<ServerHealth> {
    return this.request('/api/health', { cache: 'no-store', ...(signal ? { signal } : {}) });
  }

  /** Top-level sessions that finished since `since`. */
  async getSessionCompletions(
    since?: string,
    signal?: AbortSignal,
  ): Promise<{ generatedAt: string; completions: CompletionNotice[] }> {
    return this.request(`/api/session-completions${query({ since })}`, signal ? { signal } : {});
  }

  /** Whether a restart is pending, and the boot that answers. */
  async getRestartStatus(): Promise<RestartStatus> {
    return this.request('/api/system/status');
  }

  /** Ask the server to restart itself; it answers before it goes. */
  async restartServer(signal?: AbortSignal): Promise<ServerRestart> {
    return this.request('/api/system/restart', { method: 'POST', body: '{}', ...(signal ? { signal } : {}) });
  }

  /** Each queued resource (the GPU, the NPU): who holds it, for how long, and who waits. */
  async getHardwareQueue(): Promise<HardwareQueueStatus[]> {
    return (await this.request<{ queues?: HardwareQueueStatus[] }>('/api/hardware-queue')).queues ?? [];
  }

  async getSelfImprovementInfo(): Promise<{ directory: string }> {
    return this.request('/api/self-improvement');
  }

  async startSelfImprovement(input: SelfImprovementRequest): Promise<{ sessionId: string }> {
    return this.request('/api/self-improvement', { method: 'POST', body: json(input) });
  }
}
