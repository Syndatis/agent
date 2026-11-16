import path from 'path';

import { StateBasedAgentFactory } from '@syndatis-agent/core/agents/StateBasedAgentFactory';
import { LLMExecutor } from '@syndatis-agent/core/classes/LLMExecutor';
import { MCPClientWrapper } from '@syndatis-agent/core/classes/MCPClientWrapper';
import { PersonaExecutorFactory } from '@syndatis-agent/core/classes/PersonaExecutorFactory';
import { ConsoleInstrumentation, LangfuseInstrumentation, CompoundInstrumentation, FileInstrumentation } from '@syndatis-agent/core/lib';
import { Instrumentation, InstrumentationEvent, InstrumentationEventType } from '@syndatis-agent/core/lib/instrumentation';
import { runWithSessionContext } from '@syndatis-agent/core/lib/session-context';
import { resolveProjectWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';
import {
  ConnectionService,
  FileService,
  WorkflowMemoryStore,
  getWorkspaceScope,
  type WorkspaceScope,
} from '@syndatis-agent/core/services';
import { releaseSessionHardware } from '@syndatis-agent/core/services/hardware-queue';
import {
  assignDelegate, delegateTodoRun, getTodoHost, getTodoRun, releaseDelegateWork, runWithTodoRun, sessionTodoList, topLevelTodoRun, trackTodoRun,
  type TodoRun,
} from '@syndatis-agent/core/services/todo/index';
import type { ConnectionConfig as CoreConnectionConfig } from '@syndatis-agent/core/types/connection';
import type { ExecutionSettings } from '@syndatis-agent/session-view';

import { WorkflowHumanInputHandler } from '../handlers/WorkflowHumanInputHandler.js';
import { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';

import { applyExecutionSettings, executionSettings } from './execution-settings.js';
import type { SessionStore } from './SessionStore.js';
import { bindingLacksOutcome } from './TodoService.js';
import { WorkflowProgressNarrator } from './WorkflowProgressNarrator.js';

export interface WorkflowExecution {
  executionId: string;
  workflowPath: string;
  /**
   * The normalised workflow definition this execution is running. Cached on
   * the execution so `WorkflowSession.getSnapshot` can ship it back to the
   * desktop UI under `metadata.workflowConfig` — without it the
   * `WorkflowGraphView` has no nodes/edges to render.
   */
  workflowConfig: any; // StateGraphConfig
  agent: any; // StateMachineAgent
  humanInputHandler: WorkflowHumanInputHandler;
  sseInstrumentation: SSEStreamInstrumentation;
  params: Record<string, unknown>;
  startTime: Date;
  /**
   * 'interrupted' is set by `cancelWorkflow` when the user cancels via
   * POST /interrupt. Kept distinct from 'error' so the UI can show a
   * neutral badge and so a future resume path can recognise the
   * difference between a deliberate cancellation and a real failure.
   * The persisted snapshot under `agentSnapshot` is what a future
   * resume implementation would feed back into StateMachineAgent
   * via fromJSON to pick up where the run left off.
   */
  status: 'running' | 'paused' | 'completed' | 'error' | 'interrupted';
  currentState?: string; // Track current state name
  result?: any;
  error?: string;
  mcpWrapper?: MCPClientWrapper; // Keep reference to cleanup later
  /** Serialised StateMachineAgent state captured at interrupt time. */
  agentSnapshot?: string;
  interruptReason?: string;
  /** Live progress narrator (iterative workflows w/ a default connection). */
  narrator?: WorkflowProgressNarrator;
  /**
   * The run that launched this one from inside its own turn (a chat's
   * workflow tool), when there was one. Lives only in this process: what is
   * stored of it is {@link todoDelegate}.
   */
  todoCaller?: TodoRun;
  /**
   * The TODO list of the run that launched this one from inside its turn.
   * Set at the start and stored with the run (`todo_delegate`), so a run
   * rebuilt after a restart is still a delegate: with its binding it is
   * confined to it, and without one it writes nothing. A run with no such
   * mark (started through the API or `workspace_launch`) owns its own list.
   */
  todoDelegate?: string;
}

/**
 * Connection configuration for creating LLM executors.
 * Matches the structure in llm_config.json or Connection config.
 */
export interface ConnectionConfig {
  provider: string;
  apiKey?: string;
  baseUri?: string;
  model?: string;
  selectedServerNames?: string[];
  systemPrompt?: string;
  mcpServers?: any[];
  [key: string]: any;
}

/**
 * Manages workflow executions, including state persistence, human input handling, and SSE streaming.
 * Creates its own LLMExecutor from a connection configuration, following the CLI pattern.
 */
export class WorkflowManager {
  private executions: Map<string, WorkflowExecution> = new Map();
  private humanInputHandler: WorkflowHumanInputHandler;
  private currentExecutionId: string | null = null; // Used by HumanInputHandler to get current execution
  private connectionConfig: ConnectionConfig;
  private sessionStore: SessionStore | undefined;

  constructor(connectionConfig: ConnectionConfig) {
    this.connectionConfig = connectionConfig;
    this.humanInputHandler = new WorkflowHumanInputHandler(this);
  }

  public setSessionStore(store: SessionStore): void {
    this.sessionStore = store;
  }

  /**
   * On server startup, load incomplete workflow executions from the store.
   * Currently we mark them as 'paused' so the client knows they are
   * interrupted — full replay of a StateMachineAgent mid-execution is
   * not supported yet.
   */
  public async restorePersistedExecutions(): Promise<string[]> {
    if (!this.sessionStore) return [];
    const rows = await this.sessionStore.listIncompleteWorkflows();
    const flippedToInterrupted: string[] = [];
    for (const row of rows) {
      // Server died mid-run → semantically identical to a user-issued
      // interrupt. We don't rebuild the in-memory StateMachineAgent
      // here — that happens lazily via resumeWorkflow when the user
      // opens the session. The persisted agent_snapshot is what
      // resumeWorkflow reads back via agent.fromJSON.
      if (row.status === 'running') {
        await this.sessionStore.updateWorkflowStatus(row.executionId, {
          status: 'interrupted',
          error: 'Server restarted while workflow was running',
        });
        flippedToInterrupted.push(row.executionId);
      }
    }
    if (flippedToInterrupted.length > 0) {
      console.log(
        `[WorkflowManager] Flipped ${flippedToInterrupted.length} mid-run workflow(s) to 'interrupted' on restart (resumable via /api/agent-sessions/<id>/resume)`,
      );
    }
    return flippedToInterrupted;
  }

  /**
   * Retrieve a persisted workflow row (covers executions that have
   * completed or been interrupted and are no longer in memory).
   */
  public async getPersistedExecution(executionId: string) {
    if (!this.sessionStore) return null;
    return this.sessionStore.getWorkflow(executionId);
  }

  /**
   * Start a new workflow execution (decoupled from streaming).
   * @param workflowPath Path to the workflow JSON file (absolute or relative to WORKFLOWS_DIR)
   * @param params Initial parameters for the workflow
   * @param options.connectionOverride Optional connection config used in place of the
   *   manager's default for this single execution. The manager's own
   *   `this.connectionConfig` is left untouched.
   * @returns executionId
   */
  public async startWorkflow(
    workflowPath: string,
    params: Record<string, unknown>,
    options: {
      connectionOverride?: ConnectionConfig;
      executionSettings?: ExecutionSettings;
      descriptiveMode?: boolean;
      title?: string;
      logToFile?: boolean;
      /**
       * The project and task this run belongs to. Omitted for a workflow
       * launched from inside a chat: it runs in that chat's async context and
       * inherits the scope from there.
       */
      workspaceScope?: WorkspaceScope;
      /**
       * The session that launched this run (a chat's workspace_launch), so the
       * persisted row can nest under it. Absent for a chat-internal workflow
       * tool run and for a bare API start.
       */
      parentSessionId?: string;
      /**
       * Extra raw-instrumentation sink for this execution. Added to the
       * execution's CompoundInstrumentation so a caller (e.g. a chat
       * workflow-tool) receives every AgentMessage / ToolCall / AgentProgress
       * event to mirror into its own surface. Never persisted.
       */
      onEvent?: (event: InstrumentationEvent) => void;
    } = {}
  ): Promise<string> {
    const executionId = this.generateExecutionId();
    
    // Create a new SSE instrumentation for this execution
    const sseInstrumentation = new SSEStreamInstrumentation();
    let mcpWrapper: MCPClientWrapper | undefined;

    // Set up state tracking: listen for AgentProgress events to update currentState.
    //
    // Filter by `emitter` — when the parent agent invokes a child
    // workflow via the `delegate` tool, the child's StateMachineAgent
    // emits its own AgentProgress events through the SAME compound
    // instrumentation. Without the filter the parent's
    // `execution.currentState` would race against the child's
    // transient states (e.g. `produce_short`) and the persisted DB
    // row would end up pointing at a state that doesn't exist in the
    // parent workflow — breaking restart-resume. We only mutate state
    // for events whose emitter matches the *parent* agent's name.
    sseInstrumentation.setOnEventCallback((event: InstrumentationEvent) => {
      // Feed every event to the progress narrator (iterative runs only —
      // it's undefined otherwise) before the state-tracking short-circuit.
      this.executions.get(executionId)?.narrator?.onEvent(event);
      if (event.type !== InstrumentationEventType.AgentProgress) return;
      const execution = this.executions.get(executionId);
      if (!execution) return;
      const parentName = execution.agent?.getName?.() ?? execution.workflowConfig?.name;
      // emitter is optional on the event — if undefined, treat it as
      // a top-level event (the agent's pre-name initialisation can
      // emit a few events before name is set; better to record those
      // against the parent than drop them entirely).
      if (event.emitter && parentName && event.emitter !== parentName) return;

      const progress = event.data as any;
      execution.currentState = progress.toState;
      if (this.sessionStore) {
        // Persist BOTH the current state *and* a fresh agent
        // snapshot. The snapshot is what a server-restart
        // resume reads back via agent.fromJSON — keeping it
        // refreshed on each state-change is the cheapest way
        // to bound resume divergence to the work done inside
        // the current state (rather than the entire run since
        // last snapshot). toJSON is synchronous and bounded so
        // the cost is negligible per transition.
        let snapshot: string | undefined;
        try {
          if (execution.agent && typeof execution.agent.toJSON === 'function') {
            snapshot = execution.agent.toJSON();
            execution.agentSnapshot = snapshot;
          }
        } catch (err) {
          console.warn('[WorkflowManager] toJSON failed during state-change persist:', err);
        }
        this.sessionStore
          .updateWorkflowStatus(executionId, {
            currentState: progress.toState,
            ...(snapshot !== undefined ? { agentSnapshot: snapshot } : {}),
          })
          .catch(err => console.warn('[WorkflowManager] Persist state update failed:', err));
      }
    });

    try {
      // Load workflow configuration
      const config = await this.loadWorkflowConfig(workflowPath);
      console.log(`[WorkflowManager] Starting workflow: ${workflowPath}. Current executions map size: ${this.executions.size}`);
      
      // Check if workflow states require abilities (i.e., need MCP tools)
      const usesAbilities = this.checkUsesAbilities(config);

      // Resolve which connection config to use for this execution.
      const selected = executionSettings(options.executionSettings ?? {});
      const effectiveConnection = { ...(options.connectionOverride ?? this.connectionConfig), ...(selected.model ? { model: selected.model } : {}), ...(selected.effort ? { reasoningEffort: selected.effort } : {}) };

      // Initialize MCP clients if abilities are used
      if (usesAbilities) {
        sseInstrumentation.emitToClient(executionId, {
          type: 'notification',
          data: { message: 'Initializing MCP servers for ability-based tools...' }
        } as any);
        // Explicit mcpServers from the connection still win when set.
        // Otherwise, pick only the MCP servers from ~/.synagent/mcp.json
        // that advertise at least one ability the workflow actually uses
        // — bringing up every configured server (e.g. Serena + clangd) on
        // every workflow run is both slow and wasteful when native
        // plugins already satisfy the simple file/shell abilities.
        let mcpServers: string[] | undefined;
        if (effectiveConnection.mcpServers && effectiveConnection.mcpServers.length > 0) {
          mcpServers = effectiveConnection.mcpServers;
        } else {
          const workflowAbilities = this.collectWorkflowAbilities(config);
          mcpServers = await this.selectMcpServersForAbilities(workflowAbilities);
          if (mcpServers.length === 0) {
            mcpServers = undefined; // signal: no MCP servers needed at all
          }
        }
        if (mcpServers && mcpServers.length > 0) {
          mcpWrapper = new MCPClientWrapper(mcpServers);
          await mcpWrapper.initializeClients();
          sseInstrumentation.emitToClient(executionId, {
            type: 'notification',
            data: { message: `MCP servers initialized: ${mcpServers.join(', ')}` }
          } as any);
        } else {
          sseInstrumentation.emitToClient(executionId, {
            type: 'notification',
            data: { message: 'No MCP servers needed (all required abilities provided by native plugins).' }
          } as any);
        }
      }

      // Create LLM executor from connection config (override or default)
      const executor = await this.createExecutor(mcpWrapper, effectiveConnection);

      // Create StateMachineAgent using StateBasedAgentFactory
      const factory = new StateBasedAgentFactory();

      // Set up compound instrumentation: console + langfuse + sse streaming
      const consoleInstr = new ConsoleInstrumentation();
      const langfuseInstr = new LangfuseInstrumentation();
      // Associate all traces from this execution with a session (using executionId)
      langfuseInstr.setSessionId(executionId);
      const instrumentations: Instrumentation[] = [consoleInstr, langfuseInstr, sseInstrumentation];
      // Default ON, matching chat sessions. A run's transcript is only useful
      // if it exists when something goes wrong, and "wrong" is never known in
      // advance — opt-in meant the runs worth diagnosing were exactly the ones
      // with no file. Pass `logToFile: false` to suppress it.
      if (options.logToFile !== false) {
        instrumentations.push(this.createTranscriptSink(executionId));
      }
      if (options.onEvent) {
        const sink = options.onEvent;
        instrumentations.push({ emit: (event: InstrumentationEvent) => sink(event) });
      }
      const compoundInstr = new CompoundInstrumentation(instrumentations);

      // Operate in the workflow's target directory (from its
      // projectDirectory / projectFolder / ... input param), not the
      // server's cwd — otherwise file/shell tools would read and search
      // the server's own directory instead of the audited project. Also
      // used as the project scope for persistent memory.
      const projectWorkingDir = resolveProjectWorkingDirectory(params);
      // A workflow launched from a chat runs inside that chat's turn, so the
      // ambient scope is already the right one; an API-started run is told.
      const workspaceScope = options.workspaceScope ?? getWorkspaceScope();
      // Descriptive mode: explicit per-run flag wins; otherwise iterative
      // workflows (or those declaring descriptiveModeDefault) default it on.
      // Default ON. A tool row reading "Build the project" instead of
      // `shell_exec` is what makes a transcript legible, and it is the nested
      // runs — where the reader has least context — that benefit most. A
      // workflow opts out with `descriptiveModeDefault: false`, a single run
      // with the explicit option.
      const descriptiveMode =
        typeof options.descriptiveMode === 'boolean'
          ? options.descriptiveMode
          : config.descriptiveModeDefault !== false;
      // Cross-run persistent memory key (iterative workflows only).
      const persistentMemoryKey = config.persistentMemory
        ? WorkflowMemoryStore.computeKey(config.name, config.persistentMemory, projectWorkingDir) ?? undefined
        : undefined;

      const agent = factory.createAgent(config, {
         executor,
         tools: [], // No inherent tools - all tools come from MCP via abilities
         instrumentation: compoundInstr,
         initialParams: params,
         humanInputHandler: this.humanInputHandler,
         abortOnError: false,
         workingDirectory: projectWorkingDir,
         workspaceScope,
         descriptiveMode,
         persistentMemoryKey,
         // Parallel-enabled Foreach states without an explicit
         // connectionId read their maxParallel batch width from (and run
         // per-element child executors on) the run's default connection.
         // Cast: chat/override connections are real core ConnectionConfigs;
         // the legacy bootstrap shape has no maxParallel, so a parallel
         // Foreach on it just degrades to sequential.
         defaultConnection: effectiveConnection as unknown as CoreConnectionConfig,
       });

      // Forward streaming chunks (delta + reasoning_delta) over SSE so
      // the desktop / TUI session views can render live tokens and
      // reasoning during workflow execution. Without this hook the
      // agent runs through executor.execute() and the user only sees
      // tool_call / state_changed events.
      if (typeof (agent as any).setChunkHandler === 'function') {
        (agent as any).setChunkHandler((chunk: { delta?: string; reasoning_delta?: string }) => {
          // Tag each chunk with the acting agent/role so the chat can
          // attribute streamed content (and start a new bubble when the
          // active model changes between states). emitToAll, not the keyed
          // emitToClient(executionId): the SSE client is registered under
          // the SESSION id, so a keyed emit by execution id is silently
          // dropped and live tokens never reach the chat window.
          const source = ((): string | undefined => {
            try { return (agent as any).getExecutor?.()?.getName?.() || undefined; } catch { return undefined; }
          })();
          if (chunk.reasoning_delta) {
            sseInstrumentation.emitToAll({
              type: 'reasoning_token',
              data: { delta: chunk.reasoning_delta, source },
            } as any);
          }
          if (chunk.delta) {
            sseInstrumentation.emitToAll({
              type: 'token',
              data: { delta: chunk.delta, source },
            } as any);
          }
        });
      }

      // Store execution
      const execution: WorkflowExecution = {
        executionId,
        workflowPath,
        workflowConfig: config,
        agent,
        humanInputHandler: this.humanInputHandler,
        sseInstrumentation,
        params,
        startTime: new Date(),
        status: 'running',
        currentState: agent.getCurrentState(),
        mcpWrapper,
        // Launched from inside a turn, with no scope of its own named: a
        // delegation of that turn's run (see todoRunFor). The mark is stored
        // with the run below, before its assignment is attempted.
        ...(!options.workspaceScope && getTodoHost() && getTodoRun()
          ? { todoCaller: getTodoRun(), todoDelegate: getTodoRun()!.scope.defaultList } : {}),
      };

      this.executions.set(executionId, execution);
      this.currentExecutionId = executionId;

      // Persist the execution start. Capture connectionId + a
      // synthetic title so the sidebar has something readable
      // ("knowledge-consolidator @ 14:23") without waiting on
      // an LLM titling round-trip. The title is overwritten later if
      // a smarter generator gets wired up.
      if (this.sessionStore) {
        try {
          const initialSnapshot = (() => {
            try {
              return typeof (agent as any).toJSON === 'function' ? (agent as any).toJSON() : null;
            } catch {
              return null;
            }
          })();
          await this.sessionStore.upsertWorkflow({
            executionId,
            workflowPath,
            params: JSON.stringify(params),
            status: 'running',
            currentState: agent.getCurrentState() ?? null,
            result: null,
            error: null,
            startTime: execution.startTime.toISOString(),
            endTime: null,
            agentSnapshot: initialSnapshot,
            executionSettings: JSON.stringify({ model: effectiveConnection.model, effort: effectiveConnection.reasoningEffort }),
            connectionId:
              (effectiveConnection as { id?: string; connectionId?: string }).id ??
              (effectiveConnection as { id?: string; connectionId?: string }).connectionId ??
              null,
            // A run is filed like any other session, so its history can be
            // grouped with the chats rather than sitting outside the tree.
            projectId: workspaceScope?.projectId ?? null,
            taskId: workspaceScope?.taskId ?? null,
            // The chat that launched this run, so it nests under it.
            parentSessionId: options.parentSessionId ?? null,
            // A delegate of the turn that launched it, for as long as the run exists.
            todoDelegate: execution.todoDelegate ?? null,
            // Prefer the caller-supplied title (set via the launcher's
            // "Title" field, plumbed through SessionManager →
            // WorkflowManager). Fall back to the synthetic
            // "<WorkflowName> @ HH:MM" only when no user title was
            // provided, so the sidebar still has a readable label
            // either way.
            title:
              (typeof options.title === 'string' && options.title.trim().length > 0)
                ? options.title.trim()
                : this.buildInitialTitle(config, workflowPath, execution.startTime),
            // Persisted so a server-restart resume keeps appending to the
            // same transcript file (descriptiveMode, by contrast, is a
            // runtime-only flag and is deliberately not stored).
            logToFile: options.logToFile === true,
          });
        } catch (err) {
          console.warn('[WorkflowManager] Persist start failed:', err);
        }
      }

      // Start execution asynchronously
      this.runWorkflowAsync(execution);

      return executionId;
    } catch (error: any) {
      // Log the error for debugging
      console.error(`[WorkflowManager] Error starting workflow ${workflowPath} (executionId: ${executionId}):`, error);
      // A failure after registration is a real execution failure and remains
      // queryable. Setup failures before registration are not executions: close
      // any partially-created MCP clients and reject so callers return the real
      // error instead of a ghost 202/execution id that can only ever 404.
      const execution = this.executions.get(executionId);
      if (execution) {
        execution.status = 'error';
        execution.error = error.message || String(error);
        execution.sseInstrumentation.emitToClient(executionId, {
          type: 'error',
          data: { error: execution.error },
        } as any);
        execution.sseInstrumentation.unregisterClient(executionId);
        return executionId;
      }
      if (mcpWrapper) {
        try {
          await mcpWrapper.close();
        } catch (closeError) {
          console.warn('[WorkflowManager] Failed to close MCP clients after startup error:', closeError);
        }
      }
      throw error;
    }
  }

  /**
   * Create an LLM executor from the connection configuration.
   * If `connection` is supplied, it overrides the manager's default for
   * this call only — used by the test-run path so the editor can run a
   * draft against any saved connection.
   */
  private async createExecutor(
    mcpWrapper?: MCPClientWrapper,
    connection?: ConnectionConfig,
  ): Promise<LLMExecutor> {
    const cfg = connection ?? this.connectionConfig;
    // The connection record stored under ~/.synagent/connections/<id>.json
    // already conforms to ConnectionConfig (id, provider, apiKey, baseUrl,
    // model, retryPolicy, etc.). When such a record arrives, wrap it in a
    // PersonaConfig that references it by id so PersonaExecutorFactory's
    // resolution path takes the connectionId branch instead of the legacy
    // one — the legacy branch demands a `config: { provider, ... }` nested
    // object which a flat connection record does not have, and bailed with
    // 'Invalid persona configuration. Must have either connectionId or
    // legacy config.'.
    let personaConfig: Record<string, unknown>;
    const looseCfg = cfg as unknown as Record<string, unknown>;
    if (typeof looseCfg.id === 'string' && typeof looseCfg.provider === 'string') {
      personaConfig = {
        connectionId: looseCfg.id as string,
        mcpServers: cfg.mcpServers ?? [],
        systemPrompt: typeof looseCfg.systemPrompt === 'string' ? (looseCfg.systemPrompt as string) : '',
      };
    } else {
      personaConfig = {
        ...cfg,
        mcpServers: cfg.mcpServers ?? [],
      };
    }
    const wrapper = mcpWrapper ?? new MCPClientWrapper(cfg.mcpServers ?? []);
    const executor = await PersonaExecutorFactory.createExecutor(personaConfig, wrapper);
    applyExecutionSettings(executor, cfg.provider, { model: cfg.model, effort: cfg.reasoningEffort });
    return executor;
  }

  /**
   * Check if a workflow configuration uses abilities (requires MCP tools).
   */
  private checkUsesAbilities(config: any): boolean {
    if (!config.states || !Array.isArray(config.states)) {
      return false;
    }
    return config.states.some((state: any) =>
      state.abilities && Array.isArray(state.abilities) && state.abilities.length > 0
    );
  }

  /**
   * Union of every ability declared by any state in the workflow.
   * Used to decide which MCP servers to spawn for this execution.
   */
  private collectWorkflowAbilities(config: any): Set<string> {
    const abilities = new Set<string>();
    if (!config?.states || !Array.isArray(config.states)) return abilities;
    const addAll = (list: unknown) => {
      if (!Array.isArray(list)) return;
      for (const a of list) {
        if (typeof a === 'string') abilities.add(a);
      }
    };
    for (const state of config.states) {
      addAll(state?.abilities);
      // ParallelSubagents nest their read/write abilities under agents[],
      // not the state itself — pull those in too so the MCP servers that
      // back them get selected.
      if (Array.isArray(state?.agents)) {
        for (const agent of state.agents) addAll(agent?.abilities);
      }
    }
    return abilities;
  }

  /**
   * Read `~/.synagent/mcp.json` and return the names of servers whose
   * declared abilities intersect with `needed`. Servers without an
   * `abilities` block are treated as eligible (cannot prove they are
   * unneeded). Returns [] when the config is missing or unreadable.
   */
  private async selectMcpServersForAbilities(needed: Set<string>): Promise<string[]> {
    if (needed.size === 0) return [];
    try {
      const { FileService } = await import('@syndatis-agent/core/services');
      const fs = await import('fs/promises');
      const path = await import('path');
      const configPath = path.join(FileService.getSynagentDir(), 'mcp.json');
      const raw = await fs.readFile(configPath, 'utf-8');
      const parsed = JSON.parse(raw) as { servers?: Array<{ name?: string; abilities?: Record<string, unknown> }> };
      const servers = Array.isArray(parsed?.servers) ? parsed.servers : [];
      const selected: string[] = [];
      for (const s of servers) {
        if (typeof s?.name !== 'string') continue;
        const declared = s.abilities && typeof s.abilities === 'object' ? Object.keys(s.abilities) : null;
        if (!declared) {
          // No abilities block: legacy server, include defensively.
          selected.push(s.name);
          continue;
        }
        if (declared.some((a) => needed.has(a))) {
          selected.push(s.name);
        }
      }
      return selected;
    } catch (err) {
      console.warn('[WorkflowManager] Could not read mcp.json for ability filtering:', err);
      return [];
    }
  }

  /**
   * Who a run is for the TODO, decided each time it starts or resumes.
   *
   * A run launched from inside a turn (a chat's workflow tool) is a
   * delegation: it gets an assignment element in its caller's list and a
   * binding to it, keyed by the execution id and written before the run
   * starts. The binding is what survives: after a restart there is no caller
   * to inherit from, the resumed run finds its binding and is confined as
   * before, and the list is not removed while the run is stored unfinished
   * (see `unfinishedExecutions`). A run nobody launched from a turn (the
   * API, `workspace_launch`) owns the list of its own execution.
   *
   * A run launched from a turn stays a delegate when it is rebuilt: the
   * mark is stored with it (`todoDelegate`), like a coding delegate's. With
   * no binding (its assignment was refused, or its list went) it is confined
   * to its caller's list with nothing to write, and never gets a list of
   * its own. Before the mark was stored, such a run came back as a top-level
   * run and wrote freely.
   *
   * It fails closed: with a store that cannot say whether the run is bound,
   * or an assignment that could not be written, the run reads and writes
   * nothing of its caller's.
   */
  private async todoRunFor(execution: WorkflowExecution): Promise<TodoRun | undefined> {
    const host = getTodoHost();
    if (!host) return undefined;
    const id = execution.executionId;
    const name = typeof execution.workflowConfig?.name === 'string' && execution.workflowConfig.name.trim()
      ? execution.workflowConfig.name.trim() : path.basename(execution.workflowPath).replace(/\.json$/, '');
    const actor = { id, label: `Workflow ${name}`.slice(0, 80), runId: id };
    const caller = execution.todoCaller;
    const callerList = caller?.scope.defaultList ?? execution.todoDelegate;
    let bound;
    try {
      bound = await (await host.store()).binding(id);
    } catch {
      return delegateTodoRun(callerList ?? sessionTodoList(id), actor, undefined, caller?.scope.readableLists);
    }
    if (bound) {
      // A binding keeps the operations it was stored with; the run's own tool calls never pass through here, so the user is told.
      if (bindingLacksOutcome(bound)) {
        execution.sseInstrumentation.emitToAll({ type: 'notice', data: { level: 'warning',
          message: 'This run\'s TODO assignment was made before `outcome` became a permission of its own, and an assignment keeps the permissions it was made with: '
            + 'an outcome this run sets is refused. Its status changes and notes work as before.' } } as any);
      }
      return delegateTodoRun(bound.list, actor, bound.elementId, caller?.scope.readableLists);
    }
    if (!caller) {
      if (!callerList) return topLevelTodoRun(id, 'Workflow');
      // Rebuilt, and a delegate by its stored mark, with no binding: nothing to write.
      execution.sseInstrumentation.emitToAll({ type: 'notice', data: { level: 'warning',
        message: 'This run was started from a chat\'s turn and has no TODO assignment (none could be made, or its list was removed): it can read the TODO, not write it.' } } as any);
      return delegateTodoRun(callerList, actor);
    }
    const assigned = await assignDelegate({
      caller, runId: id, actorId: id, label: actor.label,
      titles: [`Run the ${name} workflow`, `Workflow run ${name}`],
    });
    if (!assigned.element) {
      execution.sseInstrumentation.emitToAll({ type: 'notice', data: { level: 'warning',
        message: `No TODO element could be assigned to this run (${assigned.error ?? 'unknown reason'}): it can read the TODO, not write it.` } } as any);
    }
    return assigned.run;
  }

  /**
   * Which of `ids` are workflow runs that can still come back: unfinished in
   * memory, or stored as running, paused or interrupted (what a restart
   * leaves resumable). The TODO keeps a list such a run is bound into.
   */
  public async unfinishedExecutions(ids: string[]): Promise<string[]> {
    const unfinished = new Set(['running', 'paused', 'interrupted']);
    const found: string[] = [];
    for (const id of ids) {
      const live = this.executions.get(id);
      if (live) { if (unfinished.has(live.status)) found.push(id); continue; }
      const row = await this.sessionStore?.getWorkflow(id);
      if (row && unfinished.has(String(row.status))) found.push(id);
    }
    return found;
  }

  /** Which of `ids` are workflow runs the server still has: in memory, or on file in any state. */
  public async knownExecutions(ids: string[]): Promise<string[]> {
    const found: string[] = [];
    for (const id of ids) {
      if (this.executions.has(id) || await this.sessionStore?.getWorkflow(id)) found.push(id);
    }
    return found;
  }

  /**
   * Run the workflow asynchronously, handling completion and errors.
   */
  private async runWorkflowAsync(execution: WorkflowExecution): Promise<void> {
    let todoRun: TodoRun | undefined;
    // Alive for the TODO while it runs: an element it holds is not stale, and
    // a list it is bound into is not removed under it.
    const releaseTodoRun = trackTodoRun(execution.executionId);
    try {
      // Emit workflow started event
      execution.sseInstrumentation.emitToClient(execution.executionId, {
        type: 'workflow_started',
        data: { executionId: execution.executionId, workflowPath: execution.workflowPath }
      } as any);

      // Live progress narration for iterative runs — but only when a default
      // connection is configured (it's the model that writes the updates).
      // Centralised here so both the start and resume paths get it exactly
      // once. Without a default connection the narrator stays inert.
      if (
        !execution.narrator &&
        execution.workflowConfig?.iterative === true &&
        (await ConnectionService.getDefaultExecutorConnectionId())
      ) {
        execution.narrator = new WorkflowProgressNarrator(
          execution.executionId,
          execution.workflowConfig,
          execution.params,
          execution.sseInstrumentation,
        );
        execution.narrator.start();
      }

      // Tools the run calls (an activity-log entry, say) know which session they work for.
      todoRun = await this.todoRunFor(execution);
      const result = await runWithSessionContext({ sessionId: execution.executionId, kind: 'workflow' },
        () => runWithTodoRun(todoRun, () => execution.agent.execute(execution.params)));
      // If `cancelWorkflow` ran during the agent's loop, the agent
      // unwinds via WorkflowInterruptedError → caught below. Reaching
      // here with status==='interrupted' would be a bug in the agent
      // (it returned a result instead of throwing). Don't clobber the
      // interrupt status if it happens — just log and treat as
      // already-completed.
      if (execution.status === 'interrupted') {
        console.warn(
          `[WorkflowManager] Agent ${execution.executionId} returned a result after interrupt; keeping status='interrupted'.`,
        );
      } else {
        execution.status = 'completed';
        execution.result = result;
        // emitToAll, NOT the keyed emitToClient(executionId): the SSE client
        // for a session is registered under the SESSION id, not the execution
        // id (see sessionsRoutes registerClient(session.id, res)), so a keyed
        // emit by execution id is silently dropped and the live client never
        // learns the run finished — the "Output" button/banner then only
        // appeared after re-entering the session (which hydrates result from
        // the persisted snapshot). emitToAll targets whoever is subscribed to
        // this execution's isolated stream — i.e. exactly this session.
        execution.sseInstrumentation.emitToAll({
          type: 'workflow_completed',
          data: { result },
        } as any);
      }
    } catch (error: any) {
      const errorName: string | undefined = error?.name;
      const isConnectionError = errorName === 'WorkflowConnectionError';
      const isInterrupt =
        execution.status === 'interrupted' ||
        errorName === 'WorkflowInterruptedError' ||
        /interrupt|aborted/i.test(error?.message ?? '');
      if (isConnectionError) {
        // Transient connection/network failure (the executor already
        // exhausted its own retries). Treat it like an interrupt, NOT a
        // hard error: mark the run 'interrupted' so it is resumable (the
        // snapshot saved in `finally` is the load-bearing artifact, and
        // 'interrupted' is what resumeWorkflow / listIncompleteWorkflows /
        // the GUI's Resume button all accept) and surface a neutral,
        // self-explaining reason instead of a red "failed" badge.
        const reason =
          `Connection lost — the run was paused and can be resumed once the connection is back. (${error?.message ?? 'connection error'})`;
        execution.status = 'interrupted';
        execution.error = reason;
        execution.interruptReason = reason;
        // emitToAll, not the keyed emitToClient: the SSE client is
        // registered under the session id, so a keyed emit by execution id
        // would silently miss it and the badge would never update.
        execution.sseInstrumentation.emitToAll({
          type: 'workflow_interrupted',
          data: { executionId: execution.executionId, reason, connectionError: true },
        } as any);
      } else if (isInterrupt) {
        // User-driven cancellation: cancelWorkflow already set the
        // status, snapshot, reason, and emitted `workflow_interrupted`.
        // Don't downgrade the status to 'error' here — that would
        // make the UI show a red error badge for a clean cancel.
        execution.status = 'interrupted';
        if (!execution.error) execution.error = execution.interruptReason ?? 'Workflow interrupted';
      } else {
        execution.status = 'error';
        execution.error = error.message || String(error);
        // emitToAll for the same reason as workflow_completed above: the
        // client is keyed by session id, so a keyed emit by execution id
        // would never reach the live error banner.
        execution.sseInstrumentation.emitToAll({
          type: 'error',
          data: { error: execution.error },
        } as any);
      }
    } finally {
      // What a bound run left in progress goes back to planned with a note,
      // for its caller to settle; a resumed run starts it again.
      if (todoRun?.scope.requireBinding === true) {
        await releaseDelegateWork(todoRun, 'The workflow run stopped with this still in progress.').catch(() => []);
      }
      releaseTodoRun();
      // A grant does not outlive the run that took it.
      releaseSessionHardware(execution.executionId);
      // Persist final outcome — and one last snapshot. For
      // 'interrupted' runs the snapshot is the load-bearing artifact
      // (a future resume reads it back via agent.fromJSON). For
      // 'completed'/'error' runs it's also useful because it lets
      // the historical view show the exact final agent state.
      if (this.sessionStore) {
        try {
          let finalSnapshot: string | null | undefined = execution.agentSnapshot ?? undefined;
          if (finalSnapshot === undefined) {
            try {
              if (execution.agent && typeof execution.agent.toJSON === 'function') {
                finalSnapshot = execution.agent.toJSON();
                execution.agentSnapshot = finalSnapshot ?? undefined;
              }
            } catch (err) {
              console.warn('[WorkflowManager] toJSON failed during final persist:', err);
            }
          }
          await this.sessionStore.updateWorkflowStatus(execution.executionId, {
            status: execution.status,
            result: execution.result ? JSON.stringify(execution.result) : null,
            error: execution.error ?? null,
            endTime: new Date().toISOString(),
            ...(finalSnapshot !== undefined ? { agentSnapshot: finalSnapshot } : {}),
          });
        } catch (err) {
          console.warn('[WorkflowManager] Persist completion failed:', err);
        }
      }

      // Cleanup: stop the narrator's timer, unregister SSE client and cancel
      // any pending human input.
      execution.narrator?.stop();
      execution.sseInstrumentation.unregisterClient(execution.executionId);
      this.humanInputHandler.cancelAllForExecution(execution.executionId);

      // Keep the execution in the map for a while so the client can retrieve results
      // Could implement automatic cleanup after a timeout
    }
  }

  /**
   * Handle human input response from the client.
   * @param executionId The execution ID
   * @param option The selected option name
   * @param params Optional additional parameters
   */
  public provideHumanInput(executionId: string, option: string, params?: Record<string, unknown>): boolean {
    const execution = this.executions.get(executionId);
    if (!execution) {
      return false;
    }

    const success = this.humanInputHandler.resolveInput(executionId, { option, params });
    if (success) {
      // Send acknowledgment event. MUST go through emitToAll, not the
      // keyed emitToClient(executionId): the SSE client is registered
      // under the SESSION id (sess_…), so a lookup by execution id (exec_…)
      // silently no-ops and the GUI never learns the input was accepted —
      // leaving the badge stuck on 'waiting-input' forever. emitToAll is
      // key-agnostic (this instrumentation belongs to exactly one run), the
      // same path that delivers human_input_required.
      execution.sseInstrumentation.emitToAll({
        type: 'human_input_received',
        data: { option, params },
      } as any);
    }
    return success;
  }

  /**
   * Get the current execution ID (used by WorkflowHumanInputHandler).
   */
  public getCurrentExecutionId(): string {
    if (!this.currentExecutionId) {
      throw new Error('No active workflow execution');
    }
    return this.currentExecutionId;
  }

  /**
   * Emit an event to the client viewing this execution (used by
   * WorkflowHumanInputHandler for `human_input_required` /
   * `human_input_received`).
   *
   * IMPORTANT: the SSE client does NOT subscribe under the executionId — a
   * workflow *session* wraps the execution under a different `sess_…` id and
   * registers its EventSource under THAT id (see SessionManager /
   * sessionsRoutes). The per-execution `sseInstrumentation` is keyed by the
   * registering client's id, so `emitToClient(executionId, …)` looked the
   * client up under the wrong key and silently dropped the event — which is
   * exactly why `human_input_required` never reached the HITL popup. This
   * instrumentation belongs to a single execution, so broadcasting reaches
   * precisely that run's session client(s) — the same key-agnostic path every
   * agent-emitted event (agent_progress, …) already takes via emit→emitToAll.
   */
  public emitToClient(executionId: string, event: any): void {
    const execution = this.executions.get(executionId);
    if (execution) {
      execution.sseInstrumentation.emitToAll(event as any);
    }
  }

  /**
   * If a run is paused awaiting human input, return a ready-to-send
   * `human_input_required` SSE event reconstructed from the authoritative
   * pending-input map (NOT the replay buffer). Used by the stream route to
   * re-surface the input form to a freshly-subscribed client — the
   * original event fires only once and can scroll out of the bounded event
   * history on a long run, leaving a paused workflow with no visible form.
   * Returns null when there is no outstanding request.
   */
  public getPendingHumanInputEvent(executionId: string): { type: string; data: Record<string, unknown> } | null {
    const pending = this.humanInputHandler.getPendingInput(executionId);
    if (!pending) return null;
    return {
      type: 'human_input_required',
      data: {
        prompt: pending.prompt,
        options: pending.options,
        executionId,
        cachedResponses: pending.cachedResponses ?? [],
      },
    };
  }

  /**
   * If a run is paused awaiting human input, return the pending options
   * (name + requiredParams). Used by iterative WorkflowSessions to route a
   * free-text chat message to the awaited HumanInTheLoop option. Null when
   * nothing is pending.
   */
  public getPendingInputOptions(
    executionId: string,
  ): Array<{ name: string; requiredParams?: Array<{ name: string }> }> | null {
    const pending = this.humanInputHandler.getPendingInput(executionId);
    return pending ? pending.options : null;
  }

  /**
   * Get execution status and result.
   */
  public getExecutionStatus(executionId: string): WorkflowExecution | null {
    return this.executions.get(executionId) || null;
  }

  /**
   * Permanently delete a workflow execution: drop any live in-memory
   * execution AND the persisted `workflow_executions` row, so it stops
   * showing up in the sidebar history. Without the DB delete, removing
   * the in-memory session alone left the row behind and the run
   * reappeared on the next history refresh.
   */
  public async deleteExecution(executionId: string): Promise<void> {
    await this.forgetExecution(executionId);
    if (this.sessionStore) {
      await this.sessionStore.deleteWorkflow(executionId);
    }
  }

  /**
   * Drop the in-memory execution (freeing MCP handles) but KEEP the persisted
   * `workflow_executions` row. Used for chat-internal workflow runs: the row
   * must survive so a chat can be fully restored, but it is hidden from the
   * workflow-history sidebar (see `SessionStore.listRecentWorkflows`, which
   * excludes the `chat:` titles these runs carry).
   */
  public async forgetExecution(executionId: string): Promise<void> {
    const live = this.executions.get(executionId);
    if (live?.mcpWrapper) {
      try {
        await live.mcpWrapper.close();
      } catch (err) {
        console.warn(`[WorkflowManager] mcp close failed during forget of ${executionId}:`, err);
      }
    }
    this.executions.delete(executionId);
    if (this.currentExecutionId === executionId) {
      this.currentExecutionId = null;
    }
  }

  /**
   * Check if the workflow is currently awaiting human input for a given execution.
   */
  public isAwaitingInput(executionId: string): boolean {
    const execution = this.executions.get(executionId);
    if (!execution) {
      return false;
    }
    return this.humanInputHandler.hasPendingInput(executionId);
  }

  /**
   * Cancel a running workflow immediately.
   *
   * This drives three independent stop signals so the cancellation is
   * felt instantly rather than at the next iteration boundary:
   *
   *  1. `agent.requestInterrupt(reason)` flips the agent's
   *     `interrupted` flag AND calls `executor.interrupt(reason)` —
   *     the executor's AbortController rejects the in-flight LLM
   *     fetch (the main source of "I clicked interrupt and it kept
   *     running for 30s"). The agent then exits its loop at the
   *     next check, throwing WorkflowInterruptedError.
   *  2. The pending human-input handler is cancelled so workflows
   *     blocked on a HITL prompt don't sit forever.
   *  3. We capture `agent.toJSON()` into `execution.agentSnapshot`
   *     so a future resume implementation has the full agent state
   *     to rebuild from. The execution stays in the in-memory map —
   *     status='interrupted' is the signal that resume is possible.
   *
   * SSE clients are NOT eagerly unregistered here. The
   * `runWorkflowAsync` finalizer recognises the interrupt and emits
   * a `workflow_interrupted` event before unregistering, so the UI
   * still sees the final state badge change.
   */
  public cancelWorkflow(executionId: string, reason?: string): boolean {
    const execution = this.executions.get(executionId);
    if (!execution) {
      return false;
    }
    // Idempotent: a second interrupt is a no-op rather than corrupting
    // a snapshot we already captured.
    if (execution.status !== 'running' && execution.status !== 'paused') {
      return false;
    }

    const cancelReason = reason ?? 'Workflow cancelled by user';
    execution.interruptReason = cancelReason;
    execution.status = 'interrupted';
    execution.error = cancelReason;

    // Capture agent state for future resume (best-effort — never let
    // a serialization failure prevent the interrupt from landing).
    try {
      if (execution.agent && typeof execution.agent.toJSON === 'function') {
        execution.agentSnapshot = execution.agent.toJSON();
      }
    } catch (err) {
      console.warn('[WorkflowManager] Failed to snapshot agent on cancel:', err);
    }

    // Persist immediately so an OS-level kill / crash between
    // requestInterrupt() and the agent loop's finalizer doesn't
    // strand the user without a resumable row. The finalizer will
    // touch the row again with end_time + final status; that's
    // fine — this is idempotent.
    if (this.sessionStore && execution.agentSnapshot) {
      this.sessionStore
        .updateWorkflowStatus(executionId, {
          status: 'interrupted',
          error: cancelReason,
          agentSnapshot: execution.agentSnapshot,
        })
        .catch((err) =>
          console.warn('[WorkflowManager] Persist cancel snapshot failed:', err),
        );
    }

    // Signal the agent to bail out and abort any in-flight LLM call.
    try {
      if (execution.agent && typeof execution.agent.requestInterrupt === 'function') {
        execution.agent.requestInterrupt(cancelReason);
      } else if (execution.agent && typeof execution.agent.abort === 'function') {
        // Older agent shape — best-effort fallback.
        execution.agent.abort();
      }
    } catch (err) {
      console.warn('[WorkflowManager] Agent interrupt threw:', err);
    }

    // Surface the interrupt to any connected SSE client immediately so
    // the UI flips its badge before the agent loop fully unwinds.
    execution.sseInstrumentation.emitToClient(executionId, {
      type: 'workflow_interrupted',
      data: { executionId, reason: cancelReason },
    } as any);

    // Free any pending human input — workflows blocked waiting for a
    // HITL response need to unblock so the agent loop can exit.
    this.humanInputHandler.cancelAllForExecution(executionId);

    // Stop live narration for the cancelled run.
    execution.narrator?.stop();

    return true;
  }

  /**
   * Load workflow configuration. Accepts:
   *   - a registry workflow id (e.g. "knowledge-consolidator")
   *   - an absolute path to a JSON file
   *   - a relative path resolved against $WORKFLOWS_DIR or ./workflows
   *
   * The registry lookup is tried first whenever the input has no path
   * separators or .json suffix, so existing CLI-style invocations still
   * work but new desktop calls can hand in a bare id.
   */
  private async loadWorkflowConfig(workflowPath: string): Promise<any> {
    const { WorkflowService, normalizeStateGraphConfig } = await import('@syndatis-agent/core/services');
    const looksLikeRegistryId = !workflowPath.includes('/') && !workflowPath.includes('\\') && !workflowPath.endsWith('.json');
    if (looksLikeRegistryId) {
      const config = await WorkflowService.getWorkflow(workflowPath);
      if (config) return normalizeStateGraphConfig(config);
    }

    let fullPath = workflowPath;
    if (!workflowPath.startsWith('/') && !workflowPath.match(/^[a-zA-Z]:\\/)) {
      const workflowsDir = process.env.WORKFLOWS_DIR || './workflows';
      fullPath = `${workflowsDir}/${workflowPath}`;
    }

    const fs = await import('fs');
    const content = fs.readFileSync(fullPath, 'utf-8');
    return normalizeStateGraphConfig(JSON.parse(content));
  }

  /**
   * Generate a unique execution ID.
   */
  /**
   * Build a dormant in-memory `WorkflowExecution` from a persisted
   * row, keyed by the SAME executionId. The agent is constructed via
   * the factory and seeded with the persisted snapshot, but the run
   * loop is NOT started — this path serves the sidebar's "open a
   * historical workflow" flow where the user wants to view the
   * graph + currentState + memory of a past run. Call
   * `resumeWorkflow(executionId)` to actually kick the loop again.
   *
   * Idempotent: returns the live execution if one already exists.
   * Returns null when the row is missing, when the persisted
   * connectionId can't be loaded, or when re-creating the executor /
   * agent / MCP wrapper throws.
   */
  public async hydrateExecutionFromRow(executionId: string): Promise<WorkflowExecution | null> {
    const live = this.executions.get(executionId);
    if (live) return live;
    if (!this.sessionStore) return null;
    const row = await this.sessionStore.getWorkflow(executionId);
    if (!row) return null;

    try {
      const config = await this.loadWorkflowConfig(row.workflowPath);
      const params: Record<string, unknown> = row.params ? JSON.parse(row.params) : {};

      // Resolve connection: prefer the one persisted on the row;
      // fall back to the manager's default. Either way we need a
      // working executor before we can build the agent (the agent
      // factory requires one — even for a dormant agent).
      let effectiveConnection: ConnectionConfig = this.connectionConfig;
      if (row.connectionId) {
        try {
          const { ConnectionService } = await import('@syndatis-agent/core/services');
          const conn = await ConnectionService.getConnection(row.connectionId);
          if (conn) {
            effectiveConnection = conn as unknown as ConnectionConfig;
          }
        } catch (err) {
          console.warn(`[WorkflowManager] Could not load persisted connection ${row.connectionId}:`, err);
        }
      }

      if (row.executionSettings) {
        const selected = executionSettings(JSON.parse(row.executionSettings));
        effectiveConnection = { ...effectiveConnection, ...(selected.model ? { model: selected.model } : {}), ...(selected.effort ? { reasoningEffort: selected.effort } : {}) };
      }

      // MCP: rebuild the same wrapper that would have been live.
      // Same heuristic as startWorkflow — only spin up servers
      // whose advertised abilities the workflow actually uses.
      let mcpWrapper: MCPClientWrapper | undefined;
      if (this.checkUsesAbilities(config)) {
        let mcpServers: string[] | undefined;
        if (effectiveConnection.mcpServers && effectiveConnection.mcpServers.length > 0) {
          mcpServers = effectiveConnection.mcpServers as string[];
        } else {
          const abilities = this.collectWorkflowAbilities(config);
          mcpServers = await this.selectMcpServersForAbilities(abilities);
          if (mcpServers.length === 0) mcpServers = undefined;
        }
        if (mcpServers && mcpServers.length > 0) {
          mcpWrapper = new MCPClientWrapper(mcpServers);
          await mcpWrapper.initializeClients();
        }
      }

      const executor = await this.createExecutor(mcpWrapper, effectiveConnection);
      const factory = new StateBasedAgentFactory();
      const sseInstrumentation = new SSEStreamInstrumentation();

      // Reuse the same state-change persistence callback startWorkflow
      // wires up — once the agent is revived, any subsequent run
      // (via resumeWorkflow) needs the snapshot column to stay fresh.
      //
      // Filter on `emitter` exactly as the start path does: a child
      // workflow spawned via `delegate` must not corrupt the parent's
      // persisted state (see the start-path note above for details).
      sseInstrumentation.setOnEventCallback((event: InstrumentationEvent) => {
        this.executions.get(executionId)?.narrator?.onEvent(event);
        if (event.type !== InstrumentationEventType.AgentProgress) return;
        const exec = this.executions.get(executionId);
        if (!exec) return;
        const parentName = exec.agent?.getName?.() ?? exec.workflowConfig?.name;
        if (event.emitter && parentName && event.emitter !== parentName) return;

        const progress = event.data as any;
        exec.currentState = progress.toState;
        if (this.sessionStore) {
          let snapshot: string | undefined;
          try {
            if (exec.agent && typeof exec.agent.toJSON === 'function') {
              snapshot = exec.agent.toJSON();
              exec.agentSnapshot = snapshot;
            }
          } catch {/* swallow */}
          this.sessionStore
            .updateWorkflowStatus(executionId, {
              currentState: progress.toState,
              ...(snapshot !== undefined ? { agentSnapshot: snapshot } : {}),
            })
            .catch(err => console.warn('[WorkflowManager] Persist state update failed:', err));
        }
      });

      const consoleInstr = new ConsoleInstrumentation();
      const langfuseInstr = new LangfuseInstrumentation();
      langfuseInstr.setSessionId(executionId);
      const instrumentations: Instrumentation[] = [consoleInstr, langfuseInstr, sseInstrumentation];
      if (row.logToFile) {
        // The run opted into transcript logging at start time — keep
        // appending to the same <executionId>.jsonl across the resume.
        instrumentations.push(this.createTranscriptSink(executionId));
      }
      const compoundInstr = new CompoundInstrumentation(instrumentations);

      // Same as the start path: a resumed run must operate in the
      // workflow's target directory, derived from its persisted params,
      // and re-attach descriptive mode + persistent memory from the config.
      const projectWorkingDir = resolveProjectWorkingDirectory(params);
      // The agent snapshot restores the run's own descriptiveMode via
      // fromJSON below; this is just the config-derived pre-seed.
      const descriptiveMode = config.descriptiveModeDefault !== false;
      const persistentMemoryKey = config.persistentMemory
        ? WorkflowMemoryStore.computeKey(config.name, config.persistentMemory, projectWorkingDir) ?? undefined
        : undefined;

      const agent = factory.createAgent(config, {
        executor,
        tools: [],
        instrumentation: compoundInstr,
        initialParams: params,
        humanInputHandler: this.humanInputHandler,
        abortOnError: false,
        workingDirectory: projectWorkingDir,
        descriptiveMode,
        persistentMemoryKey,
        defaultConnection: effectiveConnection as unknown as CoreConnectionConfig,
      });

      // Feed the snapshot back into the agent. Skip on missing
      // snapshot — agent stays at the workflow's initialState which
      // is the right default for rows that died before any state
      // change persisted (very narrow window at startup).
      if (row.agentSnapshot) {
        try {
          await (agent as any).fromJSON(row.agentSnapshot);
        } catch (err) {
          console.warn(`[WorkflowManager] fromJSON failed for ${executionId}, agent starts at initial state:`, err);
        }
      }

      // Re-broadcast the restored state to any client that connects
      // to the SSE stream after hydration. The desktop reducer
      // populates its inspector pane (memory / current state /
      // visited states / params) EXCLUSIVELY from streamed events —
      // a session re-opened post-restart shows an empty pane until
      // the next live event lands. Emitting these synthetic events
      // here puts them in `getRecentEvents` so the replay-on-
      // subscribe path delivers them on the next /stream subscribe.
      try {
        const restoredState =
          typeof (agent as any).getCurrentState === 'function'
            ? (agent as any).getCurrentState()
            : row.currentState;
        if (restoredState) {
          sseInstrumentation.emitToClient(executionId, {
            type: 'state_changed',
            data: { state: restoredState, restored: true },
          } as any);
        }
        if (typeof (agent as any).getWorkflowMemory === 'function') {
          const mem = (agent as any).getWorkflowMemory();
          if (mem && typeof mem.toObject === 'function') {
            sseInstrumentation.emitToClient(executionId, {
              type: 'memory_snapshot',
              data: { memory: mem.toObject(), restored: true },
            } as any);
          }
        }
        if (typeof (agent as any).getStateParameters === 'function') {
          const params = (agent as any).getStateParameters();
          if (params && typeof params.entries === 'function') {
            sseInstrumentation.emitToClient(executionId, {
              type: 'params_snapshot',
              data: { params: Object.fromEntries(params.entries()), restored: true },
            } as any);
          }
        }
      } catch (err) {
        console.warn('[WorkflowManager] Failed to broadcast post-hydrate snapshots:', err);
      }

      if (typeof (agent as any).setChunkHandler === 'function') {
        (agent as any).setChunkHandler((chunk: { delta?: string; reasoning_delta?: string }) => {
          // See the start-path handler above: emitToAll (client keyed by
          // session id) + `source` for per-model attribution.
          const source = ((): string | undefined => {
            try { return (agent as any).getExecutor?.()?.getName?.() || undefined; } catch { return undefined; }
          })();
          if (chunk.reasoning_delta) {
            sseInstrumentation.emitToAll({
              type: 'reasoning_token', data: { delta: chunk.reasoning_delta, source },
            } as any);
          }
          if (chunk.delta) {
            sseInstrumentation.emitToAll({
              type: 'token', data: { delta: chunk.delta, source },
            } as any);
          }
        });
      }

      // A row still marked 'running' that we're HYDRATING — i.e. it was
      // NOT found live in this process's executions map (getOrResumeSession
      // checks live sessions first) — is an orphan: the server that was
      // running it died, taking the agent loop and any pending HumanInTheLoop
      // request with it. Reporting it as 'running' makes the UI show a frozen
      // "Interrupt" button on a workflow that will never progress. Treat it as
      // 'interrupted' so the UI offers Resume, which re-kicks the loop from the
      // snapshot — re-entering a HITL state and re-emitting its input request.
      const orphanRunning = row.status === 'running';
      const effectiveStatus = orphanRunning ? 'interrupted' : row.status;
      const orphanError = row.error ?? 'Server stopped while the workflow was running';
      if (orphanRunning && this.sessionStore) {
        this.sessionStore
          .updateWorkflowStatus(executionId, { status: 'interrupted', error: orphanError })
          .catch(err => console.warn('[WorkflowManager] Persist orphan flip failed:', err));
      }

      const execution: WorkflowExecution = {
        executionId,
        workflowPath: row.workflowPath,
        workflowConfig: config,
        agent,
        humanInputHandler: this.humanInputHandler,
        sseInstrumentation,
        params,
        startTime: new Date(row.startTime),
        status: effectiveStatus,
        currentState: row.currentState ?? (typeof agent.getCurrentState === 'function' ? agent.getCurrentState() : undefined),
        result: row.result ? this.safeParse(row.result) : undefined,
        error: orphanRunning ? orphanError : (row.error ?? undefined),
        mcpWrapper,
        agentSnapshot: row.agentSnapshot ?? undefined,
        interruptReason: effectiveStatus === 'interrupted' ? (orphanRunning ? orphanError : (row.error ?? undefined)) : undefined,
        // Still a delegate of the turn that launched it (see todoRunFor).
        ...(row.todoDelegate ? { todoDelegate: row.todoDelegate } : {}),
      };
      this.executions.set(executionId, execution);
      console.log(`[WorkflowManager] Hydrated execution '${executionId}' from persisted snapshot (status=${effectiveStatus}${orphanRunning ? ', orphan flipped from running' : ''}).`);
      return execution;
    } catch (err) {
      console.warn(`[WorkflowManager] hydrateExecutionFromRow failed for ${executionId}:`, err);
      return null;
    }
  }

  /**
   * Resume an interrupted (or otherwise-paused) workflow: hydrate
   * the in-memory execution if needed, flip the status to 'running',
   * clear the agent's interrupt flag, and kick the run loop again
   * from the persisted state. The SSE clients connected to this
   * executionId receive a fresh `workflow_started` event and then
   * the usual progression as the run continues.
   *
   * Rejects when the row is missing or when status is already
   * 'running' / 'completed' (idempotent guard against double-resume).
   */
  public async resumeWorkflow(executionId: string): Promise<boolean> {
    // CRITICAL: reuse the live in-memory execution if one exists. Opening
    // the session (getOrResumeSession) already hydrated it and the desktop
    // client subscribed to THAT execution's sseInstrumentation. Calling
    // hydrateExecutionFromRow again would mint a brand-new
    // sseInstrumentation and overwrite the map entry, orphaning the
    // client's open EventSource — so the resumed run's `workflow_started`
    // and subsequent events would go to an instrumentation nobody is
    // listening to, and the UI would look like nothing happened. Only
    // hydrate from disk when there is no live execution to reuse.
    const exec = this.executions.get(executionId) ?? (await this.hydrateExecutionFromRow(executionId));
    if (!exec) return false;
    if (exec.status === 'running' || exec.status === 'completed') return false;

    // Clear the interrupt flag on the agent so it doesn't bail out
    // immediately on the next loop tick.
    try {
      if (exec.agent && typeof (exec.agent as any).clearInterrupt === 'function') {
        (exec.agent as any).clearInterrupt();
      } else {
        // Older agent shape — reach into the field directly.
        (exec.agent as any).interrupted = false;
        (exec.agent as any).interruptReason = null;
      }
    } catch {/* swallow */}

    exec.status = 'running';
    exec.error = undefined;
    exec.interruptReason = undefined;

    // CRITICAL: mark this as the current execution. The HumanInputHandler
    // resolves "which run is asking for input" via getCurrentExecutionId(),
    // which is otherwise only set by startWorkflow. Without this, resuming
    // a run that re-enters a HumanInTheLoop state makes requestInput throw
    // (no active execution) — the entry action throws, the HITL is skipped,
    // and the run silently falls through its first option transition to the
    // next state and hands control to the LLM. Setting it here lets the
    // resumed HITL pause and emit its input request correctly.
    this.currentExecutionId = executionId;
    if (this.sessionStore) {
      this.sessionStore
        .updateWorkflowStatus(executionId, { status: 'running', error: null })
        .catch(err => console.warn('[WorkflowManager] Persist resume failed:', err));
    }

    exec.sseInstrumentation.emitToClient(executionId, {
      type: 'workflow_started',
      data: { executionId, resumed: true },
    } as any);

    void this.runWorkflowAsync(exec);
    return true;
  }

  private safeParse(s: string): unknown {
    try {
      return JSON.parse(s);
    } catch {
      return s;
    }
  }

  /**
   * Short sidebar-friendly title for a newly-started workflow run.
   * Picks the workflow config's `name` if present, else the basename
   * of the path; then appends `HH:MM` so two runs of the same
   * workflow on the same day are distinguishable. The LLM-titling
   * path can overwrite this later without conflict.
   */
  private buildInitialTitle(config: any, workflowPath: string, startTime: Date): string {
    const baseFromConfig =
      typeof config?.name === 'string' && config.name.trim().length > 0
        ? config.name.trim()
        : null;
    const baseFromPath = workflowPath
      .replace(/\\/g, '/')
      .split('/')
      .pop()
      ?.replace(/\.json$/i, '')
      ?? 'workflow';
    const base = baseFromConfig ?? baseFromPath;
    const hh = String(startTime.getHours()).padStart(2, '0');
    const mm = String(startTime.getMinutes()).padStart(2, '0');
    return `${base} @ ${hh}:${mm}`;
  }

  private generateExecutionId(): string {
    return `exec_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  }

  /**
   * Opt-in transcript sink: appends every instrumentation event of the
   * execution (prompts, completions, tool calls/results, state
   * transitions, memory snapshots) as JSON Lines to
   * ~/.synagent/logs/<executionId>/transcript.jsonl — one directory per
   * run, so a run's artifacts stay together and tooling (e.g. the
   * workflow-reviewer workflow) can take the directory as its unit of
   * analysis. Streaming token deltas are NOT included — they bypass the
   * Instrumentation interface by design.
   */
  private createTranscriptSink(executionId: string): FileInstrumentation {
    const sink = new FileInstrumentation(
      path.join(FileService.getSynagentDir(), 'logs', executionId),
      'transcript.jsonl',
    );
    console.log(`[WorkflowManager] Transcript logging enabled: ${sink.getLogFilePath()}`);
    return sink;
  }

  /**
   * Close all connections and cleanup.
   */
  public shutdown(): void {
    for (const [_, execution] of this.executions) {
      execution.sseInstrumentation.closeAll();
    }
    this.executions.clear();
  }
}
