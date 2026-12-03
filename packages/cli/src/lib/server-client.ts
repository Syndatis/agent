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
  SyndatisClient,
  errorMessage,
  openSseStream,
  rebaseServerLink,
  type ArtifactFiles,
  type ArtifactList,
  type ArtifactScope,
  type ConnectionTestResult,
  type CreateSessionParams,
  type DeliverablesList,
  type DiskCleanupRecord,
  type DiskConfigPatch,
  type DiskStatus,
  type HardwareQueueStatus,
  type McpServerConfig,
  type NativeDefault,
  type PendingDeletion,
  type Project,
  type ProjectWithTasks,
  type RecentChatSummary,
  type RecentDeliverables,
  type RecentWorkflowSummary,
  type RecordUpdates,
  type RestartStatus,
  type ScopeChanges,
  type ScopeDeletionResult,
  type ServerHealth,
  type ServerRestart,
  type SseFrame,
  type StateGraphConfig,
  type Task,
  type TodoInvalidation,
  type TodoSnapshot,
  type WorkflowRegistryEntry,
} from '@syndatis-agent/api-client';
import type { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';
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

export { ApiError } from '@syndatis-agent/api-client';
export type {
  CreateSessionParams,
  McpServerConfig,
  Project,
  ProjectWithTasks,
  RecentChatSummary,
  ScopeChanges,
  ScopeDeletionResult,
  Task,
} from '@syndatis-agent/api-client';

/** The CLI reads and writes connections and personas as core defines them. */
interface CoreRecords {
  connection: ConnectionConfig;
  persona: PersonaConfig;
  workflow: StateGraphConfig;
}

export interface ServerClientOptions {
  baseUrl: string;
  apiKey: string;
  /** Where the key came from, named when the server refuses it. */
  keySource?: string;
}

/** A raw event off the session stream, as the shared reducer consumes it. */
export type ServerSessionEvent = SessionEvent;

export class ServerClient {
  private baseUrl = '';
  private apiKey = '';
  private keySource: string | undefined;
  private sessionCookie: string | undefined;
  private loginAttempt: Promise<void> | undefined;
  private readonly api: SyndatisClient<CoreRecords>;
  /** Where the server is: known, or found (and started) on first use. */
  private readonly locate: () => Promise<ServerClientOptions>;
  private located: Promise<void> | undefined;

  /**
   * `opts` names the server, or is a function that finds it (see
   * `server-discovery.ts`); that runs once, on the first request.
   */
  constructor(opts: ServerClientOptions | (() => Promise<ServerClientOptions>)) {
    this.locate = typeof opts === 'function' ? opts : async () => opts;
    this.api = new SyndatisClient<CoreRecords>((path, init) => this.authenticatedFetch(path, withJsonContentType(init)));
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

  /**
   * Exchange the api key for a session cookie. Idempotent and memoised. It
   * goes around the shared client, whose every request logs in first.
   */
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

  // ---- catalogues ----

  async listWorkflows(): Promise<WorkflowRegistryEntry<StateGraphConfig>[]> {
    return (await this.api.listWorkflows()) ?? [];
  }

  /**
   * The starred connection the server falls back to. It is NOT a flag on the
   * listed connections — it lives behind its own endpoint — so a picker that
   * wants to pre-select the default has to ask for it separately.
   */
  async getDefaultConnectionId(): Promise<string | undefined> {
    return (await this.api.getDefaultConnectionId()) ?? undefined;
  }

  // ---- connections (stored by the server, in ~/.synagent/connections) ----

  /** Every connection in full; `active: false` marks a deactivated one (kept, but nothing new runs on it). */
  async listConnections(): Promise<ConnectionConfig[]> {
    return (await this.api.getConnections()) ?? [];
  }

  /** One connection, or null when there is none by that id. */
  async findConnection(id: string): Promise<ConnectionConfig | null> {
    return orNull(this.api.getConnection(id));
  }

  /** Create a connection (the caller names its id); the server probes what input it takes. */
  async createConnection(config: ConnectionConfig): Promise<ConnectionConfig> {
    return this.api.saveConnection(config);
  }

  /** Change some of a connection's fields (`null` removes one); null when there is none by that id. */
  async updateConnection(id: string, updates: RecordUpdates<ConnectionConfig>): Promise<ConnectionConfig | null> {
    return orNull(this.api.updateConnection(id, updates));
  }

  /** False when there was none by that id. */
  async deleteConnection(id: string): Promise<boolean> {
    return (await orNull(this.api.deleteConnection(id).then(() => true))) ?? false;
  }

  async duplicateConnection(id: string, newName?: string): Promise<ConnectionConfig | null> {
    return orNull(this.api.duplicateConnection(id, newName));
  }

  /**
   * Test a connection as configured: a model connection is sent a request; a
   * coding-agent one is asked whether its agent is ready.
   */
  async testConnection(config: ConnectionConfig): Promise<ConnectionTestResult> {
    return this.api.testConnection(config);
  }

  /** Activate or deactivate (kept, but nothing new runs on it); null when there is none by that id. */
  async setConnectionActive(id: string, active: boolean): Promise<ConnectionConfig | null> {
    return orNull(this.api.setConnectionActive(id, active));
  }

  async exportConnection(id: string): Promise<string> {
    return this.api.exportConnection(id);
  }

  async importConnection(json: string): Promise<ConnectionConfig> {
    return this.api.importConnection(json);
  }

  // ---- personas (stored by the server, in ~/.synagent/personas) ----

  /**
   * Personas, including each one's `connectionId`. The shipped personas set
   * it to `''` to mean "unset: track whatever the server default is", so
   * callers must treat empty as absent. The list omits `nativePlugins` and
   * `workflows`: `findPersona` has them.
   */
  async listPersonas(): Promise<PersonaConfig[]> {
    return (await this.api.getPersonas()) ?? [];
  }

  /** One persona in full, or null when there is none by that id. */
  async findPersona(id: string): Promise<PersonaConfig | null> {
    return orNull(this.api.getPersona(id));
  }

  /** Create a persona (the caller names its id); a `systemPrompt` is saved to its prompt file. */
  async createPersona(config: PersonaConfig): Promise<PersonaConfig> {
    return this.api.savePersona(config);
  }

  /** Change some of a persona's fields (`null` removes one); null when there is none by that id. */
  async updatePersona(id: string, updates: RecordUpdates<PersonaConfig>): Promise<PersonaConfig | null> {
    return orNull(this.api.updatePersona(id, updates));
  }

  async deletePersona(id: string): Promise<boolean> {
    return (await orNull(this.api.deletePersona(id).then(() => true))) ?? false;
  }

  async duplicatePersona(id: string, newName?: string): Promise<PersonaConfig | null> {
    return orNull(this.api.duplicatePersona(id, newName));
  }

  /** The persona's system prompt (from its prompt file or inline), or null when it has none. */
  async getPersonaPrompt(id: string): Promise<string | null> {
    return orNull(this.api.getPersonaPrompt(id));
  }

  async exportPersona(id: string): Promise<string> {
    return this.api.exportPersona(id);
  }

  async importPersona(json: string): Promise<PersonaConfig> {
    return this.api.importPersona(json);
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
    return (await this.api.listProjects(opts.includeArchived)) ?? [];
  }

  /** Creates the project and its built-in `Default` task in one call. */
  async createProject(input: { name: string; description?: string; defaultDirectory?: string }): Promise<ProjectWithTasks> {
    return this.api.createProject(input.name, input.description, input.defaultDirectory);
  }

  async createTask(projectId: string, input: { name: string; description?: string }): Promise<Task> {
    return this.api.createTask(projectId, input.name, input.description);
  }

  /** `defaultDirectory: ''` clears the directory a chat filed under the project opens in. */
  async updateProject(id: string, changes: ScopeChanges & { defaultDirectory?: string }): Promise<Project> {
    return this.api.updateProject(id, changes);
  }

  async updateTask(id: string, changes: ScopeChanges): Promise<Task> {
    return this.api.updateTask(id, changes);
  }

  /**
   * `force` skips the knowledge purge rather than aborting on it. Without it
   * an unreachable knowledge base answers 503 and NOTHING is removed, which is
   * the safe half: scope ids come from names, so a project deleted while the
   * engine was down and recreated under the same name would inherit the old
   * entries.
   */
  async deleteProject(id: string, opts: { force?: boolean } = {}): Promise<ScopeDeletionResult> {
    return this.api.deleteProject(id, opts);
  }

  /** Deletions that stopped part-way; the same DELETE finishes one, also after its registry entry is gone. */
  async listPendingDeletions(): Promise<PendingDeletion[]> {
    return this.api.listPendingDeletions();
  }

  async deleteTask(id: string, opts: { force?: boolean } = {}): Promise<ScopeDeletionResult> {
    return this.api.deleteTask(id, opts);
  }

  // ---- sessions ----

  /**
   * Recent chats, newest first, each carrying the project and task it is filed
   * under. Rows written before those columns existed carry neither and read as
   * General / Default.
   */
  async listRecentChats(limit = 50): Promise<RecentChatSummary[]> {
    return (await this.api.getRecentChats(limit)) ?? [];
  }

  async createSession(params: CreateSessionParams): Promise<string> {
    return this.api.createSession(params);
  }

  async getSession(id: string): Promise<SessionSnapshot> {
    return this.api.getSession(id);
  }

  /**
   * `attachments` ride the body only when there are any: the server checks
   * the array (10 files, 8 MB each, 20 MB in all) and answers 400 otherwise.
   */
  async sendMessage(id: string, content: string, attachments?: SessionAttachment[]): Promise<void> {
    await this.api.sendMessage(id, content, attachments);
  }

  /** Answer the question a session waits on: the option chosen (all of them, for a several-choice question), and the parameters it asked for. */
  async provideInput(id: string, option: string | string[], params?: Record<string, unknown>): Promise<void> {
    await this.api.provideInput(id, option, params);
  }

  async interrupt(id: string, reason?: string): Promise<void> {
    await this.api.interruptSession(id, reason);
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
   * Server-sent frames from `path`, through api-client's `openSseStream`
   * (reconnecting with `Last-Event-ID` and a growing delay), until `signal`
   * aborts. Only a server that cannot be reached or answers 5xx, 408 or 429
   * is retried. Anything else is thrown, since retrying would get the same
   * answer: a 400, 403 or 404; a key refused even after one fresh login
   * (401); and a server that cannot be found or started.
   */
  private async *sse(path: string, signal?: AbortSignal): AsyncGenerator<SseFrame, void, void> {
    // Discovery and a refused key surface here, before any stream is opened.
    await this.login();
    if (signal?.aborted) return;

    const frames: SseFrame[] = [];
    let failure: unknown;
    let ended = false;
    let wake: (() => void) | undefined;
    const notify = () => {
      wake?.();
      wake = undefined;
    };
    const end = (err?: unknown) => {
      if (err !== undefined) failure ??= err;
      ended = true;
      stream.close();
      notify();
    };
    // One fresh login per refusal; a second 401 in a row means the key itself is refused.
    let loggedInAgain = false;

    const stream = openSseStream(
      () => `${this.baseUrl}${path}`,
      {
        fetchImpl: (input, init) => fetch(input, {
          ...init,
          headers: this.headers({ ...(init?.headers as Record<string, string> | undefined) }),
        }),
        isTerminal: (status) => !isRetryableStatus(status),
        onOpen: () => {
          loggedInAgain = false;
        },
        onUnauthorized: async () => {
          if (loggedInAgain) return false;
          loggedInAgain = true;
          this.invalidateLogin();
          try {
            await this.login();
            return true;
          } catch (err) {
            failure ??= err;
            return false;
          }
        },
        onTerminal: (status) => end(new ApiError(`stream failed: HTTP ${status}`, status)),
        onError: (err) => {
          if (!isRetryableStreamError(err)) end(err);
        },
      },
      (frame) => {
        frames.push(frame);
        notify();
      },
    );
    const onAbort = () => end();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        while (frames.length > 0) yield frames.shift()!;
        if (ended || signal?.aborted) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      if (failure !== undefined && !signal?.aborted) throw failure;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      stream.close();
    }
  }

  // ---- one session ----

  /** On-demand compaction of a chat's context. `ok: false` says why nothing was done. */
  async compactSession(id: string): Promise<{ ok: boolean; message: string }> {
    const result = await this.api.compactSession(id);
    return { ok: result?.ok ?? true, message: result?.message ?? '' };
  }

  /**
   * Move a chat to another connection, or change only its model and effort
   * (no `connectionId`: the one change a coding-agent chat takes).
   * `null` for model or effort puts it back to the default; a key left out is unchanged.
   */
  async switchConnection(
    id: string,
    change: { connectionId?: string; model?: string | null; effort?: string | null; note?: string },
  ): Promise<{ ok: true; connectionId?: string; model?: string; effort?: string; continued: boolean }> {
    const { connectionId, ...options } = change;
    return this.api.switchSessionConnection(id, connectionId, options);
  }

  /** Set, change or clear (`off`) a top-level chat's goal. */
  async setGoal(id: string, change: { state: GoalState | 'off'; text?: string }): Promise<ChatGoal | null> {
    return (await this.api.setSessionGoal(id, change)) ?? null;
  }

  /** Resume an interrupted workflow run from its saved snapshot. */
  async resumeWorkflow(id: string): Promise<void> {
    await this.api.resumeSession(id);
  }

  /** Delete a session, live or stored (a chat or a workflow run). */
  async deleteSession(id: string): Promise<void> {
    await this.api.deleteSession(id);
  }

  async setTitle(id: string, title: string): Promise<string> {
    return this.api.setChatTitle(id, title);
  }

  /** Have the default native connection's model title the chat. */
  async generateTitle(id: string): Promise<string> {
    return this.api.generateChatTitle(id);
  }

  /** Repoint where a chat's file and shell tools work; applies from its next turn. */
  async setWorkingDirectory(id: string, directory: string): Promise<string> {
    return this.api.setSessionWorkingDirectory(id, directory);
  }

  /** The steps of a subagent run the outline replay folded (`collapsed: {fromSeq, toSeq}`). */
  async getRunEvents(
    id: string,
    runId: string,
    fromSeq: number,
    toSeq: number,
  ): Promise<{ events: Array<{ seq: number; event: SessionEvent }>; omitted: number }> {
    return this.api.getRunEvents(id, runId, fromSeq, toSeq);
  }

  /** One event whole: a tool result or argument the outline cut short. */
  async getSessionEvent(id: string, seq: number): Promise<{ seq: number; event: SessionEvent }> {
    return this.api.getSessionEvent(id, seq);
  }

  /** The models and efforts an executor offers (a coding agent), as the server's catalog has them. */
  async getExecutorModels(executor: TaskExecutor, connectionId?: string): Promise<ExecutorModelCatalog> {
    return this.api.getExecutorModels(executor, connectionId);
  }

  /** Workflow runs, newest first. */
  async listRecentWorkflows(limit = 50): Promise<RecentWorkflowSummary[]> {
    return (await this.api.listRecentWorkflows(limit)) ?? [];
  }

  // ---- TODO lists (read only) ----

  /** The list a session works in (a delegate's is its caller's), with the lists it can look at. */
  async getTodoSnapshot(sessionId: string): Promise<TodoSnapshot> {
    return this.api.getTodoSnapshot(sessionId);
  }

  /** One list by the address the server named for it. */
  async getTodoList(list: string): Promise<TodoSnapshot> {
    return this.api.getTodoList(list);
  }

  // ---- deliverables and artifacts ----

  /**
   * Deliverable and artifact links name the server as it knows itself
   * (`SYNDATIS_PUBLIC_URL`, else 127.0.0.1), so each is moved onto the
   * address this client reached it at, where it opens.
   */
  private rebase(url: string): string {
    return rebaseServerLink(url, this.baseUrl);
  }

  async listDeliverables(sessionId: string): Promise<DeliverablesList> {
    const list = await this.api.listDeliverables(sessionId);
    return {
      ...list,
      folderUrl: this.rebase(list.folderUrl),
      entries: (list.entries ?? []).map((entry) => ({ ...entry, url: this.rebase(entry.url) })),
    };
  }

  async listRecentDeliverables(options: { projectId?: string; limit?: number } = {}): Promise<RecentDeliverables> {
    const recent = await this.api.listRecentDeliverables(options);
    return {
      ...recent,
      folders: (recent.folders ?? []).map((folder) => ({ ...folder, folderUrl: this.rebase(folder.folderUrl) })),
      entries: (recent.entries ?? []).map((entry) => ({ ...entry, url: this.rebase(entry.url) })),
    };
  }

  async listArtifacts(
    options: { projectId?: string; taskId?: string; scope?: ArtifactScope; limit?: number } = {},
  ): Promise<ArtifactList> {
    const list = await this.api.listArtifacts(options);
    return { ...list, artifacts: (list.artifacts ?? []).map((a) => ({ ...a, url: this.rebase(a.url) })) };
  }

  async getArtifactFiles(id: string): Promise<ArtifactFiles> {
    const files = await this.api.getArtifactFiles(id);
    return { ...files, url: this.rebase(files.url), files: (files.files ?? []).map((f) => ({ ...f, url: this.rebase(f.url) })) };
  }

  async deleteArtifact(id: string): Promise<void> {
    await this.api.deleteArtifact(id);
  }

  // ---- dashboard ----

  async getDashboard(hours = 24): Promise<DashboardData> {
    return this.api.getDashboard(hours);
  }

  /** The dashboard's own coordinator chat, created on first use. */
  async getDashboardChat(): Promise<string> {
    return this.api.getDashboardChat();
  }

  async pauseTask(sessionId: string): Promise<TaskPauseRecord> {
    return this.api.pauseTask(sessionId);
  }

  async resumeTask(sessionId: string, note?: string): Promise<void> {
    await this.api.resumeTask(sessionId, note);
  }

  async getTaskStatusReport(sessionId: string): Promise<TaskStatusReport> {
    return this.api.getTaskStatusReport(sessionId);
  }

  // ---- disk space ----

  async getDiskStatus(): Promise<DiskStatus> {
    return this.api.getDiskStatus();
  }

  /** Save the settings given (`connectionId: null` = the default connection) and measure again. */
  async saveDiskSettings(patch: DiskConfigPatch): Promise<DiskStatus> {
    return this.api.saveDiskSettings(patch);
  }

  /** Measure the disks again now. */
  async checkDisk(): Promise<DiskStatus> {
    return this.api.checkDisk();
  }

  /** Start a cleanup now, of `device` or of the fullest disk. */
  async startDiskCleanup(device?: string): Promise<Omit<DiskCleanupRecord, 'status'>> {
    return this.api.startDiskCleanup(device);
  }

  // ---- connections (what the server holds: the defaults, CLI sign-in) ----

  /** Star a connection as the server default, or clear the star with null. */
  async setDefaultConnectionId(id: string | null): Promise<string | undefined> {
    return (await this.api.setDefaultConnectionId(id)) ?? undefined;
  }

  async getDefaultNativeConnection(): Promise<NativeDefault> {
    return this.api.getDefaultNativeConnection();
  }

  async setDefaultNativeConnectionId(id: string | null): Promise<NativeDefault> {
    return this.api.setDefaultNativeConnectionId(id);
  }

  /** Whether a coding-agent connection is ready, and its plan usage with `usage` (Claude Code and Codex only). */
  async getAgentStatus(id: string, options: { usage?: boolean } = {}): Promise<AgentStatusReport> {
    return this.api.getAgentStatus(id, options);
  }

  async startAgentLogin(id: string): Promise<AgentLogin> {
    return this.api.startAgentLogin(id);
  }

  async getAgentLogin(id: string, loginId: string): Promise<AgentLogin> {
    return this.api.getAgentLogin(id, loginId);
  }

  async cancelAgentLogin(id: string, loginId: string): Promise<AgentLogin> {
    return this.api.cancelAgentLogin(id, loginId);
  }

  // ---- MCP servers ----

  async listMcpServers(): Promise<McpServerConfig[]> {
    return (await this.api.getMcpServers()) ?? [];
  }

  async getMcpServer(name: string): Promise<McpServerConfig> {
    return this.api.getMcpServer(name);
  }

  async saveMcpServer(config: McpServerConfig): Promise<McpServerConfig> {
    return this.api.saveMcpServer(config);
  }

  /** Change some of a server's fields; `null` removes one. */
  async updateMcpServer(name: string, updates: RecordUpdates<McpServerConfig>): Promise<McpServerConfig> {
    return this.api.updateMcpServer(name, updates);
  }

  async deleteMcpServer(name: string): Promise<void> {
    await this.api.deleteMcpServer(name);
  }

  async duplicateMcpServer(name: string, newName?: string): Promise<McpServerConfig> {
    return this.api.duplicateMcpServer(name, newName);
  }

  /**
   * Connect to a server as configured and list its tools. A server that does
   * not connect answers 502 with the reason; that is a test result, not an
   * error of the call.
   */
  async testMcpServer(config: McpServerConfig): Promise<{ ok: boolean; toolCount?: number; transport?: string; error?: string }> {
    try {
      const result = await this.api.testMcpServer(config);
      return { ok: result?.ok ?? true, toolCount: result?.toolCount, transport: result?.transport };
    } catch (err) {
      if (err instanceof ApiError && err.status === 502) return { ok: false, error: errorMessage(err.body) ?? 'could not connect' };
      throw err;
    }
  }

  // ---- the server itself ----

  /** `/api/health` needs no credential: it is how a client finds out a server is there. */
  async getHealth(signal?: AbortSignal): Promise<ServerHealth> {
    await this.target();
    const res = await fetch(`${this.baseUrl}/api/health`, { signal });
    const body = (await res.json().catch(() => null)) as ServerHealth | null;
    if (!res.ok || !body) throw new ApiError(`health check failed: HTTP ${res.status}`, res.status, body);
    return body;
  }

  async getRestartStatus(): Promise<RestartStatus> {
    return this.api.getRestartStatus();
  }

  /** Ask the server to restart itself; it answers before it goes. */
  async restartServer(): Promise<ServerRestart> {
    return this.api.restartServer();
  }

  /** Each queued resource (the GPU, the NPU): who holds it, for how long, and who waits. */
  async getHardwareQueue(): Promise<HardwareQueueStatus[]> {
    return this.api.getHardwareQueue();
  }
}

/** A JSON body goes out as JSON: the server parses only bodies that say so. */
function withJsonContentType(init: RequestInit = {}): RequestInit {
  if (typeof init.body !== 'string') return init;
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  return { ...init, headers: Object.fromEntries(headers.entries()) };
}

export type { StateGraphConfig };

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

/** A status worth waiting out: a server error, a timeout, or a rate limit. */
function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

/** A dropped or refused connection (fetch throws a TypeError), or a server error worth waiting out. */
export function isRetryableStreamError(error: unknown): boolean {
  if (error instanceof ApiError) return isRetryableStatus(error.status);
  return error instanceof TypeError;
}
