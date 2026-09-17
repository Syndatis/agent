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
  type Project,
  type ProjectWithTasks,
  type RecentChatSummary,
  type ScopeChanges,
  type ScopeDeletionResult,
  type SseFrame,
  type Task,
} from '@syndatis-agent/api-client';
import type { SessionEvent, SessionSnapshot } from '@syndatis-agent/session-view';

export { ApiError } from '@syndatis-agent/api-client';
export type {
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
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private sessionCookie: string | undefined;
  private loginAttempt: Promise<void> | undefined;
  private readonly api: SyndatisClient;

  constructor(opts: ServerClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.apiKey = opts.apiKey;
    this.api = new SyndatisClient((path, init) => this.authenticatedFetch(path, init));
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
        const res = await fetch(`${this.baseUrl}/api/sessions`, {
          method: 'POST',
          headers: this.headers({ 'content-type': 'application/json' }),
        });
        const body = (await res.json().catch(() => null)) as { sessionCookie?: string } | null;
        if (!res.ok) {
          throw new ApiError(`login failed: HTTP ${res.status}`, res.status, body);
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

  async listConnections(): Promise<Array<{ id: string; name?: string; provider?: string; model?: string }>> {
    const r = await this.request<{
      connections: Array<{ id: string; name?: string; provider?: string; model?: string }>;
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
  async createProject(input: { name: string; description?: string }): Promise<ProjectWithTasks> {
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

  async updateProject(id: string, changes: ScopeChanges): Promise<Project> {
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

  async sendMessage(id: string, content: string): Promise<void> {
    await this.request(`/api/agent-sessions/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content }),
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
   * into the shared reducer.
   */
  async *streamSession(
    id: string,
    signal?: AbortSignal,
  ): AsyncGenerator<ServerSessionEvent, void, void> {
    const path = `/api/agent-sessions/${encodeURIComponent(id)}/stream`;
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
            const event = sessionEventFromFrame(frame);
            if (event) {
              if (event.seq !== undefined) lastEventId = event.seq;
              yield event;
            }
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
