import crypto from 'crypto';
import { homedir } from 'node:os';
import path from 'node:path';

import { ADHOC_WORKFLOW_TOOL_NAME, createAdhocWorkflowTool } from '@syndatis-agent/core/agents/adhoc-workflow-tool';
import { wrapToolForDescriptive } from '@syndatis-agent/core/agents/descriptive-tool';
import { createWorkflowTools, resolvePinnedConnectionParams, type WorkflowToolSpec } from '@syndatis-agent/core/agents/workflow-tools';
import type { LLMExecutor, Tool  } from '@syndatis-agent/core/classes/LLMExecutor';
import { MCPClientWrapper } from '@syndatis-agent/core/classes/MCPClientWrapper';
import { getCallDescription } from '@syndatis-agent/core/lib/call-description';
import { repairToolExchanges } from '@syndatis-agent/core/lib/history-repair';
import { getSessionContext } from '@syndatis-agent/core/lib/session-context';
import { resolveProjectWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';
import { getNativePluginLoader } from '@syndatis-agent/core/plugins';
import { createArtifactsTools } from '@syndatis-agent/core/plugins/builtin/artifacts/index';
import { createDeliverablesTools } from '@syndatis-agent/core/plugins/builtin/deliverables/index';
import { createHardwareQueueTool } from '@syndatis-agent/core/plugins/builtin/hardware-queue/index';
import { createJobsTools } from '@syndatis-agent/core/plugins/builtin/jobs/index';
import { createMeshTools } from '@syndatis-agent/core/plugins/builtin/mesh/index';
import { createRulesTools } from '@syndatis-agent/core/plugins/builtin/rules/index';
import { getWorkspaceRegistry, ConnectionInactiveError, ConnectionService, PersonaService, settleWithin, WorkflowService  } from '@syndatis-agent/core/services';
import { getHardwareQueueProvider } from '@syndatis-agent/core/services/hardware-queue';
import { getJobsProvider } from '@syndatis-agent/core/services/jobs';
import { getMeshProvider } from '@syndatis-agent/core/services/mesh';
import { assignDelegate, createHostedTodoTools, getTodoHost, getTodoRun, releaseDelegateWork } from '@syndatis-agent/core/services/todo/index';
import { describeAgentProvider, isAgentProvider, isConnectionActive, isLLMProvider, type ConnectionConfig } from '@syndatis-agent/core/types/connection';
import { CODING_PROVIDERS, isCodingProvider, type CodingProvider, type CodingSessionParams, type SessionInfo } from '@syndatis-agent/session-view';

import type { BufferedEvent } from '../instrumentation/event-log.js';
import { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';
import type { ChatHistoryStore } from '../services/ChatHistoryStore.js';
import { DEFAULT_CODING_MODELS } from '../services/coding/defaults.js';
import type { CodingDelegator } from '../services/coding/delegation.js';
import { resolveCodingModel, resolveDelegateModel } from '../services/coding/models.js';
import type { PersonaDelegator } from '../services/coding/persona-delegation.js';
import { PersonaRuns } from '../services/coding/persona-runs.js';
import { runCodingAgent, type CodingRunner, type CodingSettingsChange } from '../services/coding/runner.js';
import { coordinatorPlacement, createCoordinatorTools, COORDINATOR_PROMPT } from '../services/coordinator-tools.js';
import { applyExecutionSettings, executionSettings, validateCodingSettings } from '../services/execution-settings.js';
import { getExecutorModels } from '../services/ExecutorModels.js';
import { createFollowupTools, describePreviousConnection, followupPrompt, HANDOFF_NOTE_PROMPT, parseFollowupTarget, type FollowupTarget } from '../services/followup.js';
import { GoalDriver } from '../services/goal-driver.js';
import { isMainChat, mainChatPlugins, resumedMainChatPrompt, withMainChatDefaults } from '../services/main-chat.js';
import { createReflectionTools, reflectedState, reflectionPrompt, type ReflectionTarget } from '../services/reflection.js';
import { createResearchTools, researchAreasOf } from '../services/research/research-chat.js';
import { improvementFollowUp, improvementScope, validateSelfImprovement, type SelfImprovementRequest } from '../services/self-improvement.js';
import type { SessionStore } from '../services/SessionStore.js';
import { TaskDashboard } from '../services/TaskDashboard.js';
import type { TodoService } from '../services/TodoService.js';
import { createRunWorkflowTool, reportFinishedRun } from '../services/workflow-runs.js';
import type { WorkflowManager } from '../services/WorkflowManager.js';
import { WorkspaceOverview } from '../services/WorkspaceOverview.js';

import { ChatSession, type ChatCodingDelegate } from './ChatSession.js';
import { ChatWorkflowRunner } from './ChatWorkflowRunner.js';
import { CodingSession, titleCodingChat, type CodingTitler, type StoredCodingParams } from './CodingSession.js';
import { SESSION_MEMORY_BYTES, SESSION_MEMORY_EVENTS } from './event-journal.js';
import { createMcpAttachTools, MCP_ATTACH_TOOL_NAME, type McpConnection } from './mcp-attach.js';
import { synthesizeEventLog } from './message-events.js';
import { cutEvent, outlineFor, RUN_EVENTS_MAX, type ReplayOutline } from './replay-outline.js';
import { SelfImprovementSession, type ImprovementProgress } from './SelfImprovementSession.js';
import { readSessionInfo } from './session-info.js';
import { SessionRequestError, sessionDirectory } from './session-request-error.js';
import type { Session } from './Session.js';
import type { SessionEvent,
  ChatWorkflowToolSpec,
  CreateChatSessionParams,
  CreateWorkflowSessionParams,
  SessionMessage,
  SessionSnapshot } from './types.js';
import { EDITOR_TEST_PREFIX, WorkflowEditorSession } from './WorkflowEditorSession.js';
import { WorkflowSession } from './WorkflowSession.js';

/**
 * Registry for all active Session instances.
 *
 * WorkflowSession delegates to an injected WorkflowManager instance
 * (rather than spinning up its own) so the existing /api/workflows
 * endpoints and the new /api/agent-sessions endpoints share one
 * execution pool and persistence layer.
 *
 */

export class SessionManager {
  private readonly resuming = new Map<string, Promise<Session | null>>();
  /** Sessions closing as they leave memory: true once closed, false when one stayed loaded. */
  private readonly unloading = new Map<string, Promise<boolean>>();
  private readonly sessions = new Map<string, Session>();
  private readonly editorSessions = new Map<string, WorkflowEditorSession>();
  /**
   * Workflow sessions started during this boot have an id of their own; the
   * run they wrap is known by its execution id. Kept so one unloaded while
   * idle is rebuilt under the id its clients know.
   */
  private readonly workflowRuns = new Map<string, { executionId: string; iterative: boolean }>();
  private readonly workflowManager: WorkflowManager;
  private readonly chatHistoryStore?: ChatHistoryStore;

  readonly overview: WorkspaceOverview;
  readonly dashboard: TaskDashboard;
  /** Reminds chats with a goal on to carry on when they come to rest. */
  readonly goals: GoalDriver;
  /** What drives a coding session's CLI (Claude Code, Codex). Tests put a stand-in here. */
  codingRunner: CodingRunner = runCodingAgent;
  /** Names untitled CLI chats; tests replace it, as they do the runner. */
  codingTitler: CodingTitler = titleCodingChat;

  /**
   * `todos`: the TODO service. With it, a deleted session's list is handed
   * to the service (which removes it unless a delegate still needs it; see
   * TodoService.sessionDeleted), and the service learns which sessions are
   * running (for the "stale" flag), what each is filed under (for its task's
   * and project's lists) and which still exist.
   */
  constructor(workflowManager: WorkflowManager, chatHistoryStore?: ChatHistoryStore, private readonly sessionStore?: SessionStore, private readonly todos?: TodoService) {
    todos?.setRunningSessions(() => this.runningSessionIds());
    todos?.setSessionScopes((id) => this.todoScopeOf(id));
    todos?.setStoredSessions((ids) => this.existingSessionIds(ids));
    todos?.setKnownSessions((ids) => this.knownSessionIds(ids));
    todos?.setSessionDirectories((id) => this.directoryOf(id));
    this.overview = new WorkspaceOverview(this, chatHistoryStore, sessionStore);
    this.dashboard = new TaskDashboard(this, chatHistoryStore, sessionStore);
    this.goals = new GoalDriver(this, chatHistoryStore);
    this.workflowManager = workflowManager;
    this.chatHistoryStore = chatHistoryStore;
    // Workflow runs store their events beside the chats', keyed by execution id.
    if (chatHistoryStore) workflowManager.setEventStore?.(chatHistoryStore);
    workflowManager.onRunFinished?.((run) => { void reportFinishedRun(this, run); });
    // Fire-and-forget: register built-in native plugins with the global
    // AbilityRegistry once per process. Workflow states resolve their
    // ability lookups against the same registry MCP populates.
    getNativePluginLoader().catch((err) => {
      console.warn('[SessionManager] Native plugin loader init failed:', err);
    });
  }

  async createChatSession(params: CreateChatSessionParams): Promise<string> {
    if (params.coordinator === true) {
      params = { ...params, systemPrompt: COORDINATOR_PROMPT, nativePlugins: mainChatPlugins(undefined), allowAllSubagents: true };
    }
    // A followup keeps its own prompt; its tools are settled with the source's below.
    if (!params.followupOf) params = withMainChatDefaults(params);
    // A reflection chat on another session (services/reflection.ts): filed
    // and working where that session is, on a text connection.
    let reflection: ReflectionTarget | undefined;
    if (params.reflectionOf) {
      const reflected = await this.getOrResumeSession(params.reflectionOf);
      if (!reflected) throw new SessionRequestError(`No session '${params.reflectionOf}' to reflect on.`);
      const head = reflected.getHead();
      const meta = (head.metadata ?? {}) as Record<string, unknown>;
      reflection = { id: reflected.id, title: head.title?.trim() || (head.type === 'workflow' ? 'Workflow run' : 'Chat') };
      params = {
        ...params, systemPrompt: reflectionPrompt(reflection), nativePlugins: ['knowledge-base'],
        title: params.title ?? `Reflection: ${reflection.title}`.slice(0, 200),
        projectId: params.projectId ?? (typeof meta.projectId === 'string' ? meta.projectId : undefined),
        taskId: params.taskId ?? (typeof meta.taskId === 'string' ? meta.taskId : undefined),
        projectDirectory: params.projectDirectory ?? (typeof meta.projectDirectory === 'string' ? meta.projectDirectory : undefined),
        connectionId: params.connectionId?.trim() || (await ConnectionService.getDefaultExecutorConnectionId()) || undefined,
      };
    }
    // A followup chat from another session (services/followup.ts): runs on any
    // chosen connection (native or coding agent), with read-only history tools
    // for the previous session, previous connection info in its system prompt,
    // and an optional handoff note written by the previous model.
    let followupSource: Session | undefined;
    let followupMeta: Record<string, unknown> | undefined;
    if (params.followupOf) {
      if (params.reflectionOf) throw new SessionRequestError('A session cannot be both a reflection and a followup.');
      const source = await this.getOrResumeSession(params.followupOf);
      if (!source) throw Object.assign(new Error(`No session '${params.followupOf}' to follow up on.`), { status: 404 });
      followupSource = source;
      const head = source.getHead();
      followupMeta = (head.metadata ?? {}) as Record<string, unknown>;
      const sourceTitle = head.title?.trim() || (head.type === 'workflow' ? 'Workflow run' : 'Chat');
      params = {
        ...params,
        title: params.title?.trim() || `Followup: ${sourceTitle}`.slice(0, 200),
        projectId: params.projectId ?? (typeof followupMeta.projectId === 'string' ? followupMeta.projectId : undefined),
        taskId: params.taskId ?? (typeof followupMeta.taskId === 'string' ? followupMeta.taskId : undefined),
        projectDirectory: params.projectDirectory ?? (typeof followupMeta.projectDirectory === 'string' ? followupMeta.projectDirectory : undefined),
      };
    }
    // Fall back to the starred default when the caller names no connection.
    // Lets a persona omit connectionId and simply track whatever the server
    // default is, instead of pinning a copy of it that silently goes stale.
    // Empty string counts as absent: the checked-in persona definitions in
    // packages/core/personas use `""` to mean "unset", so `??` alone would
    // sail past the fallback and then fail on a lookup for ''.
    const requestedConnectionId = params.connectionId?.trim();
    let connectionId = requestedConnectionId || ConnectionService.getDefaultConnectionId();
    let savedConnection = connectionId ? await ConnectionService.getConnection(connectionId) : null;
    // A coordinator opens without a launcher, which would let the user pick
    // an active connection if the starred one were unavailable.
    if (params.coordinator && !requestedConnectionId && !(await ConnectionService.canRun(savedConnection))) {
      const textId = await ConnectionService.getDefaultExecutorConnectionId();
      const text = textId ? await ConnectionService.getConnection(textId) : null;
      if (!text) {
        throw Object.assign(new Error('No active text connection is configured. Add one in the Connection Editor.'), { status: 409 });
      }
      connectionId = text.id;
      savedConnection = text;
    }
    if (!connectionId) {
      throw new Error(
        'connectionId is required (no default connection is configured — star one, or set DEFAULT_CONNECTION_ID in ~/.synagent/.env).',
      );
    }

    if (!savedConnection) {
      throw new Error(`Connection '${connectionId}' not found.`);
    }

    // A CLI connection runs a plain chat. A chat that needs an executor (a
    // coordinator, a persona, a self-improvement worker, workflow tools) runs
    // on the text default instead, and says so: with a CLI connection starred,
    // the dashboard chat and the coordinator's chat launches otherwise failed
    // for good, with nothing naming the star as the cause.
    let agentFallback: string | undefined;
    if (isAgentProvider(savedConnection.provider) && needsExecutorChat(params)) {
      const cli = savedConnection;
      const cliName = isAgentProvider(cli.provider) ? describeAgentProvider(cli.provider) : 'a coding agent';
      const textId = await ConnectionService.getDefaultExecutorConnectionId();
      const text = textId ? await ConnectionService.getConnection(textId) : null;
      if (!textId || !text) {
        throw Object.assign(new Error(
          `“${cli.name}” runs ${cliName}, which cannot run ${executorChatNeed(params)}, and there is no text connection to use instead. Add a text connection and star it.`,
        ), { status: 400 });
      }
      agentFallback = `“${cli.name}” runs ${cliName}, which cannot run ${executorChatNeed(params)}. This chat runs on “${text.name}” instead.`;
      connectionId = textId;
      savedConnection = text;
    }

    const selected = executionSettings(params);
    const connection = { ...savedConnection, ...(selected.model ? { model: selected.model } : {}), ...(selected.effort ? { reasoningEffort: selected.effort } : {}) };

    // Validate connection/directory/model BEFORE asking the previous model for
    // a handoff note, so an invalid target fails fast without spending a turn.
    if (followupSource && !isLLMProvider(connection.provider)) {
      throw Object.assign(new Error(`Connection '${connection.name || connection.id}' (${connection.provider}) cannot run a chat.`), { status: 400 });
    }
    if (followupSource && !(await ConnectionService.canRun(connection))) {
      throw new ConnectionInactiveError(connection);
    }

    if (isAgentProvider(connection.provider)) {
      if (!isConnectionActive(connection)) throw new ConnectionInactiveError(connection);
      const refuse = (message: string): never => { throw Object.assign(new Error(message), { status: 400 }); };
      const registry = getWorkspaceRegistry();
      registry.ensureDefaults();
      const scope = registry.resolveScope(params);
      const directory = params.projectDirectory ?? connection.metadata?.directory ?? registry.getProject(scope.projectId)?.defaultDirectory ?? homedir();
      if (!path.isAbsolute(directory)) refuse('An absolute project directory is required for a CLI connection.');
      const chosen = await resolveCodingModel(connection.provider, selected.model ?? connection.model, selected.effort ?? connection.reasoningEffort);
      if (!chosen.ok) return refuse(chosen.error);
      await sessionDirectory(directory).catch((err: unknown) => { throw badCodingRequest(err, directory); });
      const followup = followupSource ? await this.buildFollowupTarget(followupSource, followupMeta ?? {}, params.handoffNote === true) : undefined;
      // An unknown project or task and a directory that has gone are the
      // caller's to fix: answered 400, where they read as a server error.
      const id = await this.createCodingSession({
        connectionId, provider: connection.provider, projectDirectory: directory,
        projectId: params.projectId, taskId: params.taskId, title: params.title,
        access: connection.metadata?.access ?? 'workspace-write',
        ...(chosen.model ? { model: chosen.model } : {}), ...(chosen.effort ? { effort: chosen.effort } : {}),
        ...(followup ? { followupOf: followup } : {}),
        ...(params.researchAreas?.length ? { researchAreas: params.researchAreas, grantedDirectories: params.grantedDirectories } : {}),
      }).catch((err: unknown) => { throw badCodingRequest(err, directory); });
      const coding = this.sessions.get(id) as CodingSession;
      if (chosen.note) coding.addNotice(chosen.note);
      if (!params.projectDirectory) coding.addNotice(`No chat directory was supplied; using ${directory}.`);
      if (!params.researchAreas?.length && (params.mcpServers?.length || params.nativePlugins?.length || params.workflows?.length)) coding.addNotice('The CLI brings its own tools. Chat MCP servers, native plugins and workflows are ignored.');
      if (followup?.handoffNote) coding.addNotice(`Handoff note from ${describePreviousConnection(followup)}:\n\n${followup.handoffNote}`, { markdown: true });
      await coding.persist();
      return id;
    }

    const persona = params.personaId
      ? await PersonaService.getPersona(params.personaId)
      : null;
    if (params.personaId && !persona) {
      throw new Error(`Persona '${params.personaId}' not found.`);
    }
    const allowedSubagents = persona?.allowedSubagents ?? [];

    // Resolve the chat's project directory (absolute). Undefined stays
    // undefined so ChatSession falls back to process.cwd(); a supplied
    // value is normalised the same way workflow runs are.
    const workingDirectory = params.projectDirectory
      ? resolveProjectWorkingDirectory({ projectDirectory: params.projectDirectory })
      : undefined;
    // A directory that is not there is the caller's to fix (400), as for a CLI chat.
    if (workingDirectory) await sessionDirectory(workingDirectory);

    let followup: FollowupTarget | undefined;
    if (followupSource) {
      followup = await this.buildFollowupTarget(followupSource, followupMeta ?? {}, params.handoffNote === true);
      const inherited = await this.inheritedFollowupTools(followupSource);
      params = {
        ...params,
        systemPrompt: followupPrompt(followup),
        nativePlugins: params.nativePlugins ?? inherited.nativePlugins,
        mcpServers: params.mcpServers ?? inherited.mcpServers,
        workflows: params.workflows ?? inherited.workflows,
        toolProfile: params.toolProfile ?? inherited.toolProfile,
        allowAllSubagents: params.allowAllSubagents ?? inherited.allowAllSubagents,
      };
    }

    // Runner that executes attached workflow tools as standalone executions
    // and mirrors their progress into this chat. The chat's connection is the
    // workflow's default executor (states without a per-agent connection run
    // on the chat's model). Its emitter is wired to the ChatSession below.
    const workflowRunner = new ChatWorkflowRunner(this.workflowManager, connection);

    const descriptiveMode = params.descriptiveMode !== false;

    const executor = await ConnectionService.createExecutor(connection);
    applyExecutionSettings(executor, connection.provider, selected);
    const id = this.generateId();
    // Every chat can write to another session, whatever plugins it names: the
    // tool belongs to the session, not to a checkout, so it is not something a
    // user has to remember to tick. The permission packs still govern it.
    const nativePlugins = [...new Set([...(params.nativePlugins ?? []), 'session-messaging'])];
    const agentConfig: Record<string, unknown> = {
      ...selected,
      selfImprovementWorker: params.selfImprovementWorker === true,
      coordinator: params.coordinator === true,
      ...(reflection ? { reflectionOf: reflection } : {}),
      ...(followup ? { followupOf: followup } : {}),
      ...(params.researchAreas?.length ? { researchAreas: params.researchAreas } : {}),
      ...(params.grantedDirectories?.length ? { grantedDirectories: params.grantedDirectories } : {}),
      connectionId: connection.id,
      personaId: params.personaId,
      provider: connection.provider,
      mcpServers: params.mcpServers ?? [],
      nativePlugins,
      toolProfile: params.toolProfile,
      workflows: params.workflows ?? [],
      projectDirectory: workingDirectory,
      // Persisted so a resumed chat keeps narrating (or not) the way it
      // started, rather than snapping back to the default.
      descriptiveMode,
      // Persisted so a resumed orchestrator chat keeps its delegation grant.
      allowAllSubagents: params.allowAllSubagents === true,
    };
    const mcpConnections: McpConnection[] = [];
    const mcpClient = await this.attachToolSources(
      executor,
      params.mcpServers ?? [],
      nativePlugins,
      params.workflows ?? [],
      workingDirectory,
      workflowRunner,
      descriptiveMode,
      connection,
      { sessionId: id, agentConfig, connections: mcpConnections },
    );

    if (params.selfImprovementWorker) restrictImprovementWorker(executor);
    if (params.coordinator === true) this.attachCoordinator(executor, id);
    if (reflection) this.attachReflection(executor, reflection.id);
    if (followup) this.attachFollowup(executor, followup.id);
    this.attachResearch(executor, agentConfig);
    if (isMainChat(agentConfig)) executor.addTool(createRunWorkflowTool(this, id));
    const sse = new SSEStreamInstrumentation(SESSION_MEMORY_EVENTS, SESSION_MEMORY_BYTES);
    // The user's own grouping, and the knowledge scope of every tool call in
    // this chat. Unknown or absent ids resolve to General / Default rather
    // than failing the creation.
    const scope = getWorkspaceRegistry().resolveScope({
      projectId: params.projectId,
      taskId: params.taskId,
    });

    const session = new ChatSession(id, executor, sse, {
      title: params.title,
      onIdle: (chat) => this.goals.schedule(chat.id, chat.goal),
      personaId: params.personaId,
      parentSessionId: params.parentSessionId,
      scope,
      allowedSubagents,
      allowAllSubagents: params.allowAllSubagents === true,
      delegateCoding: this.runCodingDelegate,
      codingModels: (provider) => getExecutorModels(provider),
      descriptiveMode,
      systemPrompt: params.systemPrompt,
      toolProfile: params.toolProfile,
      historyStore: this.chatHistoryStore,
      workingDirectory,
      agentConfig,
      modelName: connection.model,
      endpoint: connection.baseUrl,
      mcpClient,
      mcpConnections,
      workspaceContext: params.coordinator === true ? () => this.coordinatorContext()
        : reflection ? () => this.reflectionContext(reflection.id) : undefined,
      onInterrupt: (reason) => workflowRunner.cancelActive(reason),
    });
    workflowRunner.setEmitter((event) => session.pushEvent(event));
    workflowRunner.setAsker((prompt, options, signal, answer) => session.askUser(prompt, options, signal, answer));
    this.sessions.set(id, session);
    if (agentFallback) session.pushEvent({ type: 'notice', data: { level: 'info', message: agentFallback } });
    if (followup?.handoffNote) {
      session.pushEvent({ type: 'notice', data: { level: 'info', markdown: true, message: `Handoff note from ${describePreviousConnection(followup)}:\n\n${followup.handoffNote}` } });
      await session.flush();
    }
    return id;
  }

  /**
   * Attach MCP server tools and native-plugin tools to the executor,
   * and turn auto-perform on. Returns the
   * created MCPClientWrapper (so the caller can hand it to the
   * ChatSession for cleanup) or undefined if no MCP servers were
   * requested. Shared between create and resume paths.
   */
  private async attachToolSources(
    executor: LLMExecutor,
    mcpServers: string[],
    nativePlugins: string[],
    workflows: ChatWorkflowToolSpec[] = [],
    workingDirectory?: string,
    workflowRunner?: ChatWorkflowRunner,
    descriptiveMode: boolean = true,
    connection?: ConnectionConfig,
    attach?: { sessionId: string; agentConfig: Record<string, unknown>; connections: McpConnection[] },
  ): Promise<MCPClientWrapper | undefined> {
    let mcpClient: MCPClientWrapper | undefined;
    // Every tool a chat registers narrates itself unless the session opted
    // out. The workflow path wraps inside StateMachineAgent; nothing wrapped
    // a chat's plugin or MCP tools, so an orchestrator's own run_subagent
    // call showed up bare while the workflows it started were narrated.
    const wrap = (tool: Tool): Tool => (descriptiveMode ? wrapToolForDescriptive(tool) : tool);
    // The ad-hoc (inline) workflow runner. A plain chat gets NO plugin tools
    // unless the client asks for them, so this is added unconditionally —
    // every chat, persona or not, can define and run a workflow inline.
    // Added BEFORE the plugin loop so a session that also loads the
    // `adhoc-workflow` plugin keeps this executor-bound copy (`addTool` does
    // not dedupe and dispatch resolves by first match).
    if (!executor.getTool(ADHOC_WORKFLOW_TOOL_NAME)) {
      executor.addTool(
        wrap(
          createAdhocWorkflowTool({
            executor,
            workingDirectory,
            descriptiveMode,
            // Forward the child run's progress onto this chat's SSE stream —
            // the relay as it is when the tool RUNS. Taken here, it was the
            // executor's before ChatSession installed its own: a workflow
            // replaces the executor's relay with one forwarding to this, so a
            // whole run (and the chat's own model calls) went nowhere and the
            // chat read "running" with nothing to show for an hour.
            instrumentation: () => executor.getInstrumentation?.() ?? undefined,
            // What a parallel Foreach sizes from and a ParallelSubagents agent
            // naming no connection runs on: this chat's own.
            defaultConnection: connection,
          }),
        ),
      );
    }
    // The user's global and project rules: every chat can list them, and
    // add or change one when the user asks — "add a global rule: …" has to
    // work wherever it is said, not only in chats that loaded a plugin.
    for (const tool of createRulesTools({ write: true })) {
      if (executor.getTool(tool.name)) continue;
      executor.addTool(wrap(tool));
    }
    // Its turn on the GPU, which every session shares: two chats benchmarking
    // on it at once each measured the other, and neither could queue — the
    // tool was reachable only through a plugin no chat or persona loaded.
    const hardware = createHardwareQueueTool();
    if (!executor.getTool(hardware.name)) {
      executor.addTool(wrap(hardware));
    }
    // Other instances: their hardware, their knowledge, commands on them.
    // Only once this server is connected to one.
    for (const tool of getMeshProvider()?.active() ? createMeshTools() : []) {
      if (!executor.getTool(tool.name)) executor.addTool(wrap(tool));
    }
    // Timers and condition hooks, so a chat ends its turn instead of polling.
    for (const tool of getJobsProvider() ? createJobsTools() : []) {
      if (!executor.getTool(tool.name)) executor.addTool(wrap(tool));
    }
    // Files for the user: a report the chat writes should reach them as a
    // link the server serves, whatever plugins the chat was created with.
    for (const tool of createDeliverablesTools()) {
      if (executor.getTool(tool.name)) continue;
      executor.addTool(wrap(tool));
    }
    // Artifacts: what the chat keeps up to date for the user across sessions.
    for (const tool of createArtifactsTools()) {
      if (executor.getTool(tool.name)) continue;
      executor.addTool(wrap(tool));
    }
    // The TODO tree, on every chat whatever plugins it was created with: an
    // installed persona still lists the retired `task-list`, whose tools only
    // point here. The tools act for the run the chat names each turn. Only
    // where the server runs a store for them.
    for (const tool of getTodoHost() ? createHostedTodoTools() : []) {
      if (executor.getTool(tool.name)) continue;
      executor.addTool(wrap(tool));
    }
    // The MCP servers it was not created with, attached when the work needs
    // one (see mcp-attach.ts).
    if (attach && !executor.getTool(MCP_ATTACH_TOOL_NAME)) {
      const tools = createMcpAttachTools({
        executor,
        wrap,
        attached: new Set(mcpServers),
        connections: attach.connections,
        persist: async (servers) => {
          attach.agentConfig.mcpServers = servers;
          await this.chatHistoryStore?.setMcpServers(attach.sessionId, servers).catch((err: unknown) =>
            console.warn(`[SessionManager] Could not record the MCP servers of ${attach.sessionId}:`, err));
        },
      });
      for (const tool of tools) {
        executor.addTool(wrap(tool));
      }
    }
    // One tool per name, the built-in plugins' first: an MCP server's tool of
    // the same name as a plugin's is left out, as mcp_attach leaves it out
    // live. Gateways refuse a request that names one tool twice.
    if (nativePlugins.length > 0) {
      try {
        const loader = await getNativePluginLoader();
        for (const pluginName of nativePlugins) {
          const tools = loader.getToolsForPlugin(pluginName);
          if (!tools) {
            console.warn(`[SessionManager] Native plugin '${pluginName}' not loaded; skipping.`);
            continue;
          }
          for (const tool of tools) {
            if (executor.getTool(tool.name)) continue;
            executor.addTool(wrap(tool));
          }
        }
      } catch (err) {
        console.warn('[SessionManager] Native plugin attach failed:', err);
      }
    }
    if (mcpServers.length > 0) {
      mcpClient = new MCPClientWrapper(mcpServers);
      try {
        await mcpClient.initializeClients();
      } catch (err) {
        console.warn('[SessionManager] MCP init failed:', err);
      }
      for (const serverName of mcpServers) {
        const tools = mcpClient.getToolsForServer(serverName);
        if (!tools) continue;
        for (const tool of tools) {
          if (executor.getTool(tool.name)) continue;
          executor.addTool(wrap(tool));
        }
      }
    }
    if (workflows.length > 0) {
      try {
        const specs: WorkflowToolSpec[] = [];
        const secondaryConnectionId = await ConnectionService.resolveDefaultSecondaryConnectionId().catch(() => undefined);
        for (const wf of workflows) {
          if (!wf?.workflowId) continue;
          const config = await WorkflowService.getWorkflow(wf.workflowId);
          if (!config) {
            console.warn(`[SessionManager] Workflow tool '${wf.workflowId}' not found; skipping.`);
            continue;
          }
          const pinnedParams = resolvePinnedConnectionParams(
            config,
            wf.pinnedParams,
            connection?.id,
            secondaryConnectionId,
          );
          specs.push({ workflowId: wf.workflowId, config, pinnedParams });
        }
        const tools = createWorkflowTools(specs, {
          executor,
          workingDirectory,
          descriptiveMode,
          // When a runner is available (chat sessions) run attached workflows
          // as standalone executions so per-agent connections are respected.
          runWorkflow: workflowRunner
            ? (p) => workflowRunner.run(p)
            : undefined,
        });
        for (const tool of tools) {
          executor.addTool(tool);
        }
      } catch (err) {
        console.warn('[SessionManager] Workflow tool attach failed:', err);
      }
    }
    // Never empty: the rules tools above are always added.
    executor.setAutoPerformTool(true);
    return mcpClient;
  }

  /**
   * Rehydrate a chat session from the history store under its
   * original id. Used when the user opens a chat from the sidebar
   * after the in-memory record was lost (server restart, or the
   * session was never live in this process). Returns null when the
   * id is unknown to the history store, when the persisted
   * agentConfig doesn't carry a connectionId we can rebuild from, or
   * when the connection itself has been deleted.
   */
  private async resumeChatSession(id: string): Promise<ChatSession | null> {
    if (!this.chatHistoryStore) return null;
    const history = await this.chatHistoryStore.getHistory(id);
    if (!history || !history.agentConfig) return null;

    const cfg = (history.agentConfig ?? {}) as Record<string, unknown>;
    if (isCodingProvider(cfg.externalProvider) || cfg.selfImprovement) return null;
    const connectionId = typeof cfg.connectionId === 'string' ? cfg.connectionId : undefined;
    if (!connectionId) return null;

    const savedConnection = await ConnectionService.getConnection(connectionId);
    if (!savedConnection) return null;
    const selected = executionSettings(cfg);
    const connection = { ...savedConnection, ...(selected.model ? { model: selected.model } : {}), ...(selected.effort ? { reasoningEffort: selected.effort } : {}) };

    // Opened even on a deactivated connection, so it can be moved; its turns refuse.
    const executor = await ConnectionService.createExecutor(connection, { allowInactive: true });
    applyExecutionSettings(executor, connection.provider, selected);
    const mcpServers = Array.isArray(cfg.mcpServers) ? (cfg.mcpServers as string[]) : [];
    // A chat saved before the messaging plugin existed gets it too: the tool
    // belongs to the session, and a resumed chat is the same session.
    const ownPlugins = Array.isArray(cfg.nativePlugins) ? (cfg.nativePlugins as string[]) : [];
    // A main chat saved before it had a shell gets the tools a new one has.
    const coordinator = cfg.coordinator === true;
    const mainChat = isMainChat(cfg);
    const nativePlugins = [...new Set([
      ...(coordinator || mainChat ? mainChatPlugins(ownPlugins) : ownPlugins),
      'session-messaging',
    ])];
    const workflows = Array.isArray(cfg.workflows)
      ? (cfg.workflows as ChatWorkflowToolSpec[])
      : [];
    const workingDirectory =
      typeof cfg.projectDirectory === 'string' ? cfg.projectDirectory : undefined;
    const personaId = typeof cfg.personaId === 'string' ? cfg.personaId : undefined;
    const persona = personaId ? await PersonaService.getPersona(personaId) : null;
    const allowedSubagents = persona?.allowedSubagents ?? [];
    // Persisted opt-in to unrestricted delegation (a scoped/general orchestrator
    // chat). Absent on rows created before the field, and on persona chats.
    const allowAllSubagents = coordinator || cfg.allowAllSubagents === true;
    // Older rows predate the field; treat absence as the default (on).
    const descriptiveMode = cfg.descriptiveMode !== false;
    const workflowRunner = new ChatWorkflowRunner(this.workflowManager, connection);
    const mcpConnections: McpConnection[] = [];
    const mcpClient = await this.attachToolSources(
      executor,
      mcpServers,
      nativePlugins,
      workflows,
      workingDirectory,
      workflowRunner,
      descriptiveMode,
      connection,
      { sessionId: id, agentConfig: cfg, connections: mcpConnections },
    );

    if (cfg.coordinator === true) this.attachCoordinator(executor, id);
    const reflection = reflectionOf(cfg);
    if (reflection) this.attachReflection(executor, reflection.id);
    const followup = parseFollowupTarget(cfg.followupOf);
    if (followup) this.attachFollowup(executor, followup.id);
    this.attachResearch(executor, cfg);
    if (mainChat) executor.addTool(createRunWorkflowTool(this, id));

    // A transcript that ENDS with a user message means the assistant
    // turn never happened (the session died between the user-persist and
    // the first turn checkpoint). Don't replay that message into the
    // history — the model would treat it as already answered, and
    // re-sending it would duplicate it. Instead strip it here and hand
    // it back to the UI (snapshot metadata) so it lands in the composer
    // for the user to edit/re-send.
    const historyMessages = [...history.messages];
    let pendingUserMessage: string | undefined;
    const lastMsg = historyMessages[historyMessages.length - 1] as
      | { role?: string; content?: unknown }
      | undefined;
    if (lastMsg?.role === 'user') {
      historyMessages.pop();
      pendingUserMessage = String(lastMsg.content ?? '') || undefined;
    }

    // Seed the executor's own message history so the next user turn is
    // sent with the full prior context. The store persists the
    // SESSION-message shape (assistant turns carry `toolCalls` with
    // embedded results) — NOT the executor wire shape (assistant
    // `tool_calls` + separate `role:'tool'` result messages). Pushing the
    // rows verbatim silently dropped every tool call and result on
    // resume, and since tool-heavy assistant turns often have empty
    // `content`, the model came back knowing almost nothing. Rebuild the
    // wire shape instead.
    const savedPrompt = history.systemPrompt || (typeof cfg.systemPrompt === 'string' ? cfg.systemPrompt : undefined);
    const systemPrompt = cfg.coordinator === true ? COORDINATOR_PROMPT
      : reflection ? reflectionPrompt(reflection)
      : followup ? followupPrompt(followup)
      : mainChat ? resumedMainChatPrompt(savedPrompt) : savedPrompt;
    if (cfg.coordinator === true) cfg.systemPrompt = systemPrompt;
    if (systemPrompt) executor.setSystemPrompt(systemPrompt);
    const exMsgs = executor.getMessages();

    // Prefer the executor's OWN persisted history when the row has one. It is
    // already in wire shape, and — the reason this exists — it is the
    // COMPACTED history. Rebuilding from the display transcript below instead
    // would undo every compaction the session ever performed, so a chat that
    // had been compacted several times came back at its full original size
    // and could no longer fit its own context window. The rebuild stays as
    // the fallback for rows written before the column existed.
    const persistedExecutorMessages = history.executorMessages;
    if (persistedExecutorMessages && persistedExecutorMessages.length > 0) {
      // A transcript ending in an unanswered user turn was stripped above; do
      // the same here so the two paths agree on what is still pending.
      const restored = [...persistedExecutorMessages];
      if (pendingUserMessage !== undefined) {
        const tail = restored[restored.length - 1] as { role?: string } | undefined;
        if (tail?.role === 'user') restored.pop();
      }
      exMsgs.push(...(restored as unknown as Parameters<typeof exMsgs.push>[0][]));
    } else {
      let restoredToolIdx = 0;
    for (const m of historyMessages) {
      const mm = m as {
        role?: string;
        content?: unknown;
        thinking?: unknown;
        toolCalls?: Array<{
          id?: unknown;
          name?: unknown;
          arguments?: unknown;
          result?: unknown;
          error?: unknown;
        }>;
      };
      if (mm.role === 'system') continue;
      const thinking =
        typeof mm.thinking === 'string' && mm.thinking ? { thinking: mm.thinking } : {};
      if (mm.role === 'assistant' && Array.isArray(mm.toolCalls) && mm.toolCalls.length > 0) {
        // Ids may be missing on old rows — synthesise stable ones so the
        // assistant tool_calls and their tool results still pair up.
        const calls = mm.toolCalls.map((tc) => ({
          tc,
          id:
            typeof tc.id === 'string' && tc.id
              ? tc.id
              : `restored_${(restoredToolIdx += 1)}`,
        }));
        exMsgs.push({
          role: 'assistant',
          content: String(mm.content ?? ''),
          ...thinking,
          tool_calls: calls.map(({ tc, id }) => ({
            id,
            name: String(tc.name ?? 'tool'),
            arguments: (tc.arguments && typeof tc.arguments === 'object'
              ? tc.arguments
              : {}) as Record<string, unknown>,
          })),
        } as unknown as Parameters<typeof exMsgs.push>[0]);
        for (const { tc, id } of calls) {
          exMsgs.push({
            role: 'tool',
            tool_call_id: id,
            content: this.stringifyRestoredToolResult(tc.result, tc.error),
          });
        }
      } else {
        exMsgs.push({
          role: (mm.role ?? 'user') as 'user' | 'assistant',
          content: String(mm.content ?? ''),
          ...thinking,
        });
      }
    }
    }

    // Whichever path filled it, the history must not end — or pause anywhere
    // — at an assistant tool call with no result. The store checkpoints after
    // each tool result, so a session that died mid-turn (power cut, crash)
    // resumes exactly there, and every provider then refuses the next turn
    // ("tool_calls must be followed by tool messages responding to each
    // tool_call_id"). Unanswered calls get a result that says so; answered
    // ones are kept, since they are side effects already performed.
    const repair = repairToolExchanges(exMsgs);
    if (repair.filled > 0 || repair.dropped > 0) {
      exMsgs.splice(0, exMsgs.length, ...repair.messages);
      console.warn(
        `[SessionManager] Repaired the executor history of '${id}' on resume: ` +
          `${repair.filled} unanswered tool call(s) given an interrupted result, ` +
          `${repair.dropped} orphan tool result(s) dropped.`,
      );
    }

    const seedMessages: SessionMessage[] = historyMessages.map((m) => {
      const mm = m as {
        role?: string;
        content?: unknown;
        timestamp?: unknown;
        thinking?: unknown;
        toolCalls?: unknown;
        segments?: unknown;
      };
      return {
        role: (mm.role ?? 'user') as SessionMessage['role'],
        content: String(mm.content ?? ''),
        timestamp: typeof mm.timestamp === 'string' ? mm.timestamp : new Date().toISOString(),
        ...(typeof mm.thinking === 'string' && mm.thinking ? { thinking: mm.thinking } : {}),
        ...(Array.isArray(mm.toolCalls) && mm.toolCalls.length > 0
          ? { toolCalls: mm.toolCalls as SessionMessage['toolCalls'] }
          : {}),
        ...(Array.isArray(mm.segments) && mm.segments.length > 0
          ? { segments: mm.segments as SessionMessage['segments'] }
          : {}),
      };
    });

    const sse = new SSEStreamInstrumentation(SESSION_MEMORY_EVENTS, SESSION_MEMORY_BYTES);
    // Restore the persisted transcript tree so `/stream` replays it verbatim
    // (original seq ids and all), before the session emits anything new. This
    // is what makes a resumed session's replay deterministic and complete.
    // A legacy chat has no persisted log, so synthesize one from its messages
    // — otherwise its first new turn would flip `hasEventLog` on with only that
    // turn recorded, and a re-open would drop everything before it.
    // The newest events come back into memory; the rest stay in the store and
    // are replayed from it (EventJournal). A legacy chat with none stored gets
    // a log synthesized from its messages, stored once the session exists.
    const storedTail = this.chatHistoryStore ? await this.chatHistoryStore.readEventTail(id, SESSION_MEMORY_EVENTS) : [];
    const synthesized = storedTail.length > 0 ? [] : synthesizeEventLog(seedMessages);
    if (storedTail.length > 0) sse.importLog(storedTail, { persisted: true });
    else sse.importLog(synthesized);
    // Every run's start and finish, however old: a run cut off by a crash is
    // closed below, and its start may be long out of the tail.
    if (cfg.selfImprovementWorker === true) restrictImprovementWorker(executor);
    const runEvents = this.chatHistoryStore
      ? await this.chatHistoryStore.readEventsOfTypes(id, ['subagent_started', 'subagent_finished'])
      : synthesized;
    const session = new ChatSession(id, executor, sse, {
      goal: history.goal ?? null,
      onIdle: (chat) => this.goals.schedule(chat.id, chat.goal),
      // The title lives in its own column and is updated by setTitle()
      // (LLM-generated titles, manual renames) WITHOUT rewriting
      // agentConfig — so cfg.title only ever holds the name the session
      // was created with, and reading it alone loses every later rename.
      title: history.title ?? (typeof cfg.title === 'string' ? cfg.title : undefined),
      // Re-file through the registry: the task this chat was filed under may
      // have been archived or deleted since, and it must still open.
      scope: getWorkspaceRegistry().resolveScope({
        projectId: history.projectId,
        taskId: history.taskId,
      }),
      systemPrompt,
      toolProfile: cfg.toolProfile === 'coding' || cfg.toolProfile === 'parallel' ? cfg.toolProfile : undefined,
      historyStore: this.chatHistoryStore,
      workingDirectory,
      agentConfig: cfg,
      modelName: connection.model,
      endpoint: connection.baseUrl,
      mcpClient,
      mcpConnections,
      seedMessages,
      resumed: true,
      savedActivity: { status: history.activityStatus, createdAt: history.createdAt, updatedAt: history.updatedAt },
      pendingUserMessage,
      // Stored in agent_config on the first write: a child chat stays one
      // after an idle unload or a restart.
      parentSessionId: typeof cfg.parentSessionId === 'string' ? cfg.parentSessionId : undefined,
      personaId,
      allowedSubagents,
      allowAllSubagents,
      delegateCoding: this.runCodingDelegate,
      codingModels: (provider) => getExecutorModels(provider),
      descriptiveMode,
      workspaceContext: cfg.coordinator === true ? () => this.coordinatorContext()
        : reflection ? () => this.reflectionContext(reflection.id) : undefined,
      onInterrupt: (reason) => workflowRunner.cancelActive(reason),
    });
    workflowRunner.setEmitter((event) => session.pushEvent(event));
    workflowRunner.setAsker((prompt, options, signal, answer) => session.askUser(prompt, options, signal, answer));
    this.sessions.set(id, session);
    if (synthesized.length > 0) await session.storeEvents(synthesized);
    settleInterruptedTurn(session, storedTail.length > 0 ? storedTail : synthesized, runEvents);
    console.log(`[SessionManager] Resumed chat session '${id}' from history (${seedMessages.length} message(s)).`);
    return session;
  }

  /**
   * Render a persisted tool result back into the text form the model saw
   * live. Capped: results were already truncated at live time, but old
   * rows (or reconstructed histories) may carry full payloads and a
   * resume must not re-blow the context window with them.
   */
  private stringifyRestoredToolResult(result: unknown, error: unknown): string {
    const MAX = 8_000;
    let text: string;
    if (error !== undefined && error !== null) {
      text = `[ERROR] ${typeof error === 'string' ? error : JSON.stringify(error)}`;
    } else if (typeof result === 'string') {
      text = result;
    } else if (result === undefined || result === null) {
      text = '(no result recorded)';
    } else {
      try {
        text = JSON.stringify(result);
      } catch {
        text = String(result);
      }
    }
    return text.length > MAX
      ? `${text.slice(0, MAX)}\n… [truncated on resume: ${text.length - MAX} more chars]`
      : text;
  }

  async createWorkflowSession(params: CreateWorkflowSessionParams): Promise<string> {
    const target = params.workflowPath ?? params.workflowId;
    if (!target) throw new Error('workflowPath or workflowId is required.');

    let connectionOverride;
    if (params.connectionId) {
      const conn = await ConnectionService.getConnection(params.connectionId);
      if (!conn) {
        throw new Error(`Connection '${params.connectionId}' not found.`);
      }
      connectionOverride = conn;
    }

    const executionId = await this.workflowManager.startWorkflow(
      target,
      params.params ?? {},
      {
        // A run started through the API has no surrounding chat to inherit a
        // scope from, so it is told which project and task it belongs to.
        workspaceScope: getWorkspaceRegistry().resolveScope({
          projectId: params.projectId,
          taskId: params.taskId,
        }),
        ...(connectionOverride ? { connectionOverride } : {}),
        executionSettings: executionSettings(params),
        ...(params.descriptiveMode ? { descriptiveMode: true } : {}),
        // Only forward an explicit opt-OUT; the manager defaults it on.
        ...(params.logToFile === false ? { logToFile: false } : {}),
        // Plumb the user-supplied title down so it lands in the
        // workflow_executions row at start time. Without this it
        // only lived on the in-memory WorkflowSession and never
        // showed up in the sidebar (which reads from the DB).
        ...(params.title ? { title: params.title } : {}),
        // The chat that launched this run, so the row nests under it.
        ...(params.parentSessionId ? { parentSessionId: params.parentSessionId } : {}),
      },
    );
    const execution = this.workflowManager.getExecutionStatus(executionId);
    if (!execution) {
      throw new Error(`Workflow execution '${executionId}' could not be located after creation.`);
    }

    // Iterative sessions accept free-text chat turns. Prefer the workflow
    // config's own `iterative` flag; allow the caller to force it too.
    const workflowConfig = (execution as { workflowConfig?: { iterative?: boolean } }).workflowConfig;
    const iterative = params.iterative === true || workflowConfig?.iterative === true;

    const id = this.generateId();
    const session = new WorkflowSession(
      id,
      this.workflowManager,
      executionId,
      target,
      execution.sseInstrumentation,
      { title: params.title, iterative, parentSessionId: params.parentSessionId },
    );
    this.sessions.set(id, session);
    this.workflowRuns.set(id, { executionId, iterative });
    await this.sessionStore?.setWorkflowSession?.(executionId, id)
      .catch((err) => console.warn(`[SessionManager] Could not store the session id of run '${executionId}':`, err));
    return id;
  }

  /**
   * Spin up a new workflow editor session — an LLM chat that mutates a
   * draft StateGraphConfig via structured tools. If `baseWorkflowId` is
   * provided the draft starts from that workflow; otherwise it begins
   * from an empty stub.
   */
  async createWorkflowEditorSession(params: {
    connectionId: string;
    baseWorkflowId?: string;
    draftName?: string;
  }): Promise<string> {
    const connection = await ConnectionService.getConnection(params.connectionId);
    if (!connection) {
      throw new Error(`Connection '${params.connectionId}' not found.`);
    }
    const executor = await ConnectionService.createExecutor(connection);

    const { WorkflowService, normalizeStateGraphConfig } = await import('@syndatis-agent/core/services');
    let draft;
    if (params.baseWorkflowId) {
      const loaded = await WorkflowService.getWorkflow(params.baseWorkflowId);
      if (!loaded) {
        throw new Error(`Workflow '${params.baseWorkflowId}' not found.`);
      }
      draft = loaded;
    } else {
      draft = WorkflowEditorSession.initialDraft(params.draftName);
    }
    // Backfill required fields (notably `description: string`) so the
    // session never starts with a draft that already fails the strict
    // schema guard — that would silently disable Save and confuse the
    // user.
    draft = normalizeStateGraphConfig(draft);

    const id = `editor_${this.generateId()}`;
    const sse = new SSEStreamInstrumentation();
    const session = new WorkflowEditorSession(id, executor, sse, {
      connectionId: params.connectionId,
      draft,
      baseWorkflowId: params.baseWorkflowId,
    });
    this.editorSessions.set(id, session);
    return id;
  }

  getEditorSession(id: string): WorkflowEditorSession | null {
    return this.editorSessions.get(id) ?? null;
  }

  async deleteEditorSession(id: string): Promise<boolean> {
    const session = this.editorSessions.get(id);
    if (!session) return false;
    session.shutdown();
    await WorkflowEditorSession.cleanupTestRunArtifact(id);
    this.editorSessions.delete(id);
    return true;
  }

  /**
   * Test-run drafts editors left behind: editor sessions live in memory only,
   * so at startup every stashed draft belongs to an editor that is gone.
   */
  async removeOrphanedEditorDrafts(): Promise<number> {
    const live = new Set([...this.editorSessions.keys()].map((id) => `${EDITOR_TEST_PREFIX}${id}`));
    let removed = 0;
    for (const id of await WorkflowService.listWorkflowIds()) {
      if (!id.startsWith(EDITOR_TEST_PREFIX) || live.has(id)) continue;
      if (await WorkflowService.deleteWorkflow(id).catch(() => false)) removed += 1;
    }
    return removed;
  }

  /**
   * Convenience for the test-run endpoint: stashes the editor's draft
   * under a temp id and creates a workflow session against it. The temp
   * id is deleted when the editor session itself is removed.
   */
  async testRunEditorDraft(
    editorSessionId: string,
    params: { params?: Record<string, unknown>; title?: string; connectionId?: string; model?: string; effort?: string },
  ): Promise<string> {
    const editor = this.editorSessions.get(editorSessionId);
    if (!editor) {
      throw new Error(`Editor session '${editorSessionId}' not found.`);
    }
    const tempId = await editor.stashTestDraft();
    return this.createWorkflowSession({
      workflowId: tempId,
      params: params.params,
      title: params.title ?? `Test run · ${editor.getSnapshot().draft.name}`,
      connectionId: params.connectionId,
      ...executionSettings(params),
    });
  }

  getSession(id: string): Session | null {
    return this.sessions.get(id) ?? null;
  }

  /**
   * The session a workflow execution belongs to. A workflow state's tools run
   * under the execution id (`runWithSessionContext`), while the session the
   * rest of the server knows is the one `/api/agent-sessions/:id` addresses.
   */
  sessionIdForExecution(executionId: string): string | null {
    for (const [id, run] of this.workflowRuns) {
      if (run.executionId === executionId) return id;
    }
    for (const [id, session] of this.sessions) {
      if (session instanceof WorkflowSession && session.executionId === executionId) return id;
    }
    return null;
  }

  /**
   * Async variant that falls back to `resumeChatSession` or
   * `resumeWorkflowSession` when the id isn't live in this process.
   *
   * Order matters:
   *   1. live `sess_xxx` / `exec_xxx` from this.sessions
   *   2. workflow execution rows (id == executionId) — common path
   *      for the sidebar opening a historical workflow
   *   3. chat history rows — opening a past chat from the sidebar
   *
   * Workflow rehydration is dormant by default: the in-memory
   * WorkflowExecution is rebuilt with agent.fromJSON applied, but the
   * run loop is NOT started. POST /api/agent-sessions/:id/resume
   * is what kicks the runtime again.
   */
  async getOrResumeSession(id: string): Promise<Session | null> {
    const live = this.sessions.get(id);
    if (live) return live;
    const pending = this.resuming.get(id);
    if (pending) return pending;
    const resume = (async () => {
      // One leaving memory is rebuilt once it has closed; one whose last save failed stays.
      await this.unloading.get(id);
      return this.sessions.get(id) ?? await this.restoreSession(id);
    })().finally(() => this.resuming.delete(id));
    this.resuming.set(id, resume);
    return resume;
  }

  private async restoreSession(id: string): Promise<Session | null> {
    // A workflow session unloaded while idle, or started before a restart.
    const run = await this.workflowRunOf(id);
    if (run) return this.resumeWorkflowSession(run.executionId, id, run.iterative);
    if (this.chatHistoryStore && await this.chatHistoryStore.isSelfImprovement?.(id)) {
      const history = await this.chatHistoryStore.getHistory(id);
      const config = history.agentConfig;
      if (config?.selfImprovement && typeof config.projectDirectory === 'string') {
        const session = new SelfImprovementSession(id, config.selfImprovement as SelfImprovementRequest, config.projectDirectory, this, this.chatHistoryStore, {
          progress: history.externalState?.progress as ImprovementProgress ?? { next: 0, reports: [] },
          messages: history.messages as unknown as SessionMessage[],
          status: history.activityStatus as SessionSnapshot['status'],
          createdAt: history.createdAt,
          events: await this.chatHistoryStore.readEventTail(id, SESSION_MEMORY_EVENTS),
        });
        this.sessions.set(id, session);
        return session;
      }
    }
    const coding = await this.resumeCodingSession(id);
    if (coding) return coding;
    const wf = await this.resumeWorkflowSession(id);
    if (wf) return wf;
    return await this.resumeChatSession(id);
  }

  /**
   * Build a WorkflowSession wrapping either a live in-memory execution
   * or a freshly-hydrated one (from persisted row + snapshot). The
   * session is stored under the executionId as the key, mirroring
   * sidebar IDs to the in-memory map, or under the session id a run
   * started this boot was given. Returns null when no persisted row matches.
   */
  private async resumeWorkflowSession(executionId: string, sessionId = executionId, forceIterative = false): Promise<WorkflowSession | null> {
    const exec = await this.workflowManager.hydrateExecutionFromRow(executionId);
    if (!exec) return null;

    // Re-derive the iterative flag from the workflow config so a reopened /
    // restarted iterative session still renders as chat (not the workflow view).
    const iterative = forceIterative ||
      (exec as { workflowConfig?: { iterative?: boolean } }).workflowConfig?.iterative === true;
    // The run's title and the chat that launched it are on its row, not on the execution.
    const row = await this.sessionStore?.getWorkflow(executionId).catch(() => null);

    const session = new WorkflowSession(
      sessionId,
      this.workflowManager,
      executionId,
      exec.workflowPath,
      exec.sseInstrumentation,
      {
        iterative,
        ...(row?.title ? { title: row.title } : {}),
        ...(row?.parentSessionId ? { parentSessionId: row.parentSessionId } : {}),
      },
    );
    this.sessions.set(sessionId, session);
    console.log(`[SessionManager] Revived workflow session '${executionId}' (status=${exec.status}).`);
    return session;
  }

  /**
   * Resume an interrupted/paused workflow run by executionId.
   * Returns true when the WorkflowManager actually started the loop,
   * false when the run wasn't in a resumable state (no snapshot,
   * already running, or already completed). Idempotent.
   */
  async resumeWorkflow(id: string): Promise<boolean> {
    return await this.workflowManager.resumeWorkflow(this.executionIdOf(id));
  }

  /** The run a session id was given to when it started, this boot or an earlier one. */
  private async workflowRunOf(id: string): Promise<{ executionId: string; iterative: boolean } | undefined> {
    const known = this.workflowRuns.get(id);
    if (known) return known;
    const executionId = await this.sessionStore?.executionOfSession?.(id).catch(() => null);
    if (!executionId) return undefined;
    const run = { executionId, iterative: false };
    this.workflowRuns.set(id, run);
    return run;
  }

  /** Continue a run that session `parentId` started in the background and that stopped short. */
  async resumeStartedWorkflow(parentId: string, id: string): Promise<{ sessionId: string; executionId: string }> {
    await this.workflowRunOf(id);
    const executionId = this.executionIdOf(id);
    const row = await this.workflowManager.getPersistedExecution(executionId);
    if (row?.parentSessionId !== parentId) throw new Error(`No workflow run '${id}' that this chat started.`);
    if (!await this.workflowManager.resumeWorkflow(executionId)) throw new Error('That run cannot be resumed: it is running or has completed.');
    return { sessionId: this.sessionIdForExecution(executionId) ?? executionId, executionId };
  }

  /**
   * The execution a workflow session id names (itself for a revived run, and
   * any other id unchanged): what a run's stored events are keyed by.
   */
  private executionIdOf(id: string): string {
    const session = this.sessions.get(id);
    return session instanceof WorkflowSession ? session.executionId : this.workflowRuns.get(id)?.executionId ?? id;
  }

  /**
   * Ready-to-send `human_input_required` event for a run currently paused
   * on a HumanInTheLoop state, or null. Lets the stream route re-surface
   * the input form to a (re)subscribing client.
   *
   * The stream route calls this with the SESSION id (`sess_…`), but the
   * pending-input map is keyed by the EXECUTION id (`exec_…`). Translate via
   * the live WorkflowSession so a reconnecting client actually re-receives
   * the form. (Falls back to treating the argument as an executionId so a
   * direct `exec_…` caller still works.)
   */
  getPendingHumanInputEvent(sessionId: string): { type: string; data: Record<string, unknown> } | null {
    const session = this.sessions.get(sessionId);
    if (session instanceof CodingSession || session instanceof ChatSession) return session.getPendingInput() as { type: string; data: Record<string, unknown> } ?? null;
    return this.workflowManager.getPendingHumanInputEvent(this.executionIdOf(sessionId));
  }

  /**
   * Every live session's head: no `messages` (see `Session.getHead`). After a
   * restart a workflow run can be open both under the session id it was started
   * with and under its execution id; it is one run, listed under the first.
   */
  listSessions(): SessionSnapshot[] {
    const sessions = [...this.sessions.values()];
    const named = new Set(sessions.flatMap((s) => s instanceof WorkflowSession && s.id !== s.executionId ? [s.executionId] : []));
    return sessions.filter((s) => !(s instanceof WorkflowSession && s.id === s.executionId && named.has(s.id))).map((s) => s.getHead());
  }

  /**
   * Move a chat to another connection, and optionally a model on it: its
   * saved settings change, and a loaded chat is dropped from memory so its
   * next use rebuilds it on the new connection from its saved history (a
   * loaded chat keeps the executor it was built with). A running chat is
   * stopped and moved: its model running out of credit mid-turn is the usual
   * reason to move one.
   */
  async switchChatConnection(
    id: string,
    connectionId?: string,
    model?: string | null,
    note?: string,
    effort?: string | null,
  ): Promise<{ ok: true; connectionId?: string; model?: string; effort?: string; continued: boolean } | { ok: false; status: number; error: string }> {
    const current = await this.getOrResumeSession(id);
    if (!current) return { ok: false, status: 404, error: `No saved chat '${id}'.` };
    let selected;
    try { selected = executionSettings({ model: model ?? undefined, effort: effort ?? undefined }); } catch (error) { return { ok: false, status: 400, error: (error as Error).message }; }
    const ownId = current instanceof CodingSession || (!connectionId && current instanceof ChatSession) ? current.getConnectionId() : undefined;
    const pairingError = 'A chat on a CLI connection keeps its CLI session; start a new chat on the other connection.';
    if (current instanceof CodingSession) {
      if (connectionId && connectionId !== ownId) return { ok: false, status: 400, error: pairingError };
      // Only what the caller sent is resolved and written: an effort-only
      // change used to put the current model through the resolver too, and
      // was refused over a model the user never touched. `null` unsets.
      const provider = current.params.provider;
      const change: CodingSettingsChange = {};
      if (model === null) change.model = null;
      else if (selected.model) {
        const chosen = await resolveCodingModel(provider, selected.model, undefined);
        if (!chosen.ok) return { ok: false, status: 400, error: chosen.error };
        change.model = chosen.model ?? selected.model;
      }
      const nextModel = change.model === undefined ? current.params.model : change.model ?? DEFAULT_CODING_MODELS[provider];
      if (effort === null) change.effort = null;
      else if (selected.effort) {
        const chosen = await resolveCodingModel(provider, nextModel, selected.effort);
        if (!chosen.ok) return { ok: false, status: 400, error: chosen.error };
        change.effort = chosen.effort ?? selected.effort;
      } else if (change.model !== undefined && nextModel !== current.params.model) {
        // An effort belongs to the model it was chosen for.
        change.effort = null;
      }
      await current.setExecutionSettings(change);
      return { ok: true, connectionId: ownId, model: current.params.model, effort: current.params.effort, continued: false };
    }
    if (!(current instanceof ChatSession)) return { ok: false, status: 400, error: 'Only chats have execution settings.' };
    if (!connectionId) {
      await current.setExecutionSettings({ ...selected, ...(model === null ? { model: null } : {}), ...(effort === null ? { effort: null } : {}) });
      const metadata = current.getSnapshot().metadata as { model?: string; effort?: string };
      return {
        ok: true, connectionId: ownId, continued: false,
        model: model === null ? metadata?.model : selected.model ?? metadata?.model,
        effort: effort === null ? undefined : selected.effort ?? metadata?.effort,
      };
    }
    const connection = await ConnectionService.getConnection(connectionId);
    if (!connection) return { ok: false, status: 404, error: `Connection '${connectionId}' not found.` };
    if (isAgentProvider(connection.provider)) return { ok: false, status: 400, error: pairingError };
    if (!(await ConnectionService.canRun(connection))) return { ok: false, status: 409, error: new ConnectionInactiveError(connection).message };
    if (!this.chatHistoryStore) return { ok: false, status: 503, error: 'No chat history store.' };
    const live = this.sessions.get(id);
    if (live && !(live instanceof ChatSession)) {
      return { ok: false, status: 400, error: 'Only chats run on a connection; this session drives its own provider.' };
    }
    const wanted = selected.model;
    // A running chat is moved too: the reason to move one is usually that its
    // model stopped answering mid-turn (out of credit, rate-limited). Its turn
    // is stopped and saved, and it is told to carry on on the new connection.
    const busy = live ? BUSY_STATUSES.has(live.getSnapshot().status) : false;
    const from = busy && live ? await ConnectionService.getConnection(live.getConnectionId() ?? '').catch(() => null) : null;
    const fromModel = live ? (live.getSnapshot().metadata as { model?: string } | undefined)?.model : undefined;
    if (busy && live) {
      live.interrupt(`Moving this chat to the connection '${connection.name ?? connectionId}'.`);
      if (!(await live.settled(SWITCH_SETTLE_MS))) {
        return { ok: false, status: 409, error: `The running turn did not stop within ${SWITCH_SETTLE_MS / 1000} s; try again.` };
      }
    }
    const target = {
      connectionId,
      provider: connection.provider,
      model: wanted ?? null,
      modelName: wanted ?? connection.model ?? null,
      endpoint: connection.baseUrl ?? null,
    };
    let changed = await this.chatHistoryStore.setConnection(id, target);
    // A chat is first written with its first message: one opened and moved
    // before anything was said had no row to change, and the move answered
    // "No saved chat". It is saved now, as it stands, and then moved.
    if (changed === 0 && live) {
      await live.flush();
      changed = await this.chatHistoryStore.setConnection(id, target);
    }
    if (changed === 0) return { ok: false, status: 404, error: `No saved chat '${id}'.` };
    if (selected.effort) await this.chatHistoryStore.setExecutionSettings(id, { effort: selected.effort });
    if (live) {
      try {
        await live.shutdown();
      } catch (err) {
        console.warn(`[SessionManager] shutdown error for ${id}:`, err);
      }
      this.sessions.delete(id);
    }
    if (busy) {
      const resumed = await this.getOrResumeSession(id);
      if (resumed instanceof ChatSession) {
        const describe = (c: { name?: string; id: string; model?: string } | null | undefined, m?: string) =>
          c ? `${c.name ?? c.id}${(m ?? c.model) ? ` (${m ?? c.model})` : ''}` : 'its previous connection';
        const toModel = wanted ?? connection.model;
        const moved = from?.id === connection.id
          ? `it now runs ${toModel ?? 'the connection\'s default model'} on ${connection.name ?? connection.id}, no longer ${fromModel ?? 'its previous model'}`
          : `it now runs on ${describe(connection, wanted)}, no longer on ${describe(from, fromModel)}`;
        const message =
          `The user moved this chat to another connection while your turn was running: ${moved}. ` +
          `Your turn was stopped for the move, so ` +
          `the step you were in the middle of may not have finished: check before relying on it, then carry on where ` +
          `you stopped.${note?.trim() ? `\n\nThe user's note: ${note.trim()}` : ''}`;
        void resumed.sendMessage(message).catch((err) => console.warn(`[SessionManager] continuing ${id} after the move:`, err));
      }
    }
    return { ok: true, connectionId, ...(wanted ? { model: wanted } : {}), ...(selected.effort ? { effort: selected.effort } : {}), continued: busy };
  }

  /** Events of a session the store does not hold yet (a live session's newest). */
  private unsaved(id: string, keep: (b: BufferedEvent) => boolean): BufferedEvent[] {
    const live = this.sessions.get(id);
    return live ? live.sseInstrumentation.exportLog().filter(keep) : [];
  }

  /** The outline a session is replayed in (see replay-outline.ts): which runs stay open. */
  async replayOutline(id: string): Promise<ReplayOutline> {
    const types = ['subagent_started', 'subagent_finished'];
    const stored = this.chatHistoryStore ? await this.chatHistoryStore.readEventsOfTypes(this.executionIdOf(id), types).catch(() => []) : [];
    const seen = new Set(stored.map((b) => b.seq));
    return outlineFor([...stored, ...this.unsaved(id, (b) => types.includes(b.event.type) && !seen.has(b.seq))]);
  }

  /**
   * Where an outline replay limited to the last `turns` user turns starts, or
   * undefined when the session has no more turns than that (or no store).
   */
  async replayWindowStart(id: string, turns: number, maxEvents = REPLAY_WINDOW_EVENTS): Promise<number | undefined> {
    if (!this.chatHistoryStore || turns < 1) return undefined;
    try {
      const last = (await this.chatHistoryStore.readEventTail(this.executionIdOf(id), 1))[0]?.seq ?? 0;
      const from = await this.windowStart(id, turns, maxEvents, last + 1);
      return from > 1 ? from : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Where `turns` user turns before `before` start, but no more than
   * `maxEvents` back: one turn of a long Codex run can hold thousands of
   * events. Capped, it starts at the first turn inside the cap, or mid-turn
   * when the last turn alone is longer.
   */
  private async windowStart(id: string, turns: number, maxEvents: number, before: number): Promise<number> {
    const store = this.chatHistoryStore!;
    const byTurns = (await store.turnStartSeq(this.executionIdOf(id), turns, before)) ?? 1;
    const cap = before - maxEvents;
    if (byTurns >= cap) return byTurns;
    return (await store.firstTurnFrom(this.executionIdOf(id), cap, before)) ?? Math.max(1, cap);
  }

  /**
   * The `turns` user turns before `beforeSeq`, as an outline (finished
   * subagent runs collapsed, long results cut), for a client that opened the
   * session at a window and asks for what came earlier. `fromSeq` is where
   * they start; `more` says whether anything is stored before that.
   */
  async readEarlier(id: string, beforeSeq: number, turns: number, maxEvents = REPLAY_WINDOW_EVENTS): Promise<{ events: BufferedEvent[]; fromSeq: number; more: boolean }> {
    if (!this.chatHistoryStore) return { events: [], fromSeq: 1, more: false };
    const fromSeq = await this.windowStart(id, turns, maxEvents, beforeSeq);
    const outline = await this.replayOutline(id);
    const events: BufferedEvent[] = [];
    let after = fromSeq - 1;
    for (;;) {
      const page = await this.chatHistoryStore.readEvents(this.executionIdOf(id), { afterSeq: after, beforeSeq, limit: 2_000, outline: outline.filter });
      for (const b of page) {
        const out = outline.transform(b);
        if (out) events.push({ seq: b.seq, event: out });
      }
      if (page.length < 2_000) break;
      after = page[page.length - 1].seq;
    }
    return { events, fromSeq, more: fromSeq > 1 && await this.chatHistoryStore.hasEventsBefore(this.executionIdOf(id), fromSeq) };
  }

  /** One subagent run's events between its start and end, results cut as in an outline; the newest RUN_EVENTS_MAX. */
  async readRunEvents(id: string, runId: string, fromSeq: number, toSeq: number): Promise<{ events: BufferedEvent[]; omitted: number }> {
    const stored = this.chatHistoryStore
      ? await this.chatHistoryStore.readRunEvents(this.executionIdOf(id), runId, { fromSeq, toSeq, limit: RUN_EVENTS_MAX })
      : { events: [], omitted: 0 };
    const seen = new Set(stored.events.map((b) => b.seq));
    const ofRun = (b: BufferedEvent) =>
      b.seq >= fromSeq && b.seq <= toSeq && !seen.has(b.seq) && b.event.type.startsWith('subagent_')
      && (b.event.data as { runId?: unknown } | undefined)?.runId === runId;
    const events = [...stored.events, ...this.unsaved(id, ofRun)]
      .sort((a, b) => a.seq - b.seq)
      .map((b) => ({ seq: b.seq, event: cutEvent(b.event, b.seq) }));
    return { events, omitted: stored.omitted };
  }

  /** One event whole, for a tool result an outline cut. */
  async readEvent(id: string, seq: number): Promise<BufferedEvent | null> {
    const [live] = this.unsaved(id, (b) => b.seq === seq);
    if (live) return live;
    return this.chatHistoryStore ? this.chatHistoryStore.readEvent(this.executionIdOf(id), seq) : null;
  }

  /** The sessions working now: an element one of them holds in progress is not stale. */
  runningSessionIds(): string[] {
    const ids: string[] = [];
    for (const [id, session] of this.sessions) {
      if (session.status === 'running' || session.status === 'waiting-input') ids.push(id);
    }
    return ids;
  }

  /**
   * What a session is filed under, for the TODO: a live session's own scope,
   * else the stored chat's. `undefined` when nobody knows the session; an
   * unfiled one reads as General / Default, like everywhere else.
   */
  private async todoScopeOf(id: string): Promise<{ projectId?: string; taskId?: string } | undefined> {
    const live = this.sessions.get(id);
    if (live) {
      const metadata = live.getHead().metadata as { projectId?: unknown; taskId?: unknown } | undefined;
      return {
        ...(typeof metadata?.projectId === 'string' ? { projectId: metadata.projectId } : {}),
        ...(typeof metadata?.taskId === 'string' ? { taskId: metadata.taskId } : {}),
      };
    }
    const [head] = (await this.chatHistoryStore?.listSessionHeads([id])) ?? [];
    return head ? { projectId: head.projectId, taskId: head.taskId } : undefined;
  }

  /**
   * Which of `ids` can still come back: a session that is loaded or stored as
   * a chat, or a workflow run that is stored and unfinished (running, paused
   * or interrupted: the ones a restart leaves resumable).
   */
  private async existingSessionIds(ids: string[]): Promise<string[]> {
    const found = new Set(ids.filter((id) => this.sessions.has(id)));
    let rest = ids.filter((id) => !found.has(id));
    if (rest.length && this.chatHistoryStore) {
      for (const head of await this.chatHistoryStore.listSessionHeads(rest)) found.add(head.id);
      rest = rest.filter((id) => !found.has(id));
    }
    if (rest.length && typeof this.workflowManager.unfinishedExecutions === 'function') {
      for (const id of await this.workflowManager.unfinishedExecutions(rest)) found.add(id);
    }
    return [...found];
  }

  /**
   * Which of `ids` are sessions the server still has: loaded, stored as a
   * chat or coding session, or a workflow run on file in any state. Wider
   * than {@link existingSessionIds}: a finished run cannot come back, but it
   * is still there, and its list is not an orphan.
   */
  private async knownSessionIds(ids: string[]): Promise<string[]> {
    const found = new Set(ids.filter((id) => this.sessions.has(id)));
    let rest = ids.filter((id) => !found.has(id));
    if (rest.length && this.chatHistoryStore) {
      for (const head of await this.chatHistoryStore.listSessionHeads(rest)) found.add(head.id);
      rest = rest.filter((id) => !found.has(id));
    }
    if (rest.length && typeof this.workflowManager.knownExecutions === 'function') {
      for (const id of await this.workflowManager.knownExecutions(rest)) found.add(id);
    }
    return [...found];
  }

  /** The directory a session works in: a live session's, else the stored chat's. */
  private async directoryOf(id: string): Promise<string | undefined> {
    const live = this.sessions.get(id);
    const config = live
      ? live.getHead().metadata as { projectDirectory?: unknown } | undefined
      : (await this.chatHistoryStore?.getHistory(id).catch(() => undefined))?.agentConfig as { projectDirectory?: unknown } | undefined;
    return typeof config?.projectDirectory === 'string' && config.projectDirectory ? config.projectDirectory : undefined;
  }

  /**
   * A project or task was deleted and its stored sessions re-filed under
   * `home`: the loaded ones follow, so their next turn is not still filed
   * under a name somebody may give to a new project.
   */
  refileSessions(deleted: { projectIds: string[]; taskIds: string[] }, home: { projectId: string; taskId: string }): number {
    let moved = 0;
    for (const session of this.sessions.values()) {
      if (!(session instanceof ChatSession || session instanceof CodingSession)) continue;
      const filed = session.getHead().metadata as { projectId?: unknown; taskId?: unknown } | undefined;
      const inProject = typeof filed?.projectId === 'string' && deleted.projectIds.includes(filed.projectId);
      const inTask = typeof filed?.taskId === 'string' && deleted.taskIds.includes(filed.taskId);
      if (!inProject && !inTask) continue;
      session.setScope(home);
      moved += 1;
    }
    return moved;
  }

  /**
   * The TODO side of deleting a session, once the session itself is stopped
   * and gone: its own list goes with it, unless a run that can still come
   * back is bound into it (a delegate's session, an unfinished workflow run),
   * when the list is detached and kept whole. Never fails the deletion: a
   * list that could not be removed stays closed to the deleted session and is
   * reported here.
   */
  private async dropTodoList(id: string): Promise<void> {
    if (!this.todos) return;
    try {
      const outcome = await this.todos.sessionDeleted(id);
      if (outcome.neededBy.length) console.log(`[SessionManager] ${outcome.list} kept after its session was deleted: still needed by ${outcome.neededBy.join(', ')}.`);
    } catch (err) {
      console.warn(`[SessionManager] TODO list of deleted session ${id} was not removed:`, err);
    }
  }

  async deleteSession(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    // Its own TODO list is closed to it first: a turn still unwinding below
    // is refused from here on, and cannot write the list back once it is gone.
    this.todos?.revokeSession(id);
    if (!session) {
      // Not live in memory — it is shown from the DB, either as a persisted
      // chat (chat_history) or a workflow run (executions). Try both stores;
      // it's deleted if either had it. (Previously only executions were tried,
      // so deleting a persisted chat silently failed.)
      let removed = false;
      try {
        if (((await this.chatHistoryStore?.deleteChat(id)) ?? 0) > 0) removed = true;
      } catch (err) {
        console.warn(`[SessionManager] deleteChat for ${id}:`, err);
      }
      try {
        if (await this.workflowManager.deleteExecution(this.executionIdOf(id))) removed = true;
      } catch (err) {
        if (!removed) console.warn(`[SessionManager] deleteExecution for unknown session ${id}:`, err);
      }
      this.workflowRuns.delete(id);
      if (removed) await this.dropTodoList(id);
      return removed;
    }
    // Request release before interrupting the turn. Protected workloads keep
    // their slots until empty; repeat afterwards for grants taken during exit.
    const releaseHardware = () => {
      try {
        getHardwareQueueProvider()?.releaseSession(id);
      } catch (err) {
        console.warn(`[SessionManager] hardware queue release error for ${id}:`, err);
      }
    };
    releaseHardware();
    // A turn in flight is stopped, and shutdown waits for it to unwind (a
    // chat's, a coding run's), so nothing of it is still working afterwards.
    try {
      if (['running', 'waiting-input'].includes(session.getHead().status)) session.interrupt('The session was deleted.');
    } catch (err) {
      console.warn(`[SessionManager] interrupt error for ${id}:`, err);
    }
    try {
      await session.shutdown();
    } catch (err) {
      console.warn(`[SessionManager] shutdown error for ${id}:`, err);
    }
    releaseHardware();
    // Also drop the persisted row so the run/chat doesn't reappear in the
    // sidebar on the next refresh (the in-memory removal below is not enough):
    // workflow runs live in `executions`, chats in `chat_history`.
    if (session instanceof WorkflowSession) {
      try {
        await this.workflowManager.deleteExecution(session.executionId);
      } catch (err) {
        console.warn(`[SessionManager] deleteExecution error for ${id}:`, err);
      }
    } else {
      try {
        await this.chatHistoryStore?.deleteChat(id);
      } catch (err) {
        console.warn(`[SessionManager] deleteChat error for ${id}:`, err);
      }
    }
    this.sessions.delete(id);
    this.workflowRuns.delete(id);
    // A run open under its other id as well (see `listSessions`) is gone there too.
    if (session instanceof WorkflowSession) {
      for (const [other, twin] of [...this.sessions]) {
        if (twin instanceof WorkflowSession && twin.executionId === session.executionId) this.sessions.delete(other);
      }
    }
    // Last, with the session stopped (see above) and gone.
    await this.dropTodoList(id);
    return true;
  }

  /**
   * What a coordinator chat is told before each turn: the projects, and the
   * running and paused tasks. (The full overview took seconds to build.)
   */
  private async coordinatorContext(): Promise<string> {
    const { generatedAt, running, paused } = await this.dashboard.get(24);
    const registry = getWorkspaceRegistry();
    const projects = registry.listProjects().map(({ id, name, status, statusNote, nextStep, defaultDirectory }) => ({
      id, name, status, statusNote, nextStep, defaultDirectory,
      tasks: registry.listTasks(id).map((t) => ({ id: t.id, name: t.name, status: t.status })),
    }));
    const task = (t: (typeof running)[number]) => ({
      id: t.id, title: t.title, kind: t.kind, projectId: t.projectId, taskId: t.taskId, state: t.state,
      lastActivityAt: t.lastActivityAt, summary: t.summary.slice(0, 400),
      runningUnder: t.active.map((a) => ({ id: a.id, title: a.title, kind: a.kind })),
      ...(t.pause ? { pausedAt: t.pause.pausedAt, pauseReason: t.pause.reason } : {}),
    });
    return JSON.stringify({ generatedAt, projects, runningTasks: running.map(task), pausedTasks: paused.map(task) });
  }

  private attachCoordinator(executor: LLMExecutor, id: string): void {
    for (const tool of createCoordinatorTools(this)) executor.addTool(tool);
    executor.addTool(createRunWorkflowTool(this, id, coordinatorPlacement));
    executor.setAutoPerformTool(true);
  }

  private attachReflection(executor: LLMExecutor, targetId: string): void {
    for (const tool of createReflectionTools(this, targetId)) executor.addTool(tool);
    executor.setAutoPerformTool(true);
  }

  private attachFollowup(executor: LLMExecutor, targetId: string): void {
    for (const tool of createFollowupTools(this, targetId)) executor.addTool(tool);
    executor.setAutoPerformTool(true);
  }

  /** A chat opened on areas of the research map reads their knowledge across projects. */
  private attachResearch(executor: LLMExecutor, config: Record<string, unknown>): void {
    const areas = researchAreasOf(config);
    for (const tool of areas ? createResearchTools(areas) : []) executor.addTool(tool);
  }

  /** Gather previous connection details and (optionally) ask the previous model for a handoff note. */
  private async buildFollowupTarget(
    source: Session,
    meta: Record<string, unknown>,
    includeHandoffNote: boolean,
  ): Promise<FollowupTarget> {
    const head = source.getHead();
    const title = head.title?.trim() || (head.type === 'workflow' ? 'Workflow run' : 'Chat');
    const prevConnectionId = typeof meta.connectionId === 'string' && meta.connectionId.trim() ? meta.connectionId : undefined;
    const prevConnection = prevConnectionId ? await ConnectionService.getConnection(prevConnectionId).catch(() => null) : null;
    const prevProvider = typeof meta.externalProvider === 'string' && meta.externalProvider.trim()
      ? meta.externalProvider
      : prevConnection?.provider ?? (typeof meta.provider === 'string' && meta.provider.trim() ? meta.provider : undefined);
    const prevModel = typeof meta.model === 'string' && meta.model.trim() ? meta.model : prevConnection?.model;
    const prevEffort = typeof meta.effort === 'string' && meta.effort.trim() ? meta.effort : undefined;
    let handoffNote: string | undefined;
    if (includeHandoffNote) {
      handoffNote = await this.generateHandoffNote(source);
    }
    return {
      id: source.id,
      title,
      ...(prevConnectionId ? { connectionId: prevConnectionId } : {}),
      ...(prevConnection?.name ? { connectionName: prevConnection.name } : {}),
      ...(prevProvider ? { provider: prevProvider } : {}),
      ...(prevModel ? { model: prevModel } : {}),
      ...(prevEffort ? { effort: prevEffort } : {}),
      ...(handoffNote ? { handoffNote } : {}),
    };
  }

  /** Ask the previous chat model to write a handoff note summarizing its work up to date. */
  private async generateHandoffNote(source: Session): Promise<string> {
    if (source.type !== 'chat') {
      throw Object.assign(new Error('Only chat sessions can write a handoff note.'), { status: 400 });
    }
    if (BUSY_STATUSES.has(source.status)) {
      throw Object.assign(
        new Error('This session is currently running; wait for it to finish, or start the followup without a handoff note.'),
        { status: 409 },
      );
    }
    const refusal = source.messageRefusal();
    if (refusal) throw Object.assign(new Error(refusal), { status: 409 });
    const beforeAssistants = source.recentMessages(Number.MAX_SAFE_INTEGER).filter((m) => m.role === 'assistant').length;
    try {
      await source.sendMessage(HANDOFF_NOTE_PROMPT);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw Object.assign(
        new Error(`Could not generate a handoff note from the previous model: ${reason} Retry without the handoff note option.`),
        { status: 502, expose: true },
      );
    }
    if (source.status === 'error' || source.status === 'interrupted') {
      const reason = source.getHead().error || `session ended with status '${source.status}'`;
      throw Object.assign(
        new Error(`Could not generate a handoff note from the previous model: ${reason}. Retry without the handoff note option.`),
        { status: 502, expose: true },
      );
    }
    const afterAssistants = source.recentMessages(Number.MAX_SAFE_INTEGER).filter((m) => m.role === 'assistant');
    const note = afterAssistants.length > beforeAssistants
      ? afterAssistants[afterAssistants.length - 1]?.content?.trim()
      : undefined;
    if (!note) {
      throw Object.assign(
        new Error('The previous model did not return a handoff note. Retry without the handoff note option.'),
        { status: 502, expose: true },
      );
    }
    return note;
  }

  /** Tools a native followup chat inherits from its source (or standard working plugins when coming from a coding agent). */
  private async inheritedFollowupTools(source: Session): Promise<{
    nativePlugins: string[];
    mcpServers: string[];
    workflows: ChatWorkflowToolSpec[];
    toolProfile?: CreateChatSessionParams['toolProfile'];
    allowAllSubagents?: boolean;
  }> {
    const defaults = { nativePlugins: ['knowledge-base', 'file-system', 'shell-exec'], mcpServers: [] as string[], workflows: [] as ChatWorkflowToolSpec[] };
    const stored = this.chatHistoryStore ? await this.chatHistoryStore.getHistory(source.id).catch(() => null) : null;
    const cfg = stored?.agentConfig as Record<string, unknown> | undefined;
    if (!cfg || isCodingProvider(cfg.externalProvider) || cfg.reflectionOf || cfg.coordinator === true) return defaults;
    const nativePlugins = Array.isArray(cfg.nativePlugins) && cfg.nativePlugins.length > 0
      ? (cfg.nativePlugins as string[])
      : defaults.nativePlugins;
    const mcpServers = Array.isArray(cfg.mcpServers) ? (cfg.mcpServers as string[]) : [];
    const workflows = Array.isArray(cfg.workflows) ? (cfg.workflows as ChatWorkflowToolSpec[]) : [];
    const toolProfile = cfg.toolProfile === 'coding' || cfg.toolProfile === 'parallel' || cfg.toolProfile === 'default' ? cfg.toolProfile : undefined;
    const allowAllSubagents = cfg.allowAllSubagents === true ? true : undefined;
    return { nativePlugins, mcpServers, workflows, toolProfile, allowAllSubagents };
  }

  /** When a session started, its turns, what it runs on and where it is filed; null for no such session. */
  async sessionInfo(id: string): Promise<SessionInfo | null> {
    const session = await this.getOrResumeSession(id);
    return session ? readSessionInfo(session, this.chatHistoryStore) : null;
  }

  /** The followup chats opened from a session, newest first. */
  async listFollowups(targetId: string): Promise<Array<{ id: string; title: string; status: string; updatedAt: string; createdAt: string }>> {
    const stored = this.chatHistoryStore ? await this.chatHistoryStore.listFollowups(targetId) : [];
    const live = new Map(stored.map((r) => [r.id, r]));
    for (const session of this.sessions.values()) {
      const head = session.getHead();
      const of = (head.metadata as { followupOf?: { id?: string } } | undefined)?.followupOf;
      if (of?.id === targetId) live.set(session.id, { id: session.id, title: head.title ?? 'Followup', status: head.status, updatedAt: head.updatedAt, createdAt: head.createdAt });
    }
    return [...live.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** What a reflection chat is told before each turn: the session it reflects on, as it is now. */
  private async reflectionContext(targetId: string): Promise<string> {
    try {
      return JSON.stringify({ reflectedSession: await reflectedState(this, targetId, 'brief') });
    } catch (error) {
      return JSON.stringify({ reflectedSession: { id: targetId, unavailable: error instanceof Error ? error.message : String(error) } });
    }
  }

  /** The reflection chats opened on a session, newest first. */
  async listReflections(targetId: string): Promise<Array<{ id: string; title: string; status: string; updatedAt: string; createdAt: string }>> {
    const stored = this.chatHistoryStore ? await this.chatHistoryStore.listReflections(targetId) : [];
    const live = new Map(stored.map((r) => [r.id, r]));
    for (const session of this.sessions.values()) {
      const head = session.getHead();
      const of = (head.metadata as { reflectionOf?: { id?: string } } | undefined)?.reflectionOf;
      if (of?.id === targetId) live.set(session.id, { id: session.id, title: head.title ?? 'Reflection', status: head.status, updatedAt: head.updatedAt, createdAt: head.createdAt });
    }
    return [...live.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // ---- what reflection chats read (ReflectionHost) ----
  async readStoredEvents(id: string, options: { afterSeq?: number; beforeSeq?: number; limit?: number }): Promise<BufferedEvent[]> {
    return this.chatHistoryStore ? this.chatHistoryStore.readEvents(this.executionIdOf(id), options) : [];
  }
  async readStoredTail(id: string, limit: number): Promise<BufferedEvent[]> {
    return this.chatHistoryStore ? this.chatHistoryStore.readEventTail(this.executionIdOf(id), limit) : [];
  }
  async readStoredEvent(id: string, seq: number): Promise<BufferedEvent | null> {
    return this.chatHistoryStore ? this.chatHistoryStore.readEvent(this.executionIdOf(id), seq) : null;
  }

  async createCodingSession(params: StoredCodingParams): Promise<string> {
    if (!this.chatHistoryStore) throw new Error('Coding sessions require a history store.');
    // What the caller sent wrong is a SessionRequestError (400, the message
    // names the problem); a failure of ours stays a plain Error (500).
    if (!isCodingProvider(params.provider)) throw new SessionRequestError(`Unknown coding provider '${String(params.provider)}': use ${CODING_PROVIDERS.join(', ')}.`);
    if (!params.projectDirectory?.trim()) throw new SessionRequestError('A working directory on the server is required.');
    if (!path.isAbsolute(params.projectDirectory)) throw new SessionRequestError(`The working directory must be an absolute path on the server, not ${params.projectDirectory}.`);
    if (params.access !== undefined && !['read-only', 'workspace-write'].includes(params.access)) throw new SessionRequestError(`Invalid access '${String(params.access)}': use read-only or workspace-write.`);
    if (params.skipGitRepoCheck !== undefined && typeof params.skipGitRepoCheck !== 'boolean') throw new SessionRequestError('Invalid Codex repository check override: skipGitRepoCheck must be true or false.');
    // A connection named for a chat must be one of that agent's: naming another
    // agent's connection would gate the run on an unused connection's active
    // flag and spend a key the caller never asked for.
    if (params.connectionId) {
      const connection = await ConnectionService.getConnection(params.connectionId).catch(() => null);
      if (!connection) throw new SessionRequestError(`No connection '${params.connectionId}'.`);
      if (connection.provider !== params.provider) {
        throw new SessionRequestError(
          `Connection '${params.connectionId}' is a ${connection.provider} connection, not a ${params.provider} one.`,
        );
      }
    }
    const directory = await sessionDirectory(params.projectDirectory);
    const registry = getWorkspaceRegistry();
    registry.ensureDefaults();
    if (params.projectId && !registry.getProject(params.projectId)) throw new SessionRequestError(`No project '${params.projectId}'.`);
    const scope = registry.resolveScope(params);
    if (params.taskId && scope.taskId !== params.taskId) throw new SessionRequestError(`No task '${params.taskId}' in project '${scope.projectId}'.`);
    const id = this.generateId();
    const session = new CodingSession(id, {
      provider: params.provider, projectDirectory: directory, ...scope,
      ...(params.connectionId ? { connectionId: params.connectionId } : {}),
      access: params.access ?? 'read-only', title: params.title?.slice(0, 200),
      ...(params.skipGitRepoCheck !== undefined ? { skipGitRepoCheck: params.skipGitRepoCheck } : {}),
      ...(params.parentSessionId ? { parentSessionId: params.parentSessionId } : {}),
      ...(params.todoDelegate === true ? { todoDelegate: true } : {}),
      ...(Number.isInteger(params.codingDepth) && params.codingDepth! > 0 ? { codingDepth: params.codingDepth } : {}),
      ...(params.followupOf ? { followupOf: params.followupOf } : {}),
      ...(params.researchAreas?.length ? { researchAreas: params.researchAreas } : {}),
      ...(params.grantedDirectories?.length ? { grantedDirectories: params.grantedDirectories } : {}),
      ...validateCodingSettings(params.provider, params),
    }, this.chatHistoryStore, undefined, this.codingRunner, this.codingTitler);
    session.onGoalIdle = (s) => this.goals.schedule(s.id, s.goal);
    await session.persist();
    this.sessions.set(id, session);
    return id;
  }

  /**
   * A finished self-improvement run, spoken to, becomes an ordinary chat on
   * the run's connection under the same id: its transcript stays, and the
   * chat starts out with the run's goals and stage reports. Clients reconnect
   * their stream on their own, as after a connection switch.
   */
  async continueAsChat(session: SelfImprovementSession): Promise<Session> {
    if (!this.chatHistoryStore) throw new Error('Continuing a self-improvement run requires a history store.');
    const { agentConfig, executorMessages } = improvementFollowUp(session.request, session.directory, session.getReports());
    const connection = await ConnectionService.getConnection(session.request.connectionId);
    if (!connection) throw new Error(`This run's connection '${session.request.connectionId}' no longer exists, so it cannot continue as a chat.`);
    await session.shutdown();
    this.sessions.delete(session.id);
    const changed = await this.chatHistoryStore.convertToChat(session.id, {
      agentConfig: { ...agentConfig, provider: connection.provider },
      executorMessages,
      modelName: connection.model ?? null,
      endpoint: connection.baseUrl ?? null,
    });
    if (changed === 0) throw new Error(`No saved self-improvement run '${session.id}'.`);
    const chat = await this.getOrResumeSession(session.id);
    if (!(chat instanceof ChatSession)) throw new Error(`The run '${session.id}' could not be opened as a chat.`);
    return chat;
  }

  async createSelfImprovement(input: unknown): Promise<string> {
    if (!this.chatHistoryStore) throw new Error('Self-improvement requires a history store.');
    const request = await validateSelfImprovement(input);
    const directory = improvementScope(request);
    const id = this.generateId();
    const session = new SelfImprovementSession(id, request, directory, this, this.chatHistoryStore);
    await session.flush();
    this.sessions.set(id, session);
    void session.sendMessage('Start the requested self-improvement run.').catch((err) => console.warn('[self-improvement] run failed:', err));
    return id;
  }

  /**
   * Run an external coding agent (Claude Code / Codex) to completion for a
   * chat's `run_coding_agent` tool, and return its final report. The delegated
   * CodingSession is a real, persisted, inspectable session filed under the
   * caller's scope AND streamed inline as a nested subagent box.
   *
   * Unattended: read-only claude-code never prompts (it only exposes
   * Read/Glob/Grep), while read-only ACP runners (Antigravity, Mistral Agents)
   * send out-of-directory reads, network fetches, sub-agents and unknown tools
   * to the permission gate; read-only delegates deny those prompts so they stay
   * confined. A workspace-write delegate auto-approves permission prompts here —
   * the caller opted into workspace-write and nobody is present to answer.
   */
  runCodingDelegate: ChatCodingDelegate = async (req) => {
    const started = await this.startCodingDelegateRun(req);
    return 'completion' in started ? started.completion : started;
  };

  /**
   * Everything `runCodingDelegate` does up to the start of the run, which
   * then goes on without the caller: `completion` settles when it ends. A
   * failure to start comes back as the result itself.
   */
  private async startCodingDelegateRun(req: CodingDelegateRequest): Promise<CodingDelegateResult | StartedCodingDelegate> {
    // Antigravity takes one assignment at a time. The slot is taken here, before anything awaits, so two starts at once cannot both pass.
    const antigravityRefusal = req.provider === 'antigravity' ? this.takeAntigravitySlot() : undefined;
    if (antigravityRefusal) return { ok: false, error: antigravityRefusal };
    let result: CodingDelegateResult | StartedCodingDelegate;
    try {
      result = await this.startCodingDelegateRunInSlot(req);
    } catch (error) {
      // Nothing started, so nothing holds the slot: a throw here would keep
      // Antigravity refused for the life of the process.
      if (req.provider === 'antigravity') this.antigravitySlotTaken = false;
      throw error;
    }
    if (req.provider === 'antigravity') {
      // A start that failed has nothing left to hold the slot; a started one gives it back when its run ends.
      if (!('completion' in result)) this.antigravitySlotTaken = false;
      else { const release = () => { this.antigravitySlotTaken = false; }; void result.completion.then(release, release); }
    }
    return result;
  }

  /** Set while a delegate to Antigravity is starting or running: Antigravity takes one assignment at a time. */
  private antigravitySlotTaken = false;

  /**
   * Take the one Antigravity slot, or say why not. Google's staff advise one
   * `agy` task at a time, and every run draws on the same account's quota, so a
   * delegate waits while another delegate or an Antigravity chat is running.
   * The user's own chats are never refused.
   */
  private takeAntigravitySlot(): string | undefined {
    const running = this.antigravitySlotTaken || [...this.sessions.values()].some((session) =>
      session instanceof CodingSession && session.params.provider === 'antigravity'
      && (session.status === 'running' || session.status === 'waiting-input'));
    if (running) {
      return 'Another Antigravity session is running, and Antigravity takes one at a time (every run draws on the same account, '
        + "and Google's staff advise one agy task at a time). Wait for it to finish, or give this assignment to Codex or Claude Code.";
    }
    this.antigravitySlotTaken = true;
    return undefined;
  }

  private async startCodingDelegateRunInSlot(req: CodingDelegateRequest): Promise<CodingDelegateResult | StartedCodingDelegate> {
    const projectDirectory = codingDelegateDirectory(req);
    if (!projectDirectory) {
      return { ok: false, error: `This chat has no working directory, and project '${req.scope?.projectId ?? 'general'}' `
        + 'has no default directory. Pass `directory`: the absolute path of the checkout the work belongs in.' };
    }
    // The name comes from a model's own wording: one that matches nothing is
    // refused with the choices. No effort named means the delegate default.
    const chosen = await resolveDelegateModel(req.provider, req.model, req.effort);
    if (!chosen.ok) return { ok: false, error: `${chosen.error} (list_coding_models shows the choices)` };
    const todoCaller = getTodoHost() ? getTodoRun() : undefined;
    let id: string;
    try {
      id = await this.createCodingSession({
        provider: req.provider,
        projectDirectory,
        ...(chosen.model ? { model: chosen.model } : {}),
        ...(chosen.effort ? { effort: chosen.effort } : {}),
        access: req.access,
        title: req.title ?? `Delegated ${req.provider} task`,
        projectId: req.scope?.projectId,
        taskId: req.scope?.taskId,
        // The chat whose run_coding_agent tool call is running right now.
        parentSessionId: req.parentSessionId ?? getSessionContext()?.sessionId,
        ...(req.codingDepth ? { codingDepth: req.codingDepth } : {}),
        // Stored with the session: started by a delegation, it works inside
        // its caller's TODO and never becomes a run with a list of its own.
        ...(todoCaller ? { todoDelegate: true } : {}),
      } as StoredCodingParams);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const session = this.sessions.get(id);
    if (!(session instanceof CodingSession)) {
      return { ok: false, error: 'The coding session failed to start.', sessionId: id };
    }
    // Its place in the caller's TODO, before it starts: the assignment element
    // and the binding that confines the run to it, in one transaction. The
    // binding is keyed by the session's id, so a resumed delegate finds it.
    // Without one (the write was refused) the delegate may read the TODO and
    // write nothing.
    let todoNotice: string | undefined;
    if (todoCaller) {
      const assigned = await assignDelegate({
        caller: todoCaller, runId: id, actorId: id, label: codingAgentLabel(req.provider),
        titles: [req.title, getCallDescription(), req.instruction], details: req.instruction, element: req.todo,
      });
      if (req.todo && !assigned.element) {
        await this.deleteSession(id).catch(() => {});
        return { ok: false, error: `todo: ${assigned.error ?? 'that element could not be assigned.'}` };
      }
      if (!assigned.element) todoNotice = `No TODO element could be assigned to this run (${assigned.error ?? 'unknown reason'}): it works in the caller's TODO list without an element of its own, and may change the list.`;
    }
    // Unattended: its caller waits for the run to end, so a run left waiting on
    // nothing but a persistent Monitor must end rather than block it for ever.
    session.endIdleRunsAfter(DELEGATE_IDLE_END_MS);
    const personaId = req.provider;
    const personaName = codingDelegateLabel(req.provider, chosen.model, chosen.effort, req.access);
    const choice = { ...(chosen.model ? { model: chosen.model } : {}), ...(chosen.effort ? { effort: chosen.effort } : {}) };

    // Forward the delegate's events to the parent as a nested subagent box, and
    // auto-answer any input prompt so an unattended run never hangs.
    session.sseInstrumentation.setOnEventCallback((event) => {
      try {
        const { type, data } = event as unknown as { type?: string; data?: Record<string, unknown> };
        const d = data ?? {};
        if (type === 'human_input_required') {
          const options = (session.getPendingInput()?.data as { options?: Array<{ name: string }> } | undefined)?.options ?? [];
          const preferred = req.access === 'workspace-write' ? 'allow:' : 'deny:';
          const choice = options.find((o) => o.name.startsWith(preferred)) ?? options[0];
          if (choice) session.provideInput(choice.name);
        } else if (type === 'message_assistant') {
          const content = String(d.content ?? '');
          if (content) req.emit({ kind: 'message', runId: id, personaId, content });
        } else if (type === 'tool_call') {
          req.emit({ kind: 'tool_call', runId: id, personaId, id: String(d.id ?? ''), name: String(d.name ?? ''), arguments: d.arguments ?? d.input });
        } else if (type === 'tool_result') {
          req.emit({ kind: 'tool_result', runId: id, personaId, id: String(d.id ?? ''), name: String(d.name ?? ''), result: d.result, error: d.error });
        } else if (type === 'progress') {
          req.emit({ kind: 'progress', runId: id, personaId, phase: 'streaming', message: String(d.message ?? '') });
        }
      } catch {
        /* forwarding/auto-approve must never break the delegated run */
      }
    });

    const unregister = req.registerCancel(() => session.interrupt());
    // Titled by what it is for: the delegation's title, else the call's own
    // description — "Codex · high" alone said nothing about which run it was.
    const description = req.title?.trim() || getCallDescription();
    req.emit({ kind: 'started', runId: id, personaId, personaName, instruction: req.instruction, ...(description ? { description } : {}) });
    if (todoNotice) req.emit({ kind: 'progress', runId: id, personaId, phase: 'notice', message: todoNotice });
    if (req.guidelinesNote) req.emit({ kind: 'progress', runId: id, personaId, phase: 'notice', ...req.guidelinesNote });
    for (const message of req.notes ?? []) req.emit({ kind: 'progress', runId: id, personaId, phase: 'notice', message });
    const completion = (async (): Promise<CodingDelegateResult> => {
      try {
        await session.sendMessage(req.instruction);
        const snapshot = session.getSnapshot();
        const report = session.lastAssistantMessage()?.content ?? '';
        const ok = snapshot.status !== 'error';
        req.emit({ kind: 'finished', runId: id, personaId, ok, report, ...(ok ? {} : { error: snapshot.error }) });
        return ok
          ? { ok: true, report, sessionId: id, ...choice }
          : { ok: false, error: snapshot.error ?? 'The coding agent did not finish successfully.', report, sessionId: id, ...choice };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        req.emit({ kind: 'finished', runId: id, personaId, ok: false, error });
        return { ok: false, error, sessionId: id };
      } finally {
        // Stop forwarding; the delegated session stays registered/inspectable.
        session.sseInstrumentation.setOnEventCallback(() => {});
        unregister();
        // What the delegate left in progress goes back to planned with a note,
        // so the caller can settle it (the store lets no other agent do so).
        if (todoCaller) await releaseDelegateWork(await session.todoRun(), `${codingAgentLabel(req.provider)} ended with this still in progress.`);
      }
    })();
    return { sessionId: id, completion, ...choice };
  }

  /**
   * Coding agents that Claude Code and Codex sessions started through the
   * knowledge bridge (coding_agent_start), until the caller has been told
   * how each ended. After that, or after a restart, the stored session says.
   */
  private readonly codingDelegations = new Map<string, CodingDelegation>();
  /** Starts under way per caller and provider (`startsKey`): counted against the cap before their sessions exist. */
  private readonly codingStarts = new Map<string, number>();

  /**
   * What the knowledge bridge's persona_* tools call: a Claude Code, Codex,
   * Antigravity or Mistral Agents session running one of our personas on a
   * native connection. The run is part of the caller (its box, its TODO, its
   * stop), not a session of its own.
   */
  readonly personaDelegator: PersonaDelegator = new PersonaRuns({
    parent: async (id) => {
      const session = this.sessions.get(id) ?? await this.getOrResumeSession(id).catch(() => null);
      return session instanceof CodingSession ? session : null;
    },
  });

  /**
   * What the knowledge bridge's coding_agent_* tools call: a Claude Code or
   * Codex session starting another coding agent (either CLI), waiting on it,
   * stopping it. The child is a delegate like run_coding_agent's: a session
   * of its own under the caller, in the caller's TODO, shown as a box in the
   * caller's transcript, its prompts approved. Unlike it, the start returns
   * at once: a CLI drops an MCP call long before most runs end.
   */
  readonly codingDelegator: CodingDelegator = {
    start: async (parentId, req) => {
      const parent = this.sessions.get(parentId) ?? await this.getOrResumeSession(parentId).catch(() => null);
      if (!(parent instanceof CodingSession)) {
        return { ok: false, error: 'This tool starts coding agents from a coding-agent session (Claude Code, Codex, Antigravity, Mistral Agents) or a chat that delegates one; this session cannot start one.' };
      }
      const depth = parent.params.codingDepth ?? 0;
      if (depth >= MAX_CODING_DEPTH) {
        return { ok: false, error: `This session is ${depth} coding agents down a chain of them, the most there may be; `
          + 'do the work yourself, or report back what needs doing.' };
      }
      // The cap is per provider: three Codex sessions running leave room for Claude Code.
      const startsKey = `${parentId}:${req.provider}`;
      const starting = this.codingStarts.get(startsKey) ?? 0;
      const running = starting + [...this.codingDelegations.values()]
        .filter((d) => d.parentId === parentId && d.provider === req.provider && !d.settled).length;
      if (running >= MAX_RUNNING_CODING_AGENTS) {
        return { ok: false, error: `${running} ${req.provider} sessions you started are still running, the most at once `
          + 'for one coding agent; wait for one with coding_agent_wait (or stop one with coding_agent_stop) first, '
          + 'or give this assignment to another coding agent.' };
      }
      // The slot is taken before the start awaits anything, so parallel starts cannot all pass the check.
      this.codingStarts.set(startsKey, starting + 1);
      let started: CodingDelegateResult | StartedCodingDelegate;
      try {
        started = await this.startCodingDelegateRun({
          ...req,
          projectDirectory: parent.params.projectDirectory,
          scope: { projectId: parent.params.projectId ?? 'general', taskId: parent.params.taskId ?? `${parent.params.projectId ?? 'general'}:default` },
          emit: (event) => parent.relaySubagent(event),
          registerCancel: (cancel) => parent.onInterrupt(cancel),
          parentSessionId: parentId,
          codingDepth: depth + 1,
        });
      } finally {
        const left = (this.codingStarts.get(startsKey) ?? 1) - 1;
        if (left > 0) this.codingStarts.set(startsKey, left);
        else this.codingStarts.delete(startsKey);
      }
      if (!('completion' in started)) return { ok: false, error: started.error ?? 'The coding agent could not be started.', ...(started.sessionId ? { sessionId: started.sessionId } : {}) };
      const childId = started.sessionId;
      const delegation: CodingDelegation = { parentId, provider: req.provider, access: req.access, startedAt: Date.now(), completion: started.completion, settled: false };
      void started.completion.finally(() => {
        delegation.settled = true;
        // A caller that never waits must not keep the report in memory for good;
        // once this record is gone, wait reads the stored session instead.
        const forget = setTimeout(() => {
          if (this.codingDelegations.get(childId) === delegation) this.codingDelegations.delete(childId);
        }, SETTLED_DELEGATION_KEEP_MS);
        forget.unref?.();
      });
      this.codingDelegations.set(childId, delegation);
      return { ok: true, sessionId: started.sessionId, ...(started.model ? { model: started.model } : {}), ...(started.effort ? { effort: started.effort } : {}) };
    },

    wait: async (parentId, childId, ms, signal) => {
      const delegation = this.codingDelegations.get(childId);
      if (delegation) {
        if (delegation.parentId !== parentId) return { state: 'unknown' };
        const result = await settleWithin(delegation.completion, ms, signal);
        const session = this.sessions.get(childId);
        const child = session instanceof CodingSession ? session : undefined;
        if (!result) return { state: 'running', provider: delegation.provider, access: delegation.access, elapsedMs: Date.now() - delegation.startedAt, lastMessage: child?.lastAssistantText() };
        this.codingDelegations.delete(childId);
        return { state: 'finished', provider: delegation.provider, access: delegation.access, status: child?.status ?? (result.ok ? 'completed' : 'error'), result };
      }
      // Not started by this process (a restart), or already reported: the session says how it stands.
      const session = await this.getOrResumeSession(childId).catch(() => null);
      if (!(session instanceof CodingSession) || session.params.parentSessionId !== parentId) return { state: 'unknown' };
      const deadline = Date.now() + ms;
      while ((session.status === 'running' || session.status === 'waiting-input') && Date.now() < deadline && !signal?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, Math.max(0, deadline - Date.now()))));
      }
      const { provider, access } = session.params;
      if (session.status === 'running' || session.status === 'waiting-input') {
        return { state: 'running', provider, access, lastMessage: session.lastAssistantText() };
      }
      const snapshot = session.getSnapshot();
      const report = session.lastAssistantMessage()?.content ?? '';
      const ok = snapshot.status !== 'error';
      return { state: 'finished', provider, access, status: snapshot.status, result: ok
        ? { ok, report, sessionId: childId }
        : { ok, report, sessionId: childId, error: snapshot.error ?? 'The coding agent did not finish successfully.' } };
    },

    stop: async (parentId, childId) => {
      const session = this.sessions.get(childId) ?? await this.getOrResumeSession(childId).catch(() => null);
      if (!(session instanceof CodingSession) || session.params.parentSessionId !== parentId) return { ok: false, error: 'No coding agent you started has that id.' };
      const wasRunning = session.status === 'running' || session.status === 'waiting-input';
      session.interrupt();
      return { ok: true, status: wasRunning ? 'stopping' : session.status };
    },

    models: (provider) => getExecutorModels(provider),
  };

  private async resumeCodingSession(id: string): Promise<CodingSession | null> {
    if (!this.chatHistoryStore) return null;
    const history = await this.chatHistoryStore.getHistory(id);
    const config = history.agentConfig;
    if (!config || !isCodingProvider(config.externalProvider)) return null;
    const session = new CodingSession(id, {
      ...(config as unknown as StoredCodingParams), title: history.title,
      provider: config.externalProvider as CodingSessionParams['provider'],
      ...getWorkspaceRegistry().resolveScope(history),
    }, this.chatHistoryStore, {
      messages: history.messages as unknown as SessionMessage[],
      events: await this.chatHistoryStore.readEventTail(id, SESSION_MEMORY_EVENTS),
      state: history.externalState, createdAt: history.createdAt, updatedAt: history.updatedAt,
      goal: history.goal ?? null,
    }, this.codingRunner, this.codingTitler);
    session.onGoalIdle = (s) => this.goals.schedule(s.id, s.goal);
    this.sessions.set(id, session);
    // A run the restart cut off is closed as interrupted: saved now, or every
    // resume until the next save would report the restart again.
    if (session.interruptedOnRestore) void session.persist().catch((err) => console.warn(`[SessionManager] could not save ${id} as interrupted:`, err));
    return session;
  }

  /** An idle session nobody is watching leaves memory after this long. */
  static readonly IDLE_UNLOAD_MS = 30 * 60_000;
  private idleSweep?: NodeJS.Timeout;

  /**
   * Sweep idle sessions out of memory every `everyMs` (see
   * {@link unloadIdleSessions}). Started by the server, not the constructor,
   * so a test's manager leaves no timer behind.
   */
  startIdleUnloading(everyMs = 5 * 60_000, idleMs = SessionManager.IDLE_UNLOAD_MS): void {
    if (this.idleSweep) return;
    void this.removeOrphanedEditorDrafts().then((removed) => {
      if (removed > 0) console.log(`[SessionManager] removed ${removed} test-run draft(s) left by closed workflow editors`);
    }).catch((err) => console.warn('[SessionManager] could not remove leftover editor test drafts:', err));
    this.idleSweep = setInterval(() => {
      void this.unloadIdleSessions(Date.now(), idleMs).catch((err) => console.warn('[SessionManager] idle unload failed:', err));
    }, everyMs);
    this.idleSweep.unref?.();
  }

  /**
   * Drop from memory every session that has nothing in flight, no client
   * attached, no running child and no activity for `idleMs`; it is saved
   * first and rebuilt from the store when next used, so a long-running
   * server does not keep every session it ever touched in its heap. Returns
   * the ids unloaded.
   */
  async unloadIdleSessions(now = Date.now(), idleMs = SessionManager.IDLE_UNLOAD_MS): Promise<string[]> {
    const busyParents = new Set<string>();
    for (const session of this.sessions.values()) {
      if (session.isQuiescent()) continue;
      const parent = (session.getSnapshot().metadata as { parentSessionId?: unknown } | undefined)?.parentSessionId;
      if (typeof parent === 'string') busyParents.add(parent);
    }
    const unloaded: string[] = [];
    for (const [id, session] of [...this.sessions]) {
      if (!session.isQuiescent() || busyParents.has(id)) continue;
      if (session.sseInstrumentation.clientCount(id) > 0) continue;
      if (now - session.lastActivityAt.getTime() < idleMs) continue;
      try {
        await session.flush();
      } catch (err) {
        // One that cannot save stays loaded: dropping it would lose what is unsaved.
        console.warn(`[SessionManager] not unloading ${id}: save failed:`, err);
        continue;
      }
      // Woke up (a message, a client) while it was saving.
      if (!session.isQuiescent() || this.sessions.get(id) !== session || session.sseInstrumentation.clientCount(id) > 0) continue;
      // Out of the map before it closes, so nobody is handed a closing
      // session; a resume meanwhile waits for the close (getOrResumeSession).
      this.sessions.delete(id);
      const closing = session.shutdown({ unloading: true }).then(() => true, (err: unknown) => {
        console.warn(`[SessionManager] not unloading ${id}: its last save failed:`, err);
        return false;
      });
      this.unloading.set(id, closing);
      const closed = await closing;
      this.unloading.delete(id);
      if (!closed) {
        // Nothing of it was closed: it stays loaded with what is unsaved.
        if (!this.sessions.has(id)) this.sessions.set(id, session);
        continue;
      }
      try {
        getHardwareQueueProvider()?.releaseSession(id);
      } catch {
        /* nothing held by an idle session; best effort */
      }
      unloaded.push(id);
    }
    if (unloaded.length > 0) console.log(`[SessionManager] unloaded ${unloaded.length} idle session(s): ${unloaded.join(', ')}`);
    // Workflow editors are closed by their window's Close button only; one
    // left open nobody watches goes the same way, with its test-run draft.
    for (const [id, editor] of [...this.editorSessions]) {
      if (!editor.isQuiescent() || editor.sseInstrumentation.clientCount(id) > 0) continue;
      if (now - editor.lastActivityAt.getTime() < idleMs) continue;
      await this.deleteEditorSession(id);
      console.log(`[SessionManager] closed idle workflow editor ${id}`);
    }
    return unloaded;
  }

  /** Whether a task is paused on the dashboard (its goal reminders wait). */
  async isTaskPaused(id: string): Promise<boolean> {
    return this.dashboard.isPaused(id);
  }

  private restartRecording?: Promise<void>;

  /** Capture the busy sessions before shutdown yields to child exit handlers. */
  beginShutdown(): Promise<void> {
    return this.restartRecording ??= this.recordRestart();
  }

  private async recordRestart(): Promise<void> {
    this.goals.stop();
    if (this.idleSweep) clearInterval(this.idleSweep);
    this.idleSweep = undefined;
    try {
      const recorded = await this.dashboard.recordRestart();
      if (recorded.length > 0) console.log(`[SessionManager] recorded ${recorded.length} running task(s) to resume: ${recorded.join(', ')}`);
    } catch (err) {
      console.warn('[SessionManager] could not record the running tasks:', err);
    }
  }

  async shutdown(): Promise<void> {
    await this.beginShutdown();
    for (const session of this.sessions.values()) {
      if (['running', 'waiting-input'].includes(session.getHead().status)) session.interrupt('The server is restarting.');
    }
    await Promise.allSettled([...this.sessions.values()].map(async (session) => {
      if (session instanceof ChatSession && !(await session.settled(10_000))) {
        console.warn('[SessionManager] turn did not settle before shutdown: ' + session.id);
      }
      // A save that fails still lets it close: its MCP servers must not outlive us.
      await session.flush().catch((err) => console.warn(`[SessionManager] could not save ${session.id} before shutdown:`, err));
      await session.shutdown();
    }));
    for (const id of [...this.editorSessions.keys()]) await this.deleteEditorSession(id);
    // Reject waiters and stop registered workloads before releasing their slots.
    try {
      getHardwareQueueProvider()?.drain();
    } catch {
      /* best effort — the process is going away anyway */
    }
  }

  private generateId(): string {
    return `sess_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  }
}

/** A chat in these states has a turn in flight, which a connection switch stops first. */
const BUSY_STATUSES = new Set(['running', 'waiting-input']);

/** The most events a windowed replay (or one page of earlier history) sends by default. */
const REPLAY_WINDOW_EVENTS = 1_500;

/** The session a stored chat reflects on, from its agent_config. */
function reflectionOf(cfg: Record<string, unknown>): ReflectionTarget | undefined {
  const of = cfg.reflectionOf as { id?: unknown; title?: unknown } | undefined;
  return of && typeof of.id === 'string' ? { id: of.id, title: typeof of.title === 'string' ? of.title : 'Chat' } : undefined;
}

/** Whether a chat request needs an executor of ours, which a CLI connection cannot give. */
function needsExecutorChat(params: CreateChatSessionParams): boolean {
  return params.coordinator === true || !!params.reflectionOf || !!params.personaId || params.selfImprovementWorker === true || (params.workflows?.length ?? 0) > 0;
}

/** What such a request asks for, for the notice and the refusal. */
function executorChatNeed(params: CreateChatSessionParams): string {
  if (params.coordinator === true) return 'a coordinator chat';
  if (params.reflectionOf) return 'a reflection chat';
  if (params.personaId) return 'a persona';
  if (params.selfImprovementWorker === true) return 'a self-improvement worker';
  return 'workflow tools';
}

/**
 * The caller's mistakes in a CLI chat request, answered 400: an unknown
 * project or task, a directory that is not there. `createCodingSession`
 * raises those as `SessionRequestError` itself; this catches a filesystem
 * error that reaches here some other way.
 */
function badCodingRequest(err: unknown, directory: string): unknown {
  if (!(err instanceof Error) || (err as { status?: number }).status) return err;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new SessionRequestError(`No directory ${directory} on the server.`);
  if (code === 'EACCES' || code === 'EPERM') return new SessionRequestError(`The server may not open ${directory} (permission denied).`);
  return err;
}

function restrictImprovementWorker(executor: LLMExecutor): void {
  for (const name of [ADHOC_WORKFLOW_TOOL_NAME, 'run_coding_agent', 'run_subagent', 'run_subagents', 'mcp_attach', 'global_rule_set', 'project_rule_set']) {
    executor.removeTool?.(name);
  }
}
/** How long a connection switch waits for the stopped turn to unwind. */
const SWITCH_SETTLE_MS = 60_000;

/** Events after which a session is at rest. */
const RESTING_EVENTS = new Set([
  'done',
  'error',
  // A failed or stopped chat turn's stored end (its `error` is not stored).
  'turn_ended',
  'workflow_completed',
  'workflow_failed',
  'workflow_interrupted',
  'human_input_required',
]);
/**
 * Events a chat at rest stores too (a goal paused or cleared, the compact
 * button, a Stop with nothing running): on their own they say nothing of a turn.
 */
const IDLE_EVENTS = new Set(['title_updated', 'token_usage_updated', 'goal_updated', 'context_compacted', 'progress', 'notice', 'executor_notice']);

/** Subagent runs whose `started` the log holds but whose `finished` it never got. */
function orphanedSubagentRuns(log: BufferedEvent[]): Array<{ runId: string; personaId: string }> {
  const open = new Map<string, string>();
  for (const { event } of log) {
    const e = event as { type?: string; data?: Record<string, unknown> };
    const runId = typeof e.data?.runId === 'string' ? e.data.runId : undefined;
    if (!runId) continue;
    if (e.type === 'subagent_started') {
      open.set(runId, typeof e.data?.personaId === 'string' ? e.data.personaId : 'subagent');
    } else if (e.type === 'subagent_finished') {
      open.delete(runId);
    }
  }
  return [...open].map(([runId, personaId]) => ({ runId, personaId }));
}

/**
 * Whether the log ends inside a turn rather than at a resting point: a user
 * message came after the last resting event. A log whose start is cut off
 * inside one long turn has neither, and counts as mid-turn when anything in it
 * is more than idle bookkeeping.
 */
export function endedMidTurn(log: BufferedEvent[]): boolean {
  let active = false;
  for (let i = log.length - 1; i >= 0; i--) {
    const type = (log[i].event as { type?: string }).type ?? '';
    if (RESTING_EVENTS.has(type)) return false;
    if (type === 'message_user') return true;
    if (!IDLE_EVENTS.has(type)) active = true;
  }
  return active;
}

/**
 * A live turn cannot survive the server that ran it, so a resumed log that
 * ends mid-turn is one the process died under (a crash, a power cut). Left as
 * is, every child it had running stays "running" forever and its last bubble
 * keeps streaming. Close them out with the events the run would have emitted.
 */
function settleInterruptedTurn(session: ChatSession, tail: BufferedEvent[], runEvents: BufferedEvent[]): void {
  const orphans = orphanedSubagentRuns(runEvents);
  if (orphans.length === 0 && !endedMidTurn(tail)) return;
  for (const { runId, personaId } of orphans) {
    session.pushEvent({
      type: 'subagent_finished',
      data: {
        runId,
        personaId,
        ok: false,
        // Closes the box without a failure line: stored, a failure notice
        // would be replayed on every reopen. The restart is reported once,
        // by the ephemeral notice below.
        interrupted: true,
        error: 'the session was interrupted before this run finished',
      },
    } as SessionEvent);
  }
  session.pushEvent({
    type: 'notice',
    data: {
      level: 'error',
      ephemeral: true,
      message: 'The server restarted while this session was running'
        + (orphans.length ? `; ${orphans.length} subagent run(s) were cut off` : '')
        + '. Review the transcript before continuing.',
    },
  } as SessionEvent);
  // `stopped`: a turn the restart cut off did not finish, so it is no completion notice.
  session.pushEvent({ type: 'done', data: { status: 'idle', stopped: true } } as SessionEvent);
  console.warn(
    `[SessionManager] Session '${session.id}' resumed mid-turn: closed ${orphans.length} orphaned subagent run(s).`,
  );
}

/**
 * How long a delegated coding run may sit with its turn over, no wakeup
 * scheduled and only Monitors running, before it is ended and its report
 * returned. A persistent Monitor never ends on its own, so an unattended run
 * would otherwise block its caller.
 */
const DELEGATE_IDLE_END_MS = 20 * 60_000;

/** How far down a chain of coding agents (each started by the one before) the last may start another. */
export const MAX_CODING_DEPTH = 2;
/** How many coding agents of one provider one coding session may have running at once. */
export const MAX_RUNNING_CODING_AGENTS = 3;
/** How long a finished delegation's result is kept for a caller that has not waited for it. */
const SETTLED_DELEGATION_KEEP_MS = 30 * 60_000;

type CodingDelegateRequest = Parameters<ChatCodingDelegate>[0] & {
  /** Shown in the delegate's box once it has started: what was added to its assignment. */
  notes?: string[];
  /** The caller, when it is not the session whose tool call is running. */
  parentSessionId?: string;
  codingDepth?: number;
};
type CodingDelegateResult = Awaited<ReturnType<ChatCodingDelegate>>;
interface StartedCodingDelegate { sessionId: string; completion: Promise<CodingDelegateResult>; model?: string; effort?: string }
interface CodingDelegation {
  parentId: string;
  provider: CodingProvider;
  access: 'read-only' | 'workspace-write';
  startedAt: number;
  completion: Promise<CodingDelegateResult>;
  settled: boolean;
}

/**
 * Where a delegated coding agent runs: the directory the tool call asked for
 * (a worktree, another repository), else the calling chat's own working
 * directory, else its project's default directory. Never the server's own
 * working directory — that fallback put every delegate from a chat without a
 * directory into this repository, whatever the project.
 */
export function codingDelegateDirectory(req: { directory?: string; projectDirectory?: string; scope?: { projectId?: string } }): string | undefined {
  if (req.directory) return req.directory;
  if (req.projectDirectory) return req.projectDirectory;
  const projectId = req.scope?.projectId;
  return projectId ? getWorkspaceRegistry().getProject(projectId)?.defaultDirectory : undefined;
}

/**
 * The name on a delegated coding run's box: what it runs on, so "Astra,
 * xhigh" is visible rather than assumed, and that a read-only Claude Code run
 * has no shell (its delegates kept being sent to run tests that way).
 */
export function codingDelegateLabel(provider: CodingProvider, model?: string, effort?: string, access?: string): string {
  // Claude Code has no shell when read-only; Codex still runs commands in its sandbox, Antigravity's and Mistral Agents' are refused.
  const noShell = provider === 'claude-code';
  const readOnly = access === 'workspace-write' ? undefined : noShell ? 'read-only, no shell' : 'read-only';
  return [codingAgentLabel(provider), model, effort, readOnly].filter(Boolean).join(' · ');
}

/** The agent as its box and TODO notes name it. */
function codingAgentLabel(provider: CodingProvider): string {
  // Exhaustive on purpose: a fifth provider added to the union fails to compile
  // here rather than being labelled Mistral Agents on a box and in a TODO.
  switch (provider) {
    case 'codex': return 'Codex';
    case 'claude-code': return 'Claude Code';
    case 'antigravity': return 'Antigravity';
    case 'mistral-agents': return 'Mistral Agents';
    default: {
      const unknown: never = provider;
      return String(unknown);
    }
  }
}
