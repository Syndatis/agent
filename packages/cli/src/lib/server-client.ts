/**
 * Minimal client for the `@syndatis-agent/server` REST + SSE API.
 *
 * The TUI drives the SAME server sessions the desktop GUI and the VS Code
 * plugin do, so it sees the identical `SessionEvent` stream and can reduce it
 * with the shared `@syndatis-agent/session-view` model. That is the whole point:
 * one transcript model, three renderers — and a terminal that shows exactly what
 * the GUI shows, which makes display bugs debuggable from a shell.
 *
 * Auth mirrors the other clients: the server's `requireAuth` only accepts a raw
 * `x-api-key` when it matches SIDECAR_AUTH_TOKEN, so a DB-backed key is
 * exchanged at `POST /api/sessions` for an express-session cookie that
 * authorises every later call. Node's fetch has no cookie jar, so we keep the
 * cookie the login hands back and replay it ourselves.
 */

import {
  ApiError,
  SseFrameDecoder,
  SyndatisClient,
  type McpServerConfig,
  type Project,
  type ProjectWithTasks,
  type RecentChatSummary,
  type ScopeChanges,
  type ScopeDeletionResult,
  type SseFrame,
  type Task,
} from '@syndatis-agent/api-client';
import type { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import type { ConnectionConfig, ConnectionModalities } from '@syndatis-agent/core/types/connection';
import type {
  AgentLogin,
  AgentStatusReport,
  ChatGoal,
  DashboardData,
  ExecutorModelCatalog,
  GoalState,
  SessionAttachment,
  SessionEvent,
  SessionSnapshot,
  TaskExecutor,
  TaskPauseRecord,
  TaskStatusReport,
} from '@syndatis-agent/session-view';

import type {
  ArtifactFiles,
  ArtifactList,
  ArtifactScope,
  DeliverablesList,
  DiskCleanupRecord,
  DiskConfigPatch,
  DiskStatus,
  HardwareQueueStatus,
  NativeDefault,
  RecentDeliverables,
  RecentWorkflowSummary,
  RestartStatus,
  RestartTicket,
  ServerHealth,
  TodoInvalidation,
  TodoSnapshot,
} from './wire-types.js';

export { ApiError } from '@syndatis-agent/api-client';
export type {
  McpServerConfig,
  Project,
  ProjectWithTasks,
  RecentChatSummary,
  ScopeChanges,
  ScopeDeletionResult,
  Task,
} from '@syndatis-agent/api-client';

export interface ServerClientOptions {
  baseUrl: string;
  apiKey: string;
  /** Where the key came from, named when the server refuses it. */
  keySource?: string;
}

/** A raw event off the session stream, as the shared reducer consumes it. */
export type ServerSessionEvent = SessionEvent;

/** A persona as the detail endpoint returns it. */
export interface PersonaDetail {
  id: string;
  name?: string;
  description?: string;
  connectionId?: string;
  mcpServers?: string[];
  nativePlugins?: string[];
  workflows?: Array<{ workflowId: string; pinnedParams?: Record<string, unknown> }>;
}

export type CreateSessionParams =
  | {
      type: 'chat';
      connectionId?: string;
      personaId?: string;
      systemPrompt?: string;
      title?: string;
      projectDirectory?: string;
      /**
       * The body of work this session belongs to, and the knowledge scope its
       * tool calls read and write — NOT the directory it runs in, which is
       * `projectDirectory`. Omitted, the server files it under General /
       * Default.
       */
      projectId?: string;
      taskId?: string;
      mcpServers?: string[];
      nativePlugins?: string[];
      workflows?: Array<{ workflowId: string; pinnedParams?: Record<string, unknown> }>;
    }
  | {
      type: 'workflow';
      workflowId?: string;
      workflowPath?: string;
      params?: Record<string, unknown>;
      title?: string;
      connectionId?: string;
      projectId?: string;
      taskId?: string;
      descriptiveMode?: boolean;
      iterative?: boolean;
    };

export class ServerClient {
  private baseUrl = '';
  private apiKey = '';
  private keySource: string | undefined;
  private sessionCookie: string | undefined;
  private loginAttempt: Promise<void> | undefined;
  private readonly api: SyndatisClient;
  /** Where the server is: known, or found (and started) on first use. */
  private readonly locate: () => Promise<ServerClientOptions>;
  private located: Promise<void> | undefined;

  /**
   * `opts` names the server, or is a function that finds it (see
   * `server-discovery.ts`); that runs once, on the first request.
   */
  constructor(opts: ServerClientOptions | (() => Promise<ServerClientOptions>)) {
    this.locate = typeof opts === 'function' ? opts : async () => opts;
    this.api = new SyndatisClient((path, init) => this.authenticatedFetch(path, init));
  }

  /** Find the server once; a failure is retried by the next call. */
  private async target(): Promise<void> {
    if (!this.located) {
      this.located = this.locate()
        .then((found) => {
          this.baseUrl = found.baseUrl.replace(/\/+$/, '');
          this.apiKey = found.apiKey;
          this.keySource = found.keySource;
        })
        .catch((err: unknown) => {
          this.located = undefined;
          throw err;
        });
    }
    return this.located;
  }

  /** The server's base URL, once found. */
  async url(): Promise<string> {
    await this.target();
    return this.baseUrl;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { 'x-api-key': this.apiKey, ...extra };
    if (this.sessionCookie) h.cookie = this.sessionCookie;
    return h;
  }

  /** Exchange the api key for a session cookie. Idempotent and memoised. */
  async login(): Promise<void> {
    if (!this.loginAttempt) {
      this.loginAttempt = (async () => {
        await this.target();
        if (!this.apiKey) {
          throw new ApiError(`no API key for the server at ${this.baseUrl}: pass --api-key or set SYNDATIS_API_KEY.`, 401);
        }
        const res = await fetch(`${this.baseUrl}/api/sessions`, {
          method: 'POST',
          headers: this.headers({ 'content-type': 'application/json' }),
        });
        const body = (await res.json().catch(() => null)) as { sessionCookie?: string; error?: string } | null;
        if (!res.ok) {
          const from = this.keySource ? ` (the key from ${this.keySource})` : '';
          throw new ApiError(`login failed: ${body?.error ?? `HTTP ${res.status}`}${from}`, res.status, body);
        }
        if (typeof body?.sessionCookie === 'string' && body.sessionCookie) {
          this.sessionCookie = body.sessionCookie;
        }
      })().catch((err: unknown) => {
        // Reset so a later call can retry against a restarted server.
        this.loginAttempt = undefined;
        throw err;
      });
    }
    return this.loginAttempt;
  }

  private invalidateLogin(): void {
    this.sessionCookie = undefined;
    this.loginAttempt = undefined;
  }

  /** Fetch with the current cookie and perform one fresh login on a 401. */
  private async authenticatedFetch(path: string, init: RequestInit = {}): Promise<Response> {
    await this.login();
    const send = () => fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: this.headers({ ...(init.headers as Record<string, string> | undefined) }),
    });
    let res = await send();
    if (res.status === 401) {
      this.invalidateLogin();
      await this.login();
      res = await send();
    }
    return res;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    return this.api.request<T>(path, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init.headers as object) },
    });
  }

  // ---- catalogues ----

  /**
   * Personas, including each one's `connectionId`. Note the shipped personas set
   * it to `''` to mean "unset — track whatever the server default is" rather
   * than pinning a copy that goes stale, so callers must treat empty as absent.
   */
  async listPersonas(): Promise<
    Array<{ id: string; name?: string; description?: string; connectionId?: string }>
  > {
    const r = await this.request<{
      personas: Array<{ id: string; name?: string; description?: string; connectionId?: string }>;
    }>('/api/personas');
    return r.personas ?? [];
  }

  async listWorkflows(): Promise<Array<{ id: string; config?: WorkflowConfigLike }>> {
    const r = await this.request<{ workflows: Array<{ id: string; config?: WorkflowConfigLike }> }>(
      '/api/workflows',
    );
    return r.workflows ?? [];
  }

  /** `active: false` marks a deactivated connection (kept, but nothing new runs on it). */
  async listConnections(): Promise<Array<{ id: string; name?: string; provider?: string; model?: string; active?: boolean }>> {
    const r = await this.request<{
      connections: Array<{ id: string; name?: string; provider?: string; model?: string; active?: boolean }>;
    }>('/api/connections');
    return r.connections ?? [];
  }

  /**
   * One persona in full. The LIST endpoint omits `nativePlugins` and
   * `workflows`, so a launcher has to fetch the persona itself — without those
   * the session is created with no tools at all.
   */
  async getPersona(id: string): Promise<PersonaDetail> {
    const r = await this.request<{ persona: PersonaDetail }>(
      `/api/personas/${encodeURIComponent(id)}`,
    );
    return r.persona ?? (r as unknown as PersonaDetail);
  }

  /**
   * The starred connection the server falls back to. It is NOT a flag on the
   * listed connections — it lives behind its own endpoint — so a picker that
   * wants to pre-select the default has to ask for it separately.
   */
  async getDefaultConnectionId(): Promise<string | undefined> {
    const r = await this.request<{ id: string | null }>('/api/connections/default');
    return r.id ?? undefined;
  }

  // ---- connections (stored by the server, in ~/.synagent/connections) ----

  /** Every connection in full. */
  async listConnectionConfigs(): Promise<ConnectionConfig[]> {
    const r = await this.request<{ connections: ConnectionConfig[] }>('/api/connections');
    return r.connections ?? [];
  }

  /** One connection, or null when there is none by that id. */
  async findConnection(id: string): Promise<ConnectionConfig | null> {
    return orNull(this.request<{ connection: ConnectionConfig }>(`/api/connections/${encodeURIComponent(id)}`).then((r) => r.connection));
  }

  /** Create a connection (the caller names its id); the server probes what input it takes. */
  async createConnection(config: ConnectionConfig): Promise<ConnectionConfig> {
    const r = await this.request<{ connection: ConnectionConfig }>('/api/connections', {
      method: 'POST',
      body: JSON.stringify(config),
    });
    return r.connection;
  }

  /** Change some of a connection's fields; null when there is none by that id. */
  async updateConnection(id: string, updates: Partial<ConnectionConfig>): Promise<ConnectionConfig | null> {
    return orNull(
      this.request<{ connection: ConnectionConfig }>(`/api/connections/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(updates),
      }).then((r) => r.connection),
    );
  }

  /** False when there was none by that id. */
  async deleteConnection(id: string): Promise<boolean> {
    return (await orNull(this.request(`/api/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(() => true))) ?? false;
  }

  async duplicateConnection(id: string, newName?: string): Promise<ConnectionConfig | null> {
    return orNull(
      this.request<{ connection: ConnectionConfig }>(`/api/connections/${encodeURIComponent(id)}/duplicate`, {
        method: 'POST',
        body: JSON.stringify(newName ? { newName } : {}),
      }).then((r) => r.connection),
    );
  }

  /**
   * Test a connection as configured: a model connection is sent a request; a
   * Claude Code / Codex one is asked whether its CLI is signed in.
   */
  async testConnection(
    config: ConnectionConfig,
  ): Promise<{ success: boolean; error?: string; response?: string; modalities?: ConnectionModalities; auth?: AgentStatusReport['auth'] }> {
    return this.request('/api/connections/test', { method: 'POST', body: JSON.stringify(config) });
  }

  /** Activate or deactivate (kept, but nothing new runs on it); null when there is none by that id. */
  async setConnectionActive(id: string, active: boolean): Promise<ConnectionConfig | null> {
    return orNull(
      this.request<{ connection: ConnectionConfig }>(`/api/connections/${encodeURIComponent(id)}/active`, {
        method: 'PUT',
        body: JSON.stringify({ active }),
      }).then((r) => r.connection),
    );
  }

  async exportConnection(id: string): Promise<string> {
    return (await this.request<{ json: string }>(`/api/connections/${encodeURIComponent(id)}/export`)).json;
  }

  async importConnection(json: string): Promise<ConnectionConfig> {
    const r = await this.request<{ connection: ConnectionConfig }>('/api/connections/import', {
      method: 'POST',
      body: JSON.stringify({ json }),
    });
    return r.connection;
  }

  // ---- personas (stored by the server, in ~/.synagent/personas) ----

  async listPersonaConfigs(): Promise<PersonaConfig[]> {
    const r = await this.request<{ personas: PersonaConfig[] }>('/api/personas');
    return r.personas ?? [];
  }

  async findPersona(id: string): Promise<PersonaConfig | null> {
    return orNull(this.request<{ persona: PersonaConfig }>(`/api/personas/${encodeURIComponent(id)}`).then((r) => r.persona));
  }

  /** Create a persona (the caller names its id); a `systemPrompt` is saved to its prompt file. */
  async createPersona(config: PersonaConfig): Promise<PersonaConfig> {
    const r = await this.request<{ persona: PersonaConfig }>('/api/personas', { method: 'POST', body: JSON.stringify(config) });
    return r.persona;
  }

  async updatePersona(id: string, updates: Partial<PersonaConfig>): Promise<PersonaConfig | null> {
    return orNull(
      this.request<{ persona: PersonaConfig }>(`/api/personas/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(updates),
      }).then((r) => r.persona),
    );
  }

  async deletePersona(id: string): Promise<boolean> {
    return (await orNull(this.request(`/api/personas/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(() => true))) ?? false;
  }

  async duplicatePersona(id: string, newName?: string): Promise<PersonaConfig | null> {
    return orNull(
      this.request<{ persona: PersonaConfig }>(`/api/personas/${encodeURIComponent(id)}/duplicate`, {
        method: 'POST',
        body: JSON.stringify(newName ? { newName } : {}),
      }).then((r) => r.persona),
    );
  }

  /** The persona's system prompt (from its prompt file or inline), or null when it has none. */
  async getPersonaPrompt(id: string): Promise<string | null> {
    return orNull(this.request<{ prompt: string }>(`/api/personas/${encodeURIComponent(id)}/prompt`).then((r) => r.prompt));
  }

  async exportPersona(id: string): Promise<string> {
    return (await this.request<{ json: string }>(`/api/personas/${encodeURIComponent(id)}/export`)).json;
  }

  async importPersona(json: string): Promise<PersonaConfig> {
    const r = await this.request<{ persona: PersonaConfig }>('/api/personas/import', { method: 'POST', body: JSON.stringify({ json }) });
    return r.persona;
  }

  // ---- projects and tasks ----

  /**
   * The workspace registry, each project with its tasks already attached.
   * Archived rows are hidden unless asked for — but a caller RESOLVING a
   * `--project`/`--task` flag should ask for them anyway: archiving only hides
   * a row from the default view, so filing a session into an archived project
   * is legal and must not read as "unknown project".
   */
  async listProjects(opts: { includeArchived?: boolean } = {}): Promise<ProjectWithTasks[]> {
    const query = opts.includeArchived ? '?includeArchived=1' : '';
    const r = await this.request<{ projects: ProjectWithTasks[] }>(`/api/projects${query}`);
    return r.projects ?? [];
  }

  /** Creates the project and its built-in `Default` task in one call. */
  async createProject(input: { name: string; description?: string; defaultDirectory?: string }): Promise<ProjectWithTasks> {
    const r = await this.request<{ project: ProjectWithTasks; tasks: Task[] }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return { ...r.project, tasks: r.tasks ?? [] };
  }

  async createTask(
    projectId: string,
    input: { name: string; description?: string },
  ): Promise<Task> {
    const r = await this.request<{ task: Task }>(
      `/api/projects/${encodeURIComponent(projectId)}/tasks`,
      { method: 'POST', body: JSON.stringify(input) },
    );
    return r.task;
  }

  /** `defaultDirectory: ''` clears the directory a chat filed under the project opens in. */
  async updateProject(id: string, changes: ScopeChanges & { defaultDirectory?: string }): Promise<Project> {
    const r = await this.request<{ project: Project }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(changes),
    });
    return r.project;
  }

  async updateTask(id: string, changes: ScopeChanges): Promise<Task> {
    const r = await this.request<{ task: Task }>(`/api/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(changes),
    });
    return r.task;
  }

  /**
   * `force` skips the knowledge purge rather than aborting on it. Without it
   * an unreachable knowledge base answers 503 and NOTHING is removed, which is
   * the safe half: scope ids come from names, so a project deleted while the
   * engine was down and recreated under the same name would inherit the old
   * entries.
   */
  async deleteProject(id: string, opts: { force?: boolean } = {}): Promise<ScopeDeletionResult> {
    return this.request<ScopeDeletionResult>(
      `/api/projects/${encodeURIComponent(id)}${opts.force ? '?force=1' : ''}`,
      { method: 'DELETE' },
    );
  }

  async deleteTask(id: string, opts: { force?: boolean } = {}): Promise<ScopeDeletionResult> {
    return this.request<ScopeDeletionResult>(
      `/api/tasks/${encodeURIComponent(id)}${opts.force ? '?force=1' : ''}`,
      { method: 'DELETE' },
    );
  }

  // ---- sessions ----

  /**
   * Recent chats, newest first, each carrying the project and task it is filed
   * under. Rows written before those columns existed carry neither and read as
   * General / Default.
   */
  async listRecentChats(limit = 50): Promise<RecentChatSummary[]> {
    const r = await this.request<{ sessions: RecentChatSummary[] }>(
      `/api/chat-history/sessions?limit=${encodeURIComponent(String(limit))}`,
    );
    return r.sessions ?? [];
  }

  async createSession(params: CreateSessionParams): Promise<string> {
    const r = await this.request<{ sessionId: string }>('/api/agent-sessions', {
      method: 'POST',
      body: JSON.stringify(params),
    });
    return r.sessionId;
  }

  async getSession(id: string): Promise<SessionSnapshotLike> {
    const r = await this.request<{ session: SessionSnapshotLike }>(
      `/api/agent-sessions/${encodeURIComponent(id)}`,
    );
    return r.session;
  }

  /**
   * `attachments` ride the body only when there are any: the server checks
   * the array (10 files, 8 MB each, 20 MB in all) and answers 400 otherwise.
   */
  async sendMessage(id: string, content: string, attachments?: SessionAttachment[]): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      body: JSON.stringify(attachments && attachments.length > 0 ? { content, attachments } : { content }),
    });
  }

  async provideInput(id: string, payload: Record<string, unknown>): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/input`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async interrupt(id: string, reason?: string): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/interrupt`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  /**
   * Stream a session's events until the server closes the stream or `signal`
   * aborts. Yields events in wire order so the caller can fold them straight
   * into the shared reducer. `outline` asks for the outline replay the
   * desktop opens with: finished subagent runs folded to their start and end,
   * long tool results cut.
   */
  async *streamSession(
    id: string,
    signal?: AbortSignal,
    options: { outline?: boolean } = {},
  ): AsyncGenerator<ServerSessionEvent, void, void> {
    const path = `/api/agent-sessions/${encodeURIComponent(id)}/stream${options.outline ? '?outline=1' : ''}`;
    for await (const frame of this.sse(path, signal)) {
      const event = sessionEventFromFrame(frame);
      if (event) yield event;
    }
  }

  /**
   * `{list, rev}` invalidations for TODO lists, by the addresses the server
   * named. Every connection opens with each list's current revision, so a
   * consumer compares and reloads; nothing else is sent.
   */
  async *streamTodoInvalidations(
    lists: string[],
    signal?: AbortSignal,
  ): AsyncGenerator<TodoInvalidation, void, void> {
    const query = new URLSearchParams();
    for (const list of lists) query.append('list', list);
    for await (const frame of this.sse(`/api/todos/stream?${query.toString()}`, signal)) {
      if (!frame.data) continue;
      try {
        const parsed = JSON.parse(frame.data) as Partial<TodoInvalidation>;
        if (typeof parsed.list === 'string' && typeof parsed.rev === 'number') {
          yield { list: parsed.list, rev: parsed.rev };
        }
      } catch {
        // not a frame of ours
      }
    }
  }

  /**
   * Server-sent frames from `path`, reconnecting with `Last-Event-ID` (when
   * the frames carry numeric ids) until `signal` aborts. A 400, 403 or 404 is
   * thrown: retrying would get the same answer.
   */
  private async *sse(path: string, signal?: AbortSignal): AsyncGenerator<SseFrame, void, void> {
    let lastEventId: number | undefined;
    let reconnectDelay = 250;

    while (!signal?.aborted) {
      const headers: Record<string, string> = { accept: 'text/event-stream' };
      if (lastEventId !== undefined) headers['last-event-id'] = String(lastEventId);
      try {
        const res = await this.authenticatedFetch(path, { headers, signal });
        if (!res.ok || !res.body) {
          throw new ApiError(`stream failed: HTTP ${res.status}`, res.status);
        }

        reconnectDelay = 250;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const frameDecoder = new SseFrameDecoder();
        while (!signal?.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const frame of frameDecoder.push(decoder.decode(value, { stream: true }))) {
            if (frame.id && /^\d+$/.test(frame.id)) lastEventId = Number(frame.id);
            yield frame;
          }
        }
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) return;
        if (error instanceof ApiError && [400, 403, 404].includes(error.status)) throw error;
      }

      if (signal?.aborted) return;
      await abortableDelay(reconnectDelay, signal);
      reconnectDelay = Math.min(reconnectDelay * 2, 5_000);
    }
  }

  // ---- one session ----

  /** On-demand compaction of a chat's context. `ok: false` says why nothing was done. */
  async compactSession(id: string): Promise<{ ok: boolean; message: string }> {
    const res = await this.authenticatedFetch(`/api/agent-sessions/${encodeURIComponent(id)}/compact`, { method: 'POST' });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; message?: string; error?: string } | null;
    // 409 carries the reason the compaction was refused; it is an answer, not a failure.
    if (res.status === 409 && body && typeof body.message === 'string') return { ok: false, message: body.message };
    if (!res.ok) throw new ApiError(body?.error ?? `HTTP ${res.status}`, res.status, body);
    return { ok: body?.ok ?? true, message: body?.message ?? '' };
  }

  /**
   * Move a chat to another connection, or change only its model and effort
   * (no `connectionId`: the one change a Claude Code / Codex chat takes).
   * `null` for model or effort puts it back to the default; a key left out is unchanged.
   */
  async switchConnection(
    id: string,
    change: { connectionId?: string; model?: string | null; effort?: string | null; note?: string },
  ): Promise<{ ok: true; connectionId?: string; model?: string; effort?: string; continued: boolean }> {
    return this.request(`/api/agent-sessions/${encodeURIComponent(id)}/connection`, {
      method: 'PATCH',
      body: JSON.stringify({
        ...(change.connectionId ? { connectionId: change.connectionId } : {}),
        ...(change.model !== undefined ? { model: change.model } : {}),
        ...(change.effort !== undefined ? { effort: change.effort } : {}),
        ...(change.note ? { note: change.note } : {}),
      }),
    });
  }

  /** Set, change or clear (`off`) a top-level chat's goal. */
  async setGoal(id: string, change: { state: GoalState | 'off'; text?: string }): Promise<ChatGoal | null> {
    const r = await this.request<{ goal: ChatGoal | null }>(`/api/agent-sessions/${encodeURIComponent(id)}/goal`, {
      method: 'PUT',
      body: JSON.stringify(change),
    });
    return r.goal ?? null;
  }

  /** Resume an interrupted workflow run from its saved snapshot. */
  async resumeWorkflow(id: string): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/resume`, { method: 'POST', body: '{}' });
  }

  /** Delete a session, live or stored (a chat or a workflow run). */
  async deleteSession(id: string): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async setTitle(id: string, title: string): Promise<string> {
    const r = await this.request<{ title: string }>(`/api/chat-history/sessions/${encodeURIComponent(id)}/title`, {
      method: 'PUT',
      body: JSON.stringify({ title }),
    });
    return r.title;
  }

  /** Have the default native connection's model title the chat. */
  async generateTitle(id: string): Promise<string> {
    const r = await this.request<{ title: string }>(`/api/chat-history/sessions/${encodeURIComponent(id)}/title`, {
      method: 'POST',
    });
    return r.title;
  }

  /** Repoint where a chat's file and shell tools work; applies from its next turn. */
  async setWorkingDirectory(id: string, directory: string): Promise<string> {
    const r = await this.request<{ directory: string }>(
      `/api/chat-history/sessions/${encodeURIComponent(id)}/working-directory`,
      { method: 'PATCH', body: JSON.stringify({ directory }) },
    );
    return r.directory;
  }

  /** The steps of a subagent run the outline replay folded (`collapsed: {fromSeq, toSeq}`). */
  async getRunEvents(
    id: string,
    runId: string,
    fromSeq: number,
    toSeq: number,
  ): Promise<{ events: Array<{ seq: number; event: SessionEvent }>; omitted: number }> {
    const query = new URLSearchParams({ from: String(fromSeq), to: String(toSeq) });
    return this.request(
      `/api/agent-sessions/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/events?${query.toString()}`,
    );
  }

  /** One event whole: a tool result or argument the outline cut short. */
  async getSessionEvent(id: string, seq: number): Promise<{ seq: number; event: SessionEvent }> {
    return this.request(`/api/agent-sessions/${encodeURIComponent(id)}/events/${seq}`);
  }

  /** The models and efforts an executor offers (Claude Code, Codex), as the server's catalog has them. */
  async getExecutorModels(executor: TaskExecutor, connectionId?: string): Promise<ExecutorModelCatalog> {
    const query = connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : '';
    return this.request(`/api/executors/${encodeURIComponent(executor)}/models${query}`);
  }

  /** Workflow runs, newest first. */
  async listRecentWorkflows(limit = 50): Promise<RecentWorkflowSummary[]> {
    const r = await this.request<{ sessions: RecentWorkflowSummary[] }>(
      `/api/workflow-history/sessions?limit=${encodeURIComponent(String(limit))}`,
    );
    return r.sessions ?? [];
  }

  // ---- TODO lists (read only) ----

  /** The list a session works in (a delegate's is its caller's), with the lists it can look at. */
  async getTodoSnapshot(sessionId: string): Promise<TodoSnapshot> {
    return this.request(`/api/todos?sessionId=${encodeURIComponent(sessionId)}`);
  }

  /** One list by the address the server named for it. */
  async getTodoList(list: string): Promise<TodoSnapshot> {
    return this.request(`/api/todos/list?list=${encodeURIComponent(list)}`);
  }

  // ---- deliverables and artifacts ----

  async listDeliverables(sessionId: string): Promise<DeliverablesList> {
    return this.request(`/api/deliverables?${new URLSearchParams({ sessionId }).toString()}`);
  }

  async listRecentDeliverables(options: { projectId?: string; limit?: number } = {}): Promise<RecentDeliverables> {
    const query = new URLSearchParams();
    if (options.projectId) query.set('projectId', options.projectId);
    if (options.limit) query.set('limit', String(options.limit));
    const qs = query.toString();
    return this.request(`/api/deliverables/recent${qs ? `?${qs}` : ''}`);
  }

  async listArtifacts(
    options: { projectId?: string; taskId?: string; scope?: ArtifactScope; limit?: number } = {},
  ): Promise<ArtifactList> {
    const query = new URLSearchParams();
    if (options.projectId) query.set('projectId', options.projectId);
    if (options.taskId) query.set('taskId', options.taskId);
    if (options.scope) query.set('scope', options.scope);
    if (options.limit) query.set('limit', String(options.limit));
    const qs = query.toString();
    return this.request(`/api/artifacts${qs ? `?${qs}` : ''}`);
  }

  async getArtifactFiles(id: string): Promise<ArtifactFiles> {
    return this.request(`/api/artifacts/files?${new URLSearchParams({ id }).toString()}`);
  }

  async deleteArtifact(id: string): Promise<void> {
    await this.request(`/api/artifacts?${new URLSearchParams({ id }).toString()}`, { method: 'DELETE' });
  }

  // ---- dashboard ----

  async getDashboard(hours = 24): Promise<DashboardData> {
    return this.request(`/api/dashboard?hours=${encodeURIComponent(String(hours))}`);
  }

  /** The dashboard's own coordinator chat, created on first use. */
  async getDashboardChat(): Promise<string> {
    const r = await this.request<{ sessionId: string }>('/api/dashboard/chat', { method: 'POST', body: '{}' });
    return r.sessionId;
  }

  async pauseTask(sessionId: string): Promise<TaskPauseRecord> {
    const r = await this.request<{ pause: TaskPauseRecord }>(
      `/api/dashboard/tasks/${encodeURIComponent(sessionId)}/pause`,
      { method: 'POST', body: '{}' },
    );
    return r.pause;
  }

  async resumeTask(sessionId: string, note?: string): Promise<void> {
    await this.request(`/api/dashboard/tasks/${encodeURIComponent(sessionId)}/resume`, {
      method: 'POST',
      body: JSON.stringify(note ? { note } : {}),
    });
  }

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

  /** Save the settings given (`connectionId: null` = the default connection) and measure again. */
  async saveDiskSettings(patch: DiskConfigPatch): Promise<DiskStatus> {
    return this.request('/api/disk/config', { method: 'PUT', body: JSON.stringify(patch) });
  }

  /** Measure the disks again now. */
  async checkDisk(): Promise<DiskStatus> {
    return this.request('/api/disk/check', { method: 'POST', body: '{}' });
  }

  /** Start a cleanup now, of `device` or of the fullest disk. */
  async startDiskCleanup(device?: string): Promise<DiskCleanupRecord> {
    return this.request('/api/disk/cleanup', { method: 'POST', body: JSON.stringify(device ? { device } : {}) });
  }

  // ---- connections (what the server holds: the defaults, CLI sign-in) ----

  /** Star a connection as the server default, or clear the star with null. */
  async setDefaultConnectionId(id: string | null): Promise<string | undefined> {
    const r = await this.request<{ id: string | null }>('/api/connections/default', {
      method: 'PUT',
      body: JSON.stringify({ id }),
    });
    return r.id ?? undefined;
  }

  async getDefaultNativeConnection(): Promise<NativeDefault> {
    return this.request('/api/connections/default-native');
  }

  async setDefaultNativeConnectionId(id: string | null): Promise<NativeDefault> {
    return this.request('/api/connections/default-native', { method: 'PUT', body: JSON.stringify({ id }) });
  }

  /** Whether a Claude Code / Codex connection is signed in, and its plan usage with `usage`. */
  async getAgentStatus(id: string, options: { usage?: boolean } = {}): Promise<AgentStatusReport> {
    return this.request(`/api/connections/${encodeURIComponent(id)}/agent${options.usage ? '?usage=1' : ''}`);
  }

  async startAgentLogin(id: string): Promise<AgentLogin> {
    const r = await this.request<{ login: AgentLogin }>(`/api/connections/${encodeURIComponent(id)}/agent/login`, {
      method: 'POST',
      body: '{}',
    });
    return r.login;
  }

  async getAgentLogin(id: string, loginId: string): Promise<AgentLogin> {
    const r = await this.request<{ login: AgentLogin }>(
      `/api/connections/${encodeURIComponent(id)}/agent/login/${encodeURIComponent(loginId)}`,
    );
    return r.login;
  }

  async cancelAgentLogin(id: string, loginId: string): Promise<AgentLogin> {
    const r = await this.request<{ login: AgentLogin }>(
      `/api/connections/${encodeURIComponent(id)}/agent/login/${encodeURIComponent(loginId)}`,
      { method: 'DELETE' },
    );
    return r.login;
  }

  // ---- MCP servers ----

  async listMcpServers(): Promise<McpServerConfig[]> {
    return (await this.api.getMcpServers()) ?? [];
  }

  async getMcpServer(name: string): Promise<McpServerConfig> {
    const r = await this.request<{ server: McpServerConfig }>(`/api/mcp-servers/${encodeURIComponent(name)}`);
    return r.server;
  }

  async saveMcpServer(config: McpServerConfig): Promise<McpServerConfig> {
    const r = await this.request<{ server: McpServerConfig }>('/api/mcp-servers', {
      method: 'POST',
      body: JSON.stringify(config),
    });
    return r.server;
  }

  async updateMcpServer(name: string, updates: Partial<McpServerConfig>): Promise<McpServerConfig> {
    const r = await this.request<{ server: McpServerConfig }>(`/api/mcp-servers/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify(updates),
    });
    return r.server;
  }

  async deleteMcpServer(name: string): Promise<void> {
    await this.request(`/api/mcp-servers/${encodeURIComponent(name)}`, { method: 'DELETE' });
  }

  async duplicateMcpServer(name: string, newName?: string): Promise<McpServerConfig> {
    const r = await this.request<{ server: McpServerConfig }>(
      `/api/mcp-servers/${encodeURIComponent(name)}/duplicate`,
      { method: 'POST', body: JSON.stringify(newName ? { newName } : {}) },
    );
    return r.server;
  }

  /**
   * Connect to a server as configured and list its tools. A server that does
   * not connect answers 502 with the reason; that is a test result, not an
   * error of the call.
   */
  async testMcpServer(config: McpServerConfig): Promise<{ ok: boolean; toolCount?: number; transport?: string; error?: string }> {
    const res = await this.authenticatedFetch('/api/mcp-servers/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(config),
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; toolCount?: number; transport?: string; error?: string } | null;
    if (res.status === 502) return { ok: false, error: body?.error ?? 'could not connect' };
    if (!res.ok) throw new ApiError(body?.error ?? `HTTP ${res.status}`, res.status, body);
    return { ok: body?.ok ?? true, toolCount: body?.toolCount, transport: body?.transport };
  }

  // ---- the server itself ----

  /** `/api/health` needs no credential: it is how a client finds out a server is there. */
  async getHealth(): Promise<ServerHealth> {
    await this.target();
    const res = await fetch(`${this.baseUrl}/api/health`);
    const body = (await res.json().catch(() => null)) as ServerHealth | null;
    if (!res.ok || !body) throw new ApiError(`health check failed: HTTP ${res.status}`, res.status, body);
    return body;
  }

  async getRestartStatus(): Promise<RestartStatus> {
    return this.request('/api/system/status');
  }

  /** Ask the server to restart itself; it answers before it goes. */
  async restartServer(): Promise<RestartTicket> {
    return this.request('/api/system/restart', { method: 'POST', body: '{}' });
  }

  /** Each queued resource (the GPU, the NPU): who holds it, for how long, and who waits. */
  async getHardwareQueue(): Promise<HardwareQueueStatus[]> {
    const r = await this.request<{ queues: HardwareQueueStatus[] }>('/api/hardware-queue');
    return r.queues ?? [];
  }
}

/** The bits of a workflow config the TUI needs to prompt for parameters. */
export interface WorkflowConfigLike {
  name?: string;
  description?: string;
  iterative?: boolean;
  /** The workflow asks to be run in descriptive mode (per-call wfDescription). */
  descriptiveModeDefault?: boolean;
  inputParameters?: Array<{
    name: string;
    type: string;
    description?: string;
    required?: boolean;
    defaultValue?: unknown;
    enum?: (string | number)[];
    label?: string;
  }>;
  defaultParams?: Record<string, unknown>;
}

export type SessionSnapshotLike = SessionSnapshot;

function sessionEventFromFrame(frame: SseFrame): ServerSessionEvent | undefined {
  if (!frame.data) return undefined;
  try {
    const parsed = JSON.parse(frame.data) as ServerSessionEvent;
    if (!parsed || typeof parsed.type !== 'string') return undefined;
    if (frame.id && /^\d+$/.test(frame.id)) parsed.seq = Number(frame.id);
    return parsed;
  } catch {
    return undefined;
  }
}

/** The answer, or null when the server says there is no such thing (404). */
async function orNull<T>(pending: Promise<T>): Promise<T | null> {
  try {
    return await pending;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/**
 * Resolve where the server is and how to authenticate, from the environment.
 * Mirrors how the other clients resolve it so one exported env var works for
 * every surface.
 */
export function resolveServer(overrides: { url?: string; apiKey?: string } = {}): ServerClientOptions {
  const baseUrl =
    overrides.url ?? process.env.SYNDATIS_SERVER_URL ?? 'http://127.0.0.1:4040';
  const apiKey = overrides.apiKey ?? process.env.SYNDATIS_API_KEY ?? '';
  return { baseUrl, apiKey };
}
