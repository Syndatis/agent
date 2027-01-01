import path from 'path';

import { StateBasedAgentFactory, type HumanInputHandler } from '@syndatis-agent/core/agents/StateBasedAgentFactory';
import { isRegistryId, mcpServersForWorkflow, persistentMemoryKeyFor, workflowUsesAbilities } from '@syndatis-agent/core/agents/workflow-launch';
import { LLMExecutor, type StreamingChunk } from '@syndatis-agent/core/classes/LLMExecutor';
import { MCPClientWrapper } from '@syndatis-agent/core/classes/MCPClientWrapper';
import { PersonaExecutorFactory } from '@syndatis-agent/core/classes/PersonaExecutorFactory';
import { ConsoleInstrumentation, LangfuseInstrumentation, CompoundInstrumentation, FileInstrumentation } from '@syndatis-agent/core/lib';
import { Instrumentation, InstrumentationEvent, InstrumentationEventType } from '@syndatis-agent/core/lib/instrumentation';
import { runWithMcpTools } from '@syndatis-agent/core/lib/run-mcp-tools';
import { runWithSessionContext } from '@syndatis-agent/core/lib/session-context';
import { resolveProjectWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';
import {
  ConnectionService,
  FileService,
  getWorkspaceRegistry,
  getWorkspaceScope,
  runWithWorkspaceScope,
  type WorkspaceScope,
} from '@syndatis-agent/core/services';
import { releaseSessionHardware } from '@syndatis-agent/core/services/hardware-queue';
import {
  assignDelegate, delegateTodoRun, getTodoHost, getTodoRun, readOnlyTodoRun, releaseDelegateWork, runWithTodoRun, sessionTodoList, topLevelTodoRun, trackTodoRun,
  type TodoRun,
} from '@syndatis-agent/core/services/todo/index';
import type { ConnectionConfig as CoreConnectionConfig } from '@syndatis-agent/core/types/connection';
import type { ExecutionSettings } from '@syndatis-agent/session-view';

import { WorkflowHumanInputHandler } from '../handlers/WorkflowHumanInputHandler.js';
import type { BufferedEvent, SessionWireEvent } from '../instrumentation/event-log.js';
import { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';
import { conflict } from '../server/http-error.js';
import { EventJournal } from '../sessions/event-journal.js';

import type { ChatHistoryStore } from './ChatHistoryStore.js';
import { applyExecutionSettings, executionSettings } from './execution-settings.js';
import type { SessionStore } from './SessionStore.js';
import { bindingLacksOutcome } from './TodoService.js';
import type { FinishedRun } from './workflow-runs.js';
import { WorkflowSlots, type WorkflowSlot } from './workflow-slots.js';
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
  sseInstrumentation: SSEStreamInstrumentation;
  params: Record<string, unknown>;
  /** The connection the run's executor was built from (model and effort applied). */
  connection?: ConnectionConfig;
  /**
   * The project and task the run is filed under: its agent's scope, and what
   * a live run reports in its snapshot as a stored one does (the dashboard
   * files it by them).
   */
  workspaceScope?: WorkspaceScope;
  /** Whether the run appends its events to its transcript file. */
  logToFile?: boolean;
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
  /** The run's MCP clients, closed once it finishes (see `releaseMcp`). */
  mcpWrapper?: MCPClientWrapper;
  /**
   * The run's MCP clients are not open: closed when it finished, or never
   * opened for a run revived from its row. Resuming it rebuilds its runtime.
   */
  mcpReleased?: boolean;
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
   * confined to it, and without one it writes the caller's list without an
   * element of its own. A run with no such
   * mark (started through the API or `workspace_launch`) owns its own list.
   */
  todoDelegate?: string;
  /** The session that started this run in the background and is told how it ends. */
  parentSessionId?: string;
  /** The run's place on its connection (see `takeSlot`); none for a connection without an id. */
  slot?: WorkflowSlot;
  /** The caller's sink for the run's events, for what the manager itself has to say to it. */
  onEvent?: (event: InstrumentationEvent) => void;
}

/**
 * Connection configuration for creating LLM executors.
 * Matches the shape of a stored connection record (~/.synagent/connections/<id>.json)
 * or a legacy inline connection config.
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

type RunEvent = { type: string; data?: unknown };

/** What a run needs to execute: its agent, the stream its viewers watch, and its MCP clients. */
interface RunRuntime {
  agent: any; // StateMachineAgent
  sseInstrumentation: SSEStreamInstrumentation;
  mcpWrapper?: MCPClientWrapper;
}

interface RuntimeOptions {
  /** What the run was started from: a registry id or a path to a workflow file. */
  workflowPath: string;
  /** A live run's stream, reused when its runtime is rebuilt so its viewers stay subscribed. */
  sseInstrumentation?: SSEStreamInstrumentation;
  logToFile: boolean;
  onEvent?: (event: InstrumentationEvent) => void;
  /** An explicit per-run choice; otherwise the workflow's `descriptiveModeDefault` (on unless false). */
  descriptiveMode?: boolean;
  workspaceScope?: WorkspaceScope;
  /** Tell the run's viewers which MCP servers were brought up (a new run). */
  announceMcp?: boolean;
  /** Bring up no MCP servers: a revived run that is only looked at until it is resumed. */
  withoutMcp?: boolean;
}

/** The `kind` of the notices that say a run waits for its connection. */
export const CONNECTION_QUEUE_NOTICE = 'connection_queue';

/** How many of a revived run's stored events come back into memory (the rest are replayed from the store). */
const STORED_EVENTS_LOADED = 500;

/**
 * Sends an event to whoever watches a run. Viewers register under the
 * session id, not the execution id, and the stream belongs to one run, so the
 * event is broadcast on it.
 */
function emitOn(sse: SSEStreamInstrumentation, event: RunEvent): void {
  sse.emitToAll(event as unknown as SessionWireEvent);
}

/** The work under way for `key`, or `start`'s when there is none. */
function joined<T>(pending: Map<string, Promise<T>>, key: string, start: () => Promise<T>): Promise<T> {
  const underWay = pending.get(key);
  if (underWay) return underWay;
  const work = start().finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}

/**
 * Manages workflow executions, including state persistence, human input handling, and SSE streaming.
 * Its runs execute on a connection resolved per run: an explicit override, else the
 * manager's constructor-supplied default (embedded callers and tests), else the server's
 * default native text connection via `ConnectionService` (DEFAULT_NATIVE_CONNECTION_ID,
 * the starred default when it is a text connection, or the first active text connection).
 */
export class WorkflowManager {
  private executions: Map<string, WorkflowExecution> = new Map();
  /** Runs being rebuilt from their row, and runs being resumed: a second caller joins the first (see `joined`). */
  private readonly hydrating = new Map<string, Promise<WorkflowExecution | null>>();
  private readonly resuming = new Map<string, Promise<boolean>>();
  /** Where runs' events are stored as they happen (the chats' `session_events`), keyed by execution id. */
  private eventStore?: ChatHistoryStore;
  private readonly journals = new Map<string, EventJournal>();
  private humanInputHandler: WorkflowHumanInputHandler;
  private readonly slots = new WorkflowSlots();
  /** Explicit default connection supplied at construction; unset means resolve the server default per run. */
  private connectionConfig: ConnectionConfig | undefined;
  private sessionStore: SessionStore | undefined;
  /** Told when a run another session started comes to rest on its own (not when someone stops it). */
  private runFinished?: (run: FinishedRun) => void;

  constructor(connectionConfig?: ConnectionConfig) {
    this.connectionConfig = connectionConfig;
    this.humanInputHandler = new WorkflowHumanInputHandler(this);
  }

  /**
   * The connection a run uses when it names none: the manager's explicit default when
   * one was supplied, else the server's default active text connection. Throws a clear
   * error rather than inventing an endpoint when no usable text connection exists.
   */
  private async defaultConnection(): Promise<ConnectionConfig> {
    if (this.connectionConfig) return this.connectionConfig;
    const id = await ConnectionService.getDefaultExecutorConnectionId();
    if (!id) {
      throw conflict(
        'No active text connection is configured. Add one in the Connection Editor (or set DEFAULT_NATIVE_CONNECTION_ID in ~/.synagent/.env) before starting a workflow.',
      );
    }
    const connection = await ConnectionService.getConnection(id);
    if (!connection) {
      throw conflict(
        `The default text connection '${id}' does not exist in ~/.synagent/connections/. Choose another connection in the Connection Editor.`,
      );
    }
    return connection as unknown as ConnectionConfig;
  }

  public onRunFinished(listener: (run: FinishedRun) => void): void {
    this.runFinished = listener;
  }

  public setSessionStore(store: SessionStore): void {
    this.sessionStore = store;
  }

  /**
   * Store every run's events in `store` as they happen, as chats' are, so a
   * run rebuilt from its row (after an idle unload or a restart) replays its
   * whole log. A run whose events a chat already mirrors (`onEvent`) is not
   * stored twice.
   */
  public setEventStore(store: ChatHistoryStore): void {
    this.eventStore = store;
  }

  /** Write a run's pending events now; a write that fails throws. */
  public async flushRunEvents(executionId: string): Promise<void> {
    await this.journals.get(executionId)?.flush();
  }

  /**
   * On server startup, mark the runs the previous process left running as
   * 'interrupted': a resume rebuilds them from their stored snapshot.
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
   * Start a new workflow execution (decoupled from streaming). When its
   * connection already runs as many workflows as its `maxParallel` allows, the
   * run waits for one of them to finish (see `takeSlot`).
   * @param workflowPath Path to the workflow JSON file (absolute or relative to WORKFLOWS_DIR)
   * @param params Initial parameters for the workflow
   * @param options.connectionOverride Optional connection config used in place of the
   *   manager's default for this single execution. The manager's default is left
   *   untouched.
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
    let runtime: RunRuntime | undefined;
    try {
      const config = await this.loadWorkflowConfig(workflowPath);
      console.log(`[WorkflowManager] Starting workflow: ${workflowPath}. Current executions map size: ${this.executions.size}`);

      const selected = executionSettings(options.executionSettings ?? {});
      const baseConnection = options.connectionOverride ?? (await this.defaultConnection());
      const effectiveConnection = { ...baseConnection, ...(selected.model ? { model: selected.model } : {}), ...(selected.effort ? { reasoningEffort: selected.effort } : {}) };
      // A workflow launched from a chat runs inside that chat's turn, so the
      // ambient scope is already the right one; an API-started run is told.
      const workspaceScope = options.workspaceScope ?? getWorkspaceScope();
      // Default ON, matching chat sessions: a run's transcript is only useful
      // if it exists when something goes wrong, which is never known in
      // advance. Pass `logToFile: false` to suppress it.
      const logToFile = options.logToFile !== false;

      runtime = await this.buildRuntime(executionId, config, params, effectiveConnection, {
        workflowPath,
        logToFile,
        onEvent: options.onEvent,
        descriptiveMode: options.descriptiveMode,
        workspaceScope,
        announceMcp: true,
      });
      const { agent, sseInstrumentation, mcpWrapper } = runtime;

      const execution: WorkflowExecution = {
        executionId,
        workflowPath,
        workflowConfig: config,
        agent,
        sseInstrumentation,
        params,
        connection: effectiveConnection,
        workspaceScope,
        logToFile,
        startTime: new Date(),
        status: 'running',
        currentState: agent.getCurrentState(),
        mcpWrapper,
        ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
        // Launched from inside a turn, with no scope of its own named: a
        // delegation of that turn's run (see todoRunFor). The mark is stored
        // with the run below, before its assignment is attempted.
        ...(!options.workspaceScope && getTodoHost() && getTodoRun()
          ? { todoCaller: getTodoRun(), todoDelegate: getTodoRun()!.scope.defaultList } : {}),
      };

      this.executions.set(executionId, execution);

      // Persist the execution start, with the connection id and a synthetic
      // title ("knowledge-consolidator @ 14:23") so the sidebar has something
      // readable at once.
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
            // The caller's title (the launcher's "Title" field) when given,
            // else the synthetic "<WorkflowName> @ HH:MM".
            title:
              (typeof options.title === 'string' && options.title.trim().length > 0)
                ? options.title.trim()
                : this.buildInitialTitle(config, workflowPath, execution.startTime),
            // Stored so a resumed run keeps appending to the same transcript
            // (descriptiveMode, by contrast, is runtime-only).
            logToFile,
          });
        } catch (err) {
          console.warn('[WorkflowManager] Persist start failed:', err);
        }
      }

      await this.takeSlot(execution);
      void this.runWorkflowAsync(execution);
      return executionId;
    } catch (error: any) {
      console.error(`[WorkflowManager] Error starting workflow ${workflowPath} (executionId: ${executionId}):`, error);
      // A setup failure is not an execution: reject so the caller returns the
      // real error rather than an execution id that can only ever 404.
      if (runtime && !this.executions.has(executionId)) await this.closeMcp(runtime.mcpWrapper, executionId);
      if (!this.executions.has(executionId)) void this.dropStoredEvents(executionId);
      throw error;
    }
  }

  /**
   * Build what a run executes on: its stream, MCP clients, executor and
   * agent. The start path and the resume path both come through here, so a
   * resumed run is built exactly as a new one (its scope, transcript and
   * human-input routing included). MCP clients opened here are closed again
   * if a later step fails.
   */
  private async buildRuntime(
    executionId: string,
    config: any,
    params: Record<string, unknown>,
    connection: ConnectionConfig,
    opts: RuntimeOptions,
  ): Promise<RunRuntime> {
    const sseInstrumentation = opts.sseInstrumentation ?? this.createRunStream(executionId, [], !opts.onEvent);
    let mcpWrapper: MCPClientWrapper | undefined;
    try {
      if (!opts.withoutMcp) mcpWrapper = await this.openMcpServers(config, connection, opts.announceMcp ? sseInstrumentation : undefined);
      const executor = await this.createExecutor(mcpWrapper, connection);

      const langfuseInstr = new LangfuseInstrumentation();
      langfuseInstr.setSessionId(executionId);
      const instrumentations: Instrumentation[] = [new ConsoleInstrumentation(), langfuseInstr, sseInstrumentation];
      if (opts.logToFile) instrumentations.push(this.createTranscriptSink(executionId));
      if (opts.onEvent) {
        const sink = opts.onEvent;
        instrumentations.push({ emit: (event: InstrumentationEvent) => sink(event) });
      }

      // Operate in the workflow's target directory (its projectDirectory /
      // projectFolder / ... param), not the server's cwd; it is also the
      // project scope for persistent memory.
      const projectWorkingDir = resolveProjectWorkingDirectory(params);
      // A tool row reading "Build the project" instead of `shell_exec` is what
      // makes a transcript legible, so descriptive mode is on unless the
      // workflow sets `descriptiveModeDefault: false` or the run says
      // otherwise. A resumed agent restores its own setting from its snapshot.
      const descriptiveMode = typeof opts.descriptiveMode === 'boolean'
        ? opts.descriptiveMode
        : config.descriptiveModeDefault !== false;
      const persistentMemoryKey = config.persistentMemory
        ? await persistentMemoryKeyFor(config, opts.workflowPath, projectWorkingDir)
        : undefined;

      const agent = new StateBasedAgentFactory().createAgent(config, {
        executor,
        tools: [], // every tool comes from MCP servers and native plugins through abilities
        instrumentation: new CompoundInstrumentation(instrumentations),
        initialParams: params,
        humanInputHandler: this.inputHandlerFor(executionId),
        abortOnError: false,
        workingDirectory: projectWorkingDir,
        workspaceScope: opts.workspaceScope,
        descriptiveMode,
        persistentMemoryKey,
        // Parallel Foreach states without a connectionId size their pool
        // from, and run their elements on, the run's default connection.
        defaultConnection: connection as unknown as CoreConnectionConfig,
      });
      this.streamChunks(agent, sseInstrumentation);
      return { agent, sseInstrumentation, mcpWrapper };
    } catch (error) {
      await this.closeMcp(mcpWrapper, executionId);
      throw error;
    }
  }

  /**
   * Take the run's place on its connection, or a place in line for one. Set
   * before this returns, so whoever started the run can be told it waits.
   * An unset `maxParallel` counts as 1, as it does for a parallel Foreach.
   */
  private async takeSlot(execution: WorkflowExecution): Promise<void> {
    const connection = execution.connection;
    const id = connection?.id ?? connection?.connectionId;
    execution.slot = undefined;
    if (typeof id !== 'string' || !id) return;
    execution.slot = this.slots.take(id, async () => {
      const stored = await ConnectionService.getConnection(id).catch(() => null);
      const width = (stored ?? connection)?.maxParallel;
      return typeof width === 'number' && width >= 1 ? width : 1;
    });
    await execution.slot.ready;
  }

  /** Wait until the run has its place, telling its viewers when that takes a wait. False when it was stopped first. */
  private async waitForSlot(execution: WorkflowExecution, slot: WorkflowSlot): Promise<boolean> {
    await slot.ready;
    if (!slot.waiting) return slot.granted;
    const name = `'${execution.connection?.name || slot.connectionId}'`;
    this.announce(execution, `Waiting for connection ${name}: it runs ${slot.width} workflow${slot.width === 1 ? '' : 's'} at a time `
      + `(its max parallelism). Place in line: ${slot.position}.`);
    const granted = await slot.granted;
    if (granted) this.announce(execution, `Connection ${name} has room: the workflow is running.`);
    return granted;
  }

  private announce(execution: WorkflowExecution, message: string): void {
    const event: InstrumentationEvent = {
      type: InstrumentationEventType.ExecutorNotice,
      data: { kind: CONNECTION_QUEUE_NOTICE, message },
      emitter: execution.workflowConfig?.name,
    };
    execution.sseInstrumentation.emit(event);
    execution.onEvent?.(event);
  }

  /**
   * A run's human input. While it waits for the user its place on the
   * connection is free for another run, or a question nobody answers would
   * hold up every workflow there; the answer puts it at the head of the line.
   */
  private inputHandlerFor(executionId: string): HumanInputHandler {
    const handler = this.humanInputHandler.forExecution(executionId);
    return {
      ...handler,
      requestInput: async (...args) => {
        const execution = this.executions.get(executionId);
        const slot = execution?.slot;
        slot?.park();
        try {
          return await handler.requestInput(...args);
        } finally {
          slot?.unpark();
          if (execution && slot) await this.waitForSlot(execution, slot);
        }
      },
    };
  }

  /**
   * A run's event stream. Every event feeds the run's progress narrator, and
   * a state change of the run's own agent is recorded with a fresh snapshot,
   * which is what a resume after a restart reads back. A child workflow
   * spawned with `delegate` emits through the same stream under its own
   * name; its states are not the run's and are skipped, or the stored state
   * would name one the workflow does not have.
   */
  private createRunStream(executionId: string, stored: BufferedEvent[] = [], journal = true): SSEStreamInstrumentation {
    const sse = new SSEStreamInstrumentation();
    // The stored tail first, so new events number on from it.
    if (stored.length > 0) sse.importLog(stored, { persisted: true });
    if (this.eventStore && journal) {
      const events = new EventJournal(this.eventStore, executionId, sse);
      sse.attachJournal(events);
      this.journals.set(executionId, events);
    }
    sse.setOnEventCallback((event: InstrumentationEvent) => {
      const execution = this.executions.get(executionId);
      execution?.narrator?.onEvent(event);
      if (event.type !== InstrumentationEventType.AgentProgress || !execution) return;
      const parentName = execution.agent?.getName?.() ?? execution.workflowConfig?.name;
      // An event with no emitter comes from the agent before it is named: the run's own.
      if (event.emitter && parentName && event.emitter !== parentName) return;

      const progress = event.data as any;
      execution.currentState = progress.toState;
      if (!this.sessionStore) return;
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
    });
    return sse;
  }

  /**
   * The MCP clients a workflow needs: the connection's own `mcpServers` when
   * it names any, else the servers in mcp.json that advertise an ability
   * some state uses (bringing up every configured server on every run is
   * slow when native plugins already cover the simple abilities). None when
   * no state uses abilities. `announce` tells the run's viewers what came up.
   */
  private async openMcpServers(
    config: any,
    connection: ConnectionConfig,
    announce?: SSEStreamInstrumentation,
  ): Promise<MCPClientWrapper | undefined> {
    if (!workflowUsesAbilities(config)) return undefined;
    if (announce) emitOn(announce, { type: 'notification', data: { message: 'Initializing MCP servers for ability-based tools...' } });
    const mcpServers = mcpServersForWorkflow(config, connection.mcpServers);
    if (mcpServers.length === 0) {
      if (announce) emitOn(announce, { type: 'notification', data: { message: 'No MCP servers needed (all required abilities provided by native plugins).' } });
      return undefined;
    }
    const wrapper = new MCPClientWrapper(mcpServers);
    try {
      await wrapper.initializeClients();
    } catch (error) {
      await this.closeMcp(wrapper);
      throw error;
    }
    if (announce) emitOn(announce, { type: 'notification', data: { message: `MCP servers initialized: ${mcpServers.join(', ')}` } });
    return wrapper;
  }

  private async closeMcp(wrapper: MCPClientWrapper | undefined, executionId?: string): Promise<void> {
    if (!wrapper) return;
    try {
      await wrapper.close();
    } catch (err) {
      console.warn(`[WorkflowManager] Failed to close MCP clients${executionId ? ` of ${executionId}` : ''}:`, err);
    }
  }

  /**
   * Forward the agent's streaming chunks (text and reasoning deltas) to the
   * run's viewers, tagged with the acting executor's name so a chat can
   * attribute streamed content and start a new bubble when the model changes
   * between states. A request sent again after part of its reply streamed
   * becomes a live-only `stream_reset` with the same tag, so viewers drop
   * that attempt's text from the right bubble; the stored transcript takes
   * the state's message whole, so nothing stored needs dropping.
   */
  private streamChunks(agent: any, sse: SSEStreamInstrumentation): void {
    if (typeof agent.setChunkHandler !== 'function') return;
    agent.setChunkHandler((chunk: StreamingChunk) => {
      const source = ((): string | undefined => {
        try { return agent.getExecutor?.()?.getName?.() || undefined; } catch { return undefined; }
      })();
      if (chunk.reset) {
        emitOn(sse, { type: 'stream_reset', data: { ephemeral: true, source } });
        return;
      }
      if (chunk.reasoning_delta) emitOn(sse, { type: 'reasoning_token', data: { delta: chunk.reasoning_delta, source } });
      if (chunk.delta) emitOn(sse, { type: 'token', data: { delta: chunk.delta, source } });
    });
  }

  /**
   * Create an LLM executor from the connection configuration.
   * If `connection` is supplied, it overrides the manager's default for
   * this call only — used by the test-run path so the editor can run a
   * draft against any saved connection. With neither, the server's default
   * native text connection is resolved.
   */
  private async createExecutor(
    mcpWrapper?: MCPClientWrapper,
    connection?: ConnectionConfig,
  ): Promise<LLMExecutor> {
    const cfg = connection ?? (await this.defaultConnection());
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
   * its own: without the mark it would come back as a top-level run and
   * write freely.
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
      // The binding cannot be read. A caller list on file is still the run's to
      // write; a list derived from the run's own id is not, or a failed read
      // would mint one nobody owns.
      return callerList
        ? delegateTodoRun(callerList, actor, undefined, caller?.scope.readableLists)
        : readOnlyTodoRun(sessionTodoList(id), actor, caller?.scope.readableLists);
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
      // Rebuilt, and a delegate by its stored mark, with no binding: it writes
      // the caller's list without an element of its own, which is what it did
      // before the restart.
      return delegateTodoRun(callerList, actor);
    }
    const assigned = await assignDelegate({
      caller, runId: id, actorId: id, label: actor.label,
      titles: [`Run the ${name} workflow`, `Workflow run ${name}`],
    });
    if (!assigned.element) {
      execution.sseInstrumentation.emitToAll({ type: 'notice', data: { level: 'warning',
        message: `No TODO element could be assigned to this run (${assigned.error ?? 'unknown reason'}): it works in the caller's TODO list without an element of its own, and may change the list.` } } as any);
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
  private async runWorkflowAsync(execution: WorkflowExecution, resumed = false): Promise<void> {
    let todoRun: TodoRun | undefined;
    /** Set when the run ends by itself; a run someone stopped has none. */
    let outcome: FinishedRun['outcome'] | undefined;
    // This start's own: a run resumed while this one unwinds has another.
    const slot = execution.slot;
    // Alive for the TODO while it runs: an element it holds is not stale, and
    // a list it is bound into is not removed under it.
    const releaseTodoRun = trackTodoRun(execution.executionId);
    try {
      emitOn(execution.sseInstrumentation, {
        type: 'workflow_started',
        data: { executionId: execution.executionId, workflowPath: execution.workflowPath, ...(resumed ? { resumed: true } : {}) },
      });
      if (slot && !(await this.waitForSlot(execution, slot))) {
        throw Object.assign(new Error('Stopped while waiting for its connection'), { name: 'WorkflowInterruptedError' });
      }
      // Live progress narration for iterative runs, when a default connection
      // is configured (its model writes the updates). Here so the start and
      // resume paths both get it; a narrator stopped by an interrupt never
      // speaks again, so a resumed run gets a new one.
      if (
        (!execution.narrator || execution.narrator.isStopped) &&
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
      // The run's scope is ambient too, for tools that read it rather than the agent's.
      const result = await runWithMcpTools(execution.mcpWrapper ? [execution.mcpWrapper] : [], () =>
        runWithWorkspaceScope(execution.workspaceScope, () =>
          runWithSessionContext({ sessionId: execution.executionId, kind: 'workflow' },
            () => runWithTodoRun(todoRun, () => execution.agent.execute(execution.params)))));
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
        outcome = 'completed';
        execution.result = result;
        emitOn(execution.sseInstrumentation, { type: 'workflow_completed', data: { result } });
      }
    } catch (error: any) {
      const errorName: string | undefined = error?.name;
      const isConnectionError = errorName === 'WorkflowConnectionError';
      // Told by the status cancelWorkflow set or by the agent's own error
      // class, never by the wording: a fetch timeout reads "This operation
      // was aborted" and is a failure, with a message worth showing.
      const isInterrupt = execution.status === 'interrupted' || errorName === 'WorkflowInterruptedError';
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
        // A run already stopped by someone stays theirs.
        if (execution.status !== 'interrupted') outcome = 'disconnected';
        execution.status = 'interrupted';
        execution.error = reason;
        execution.interruptReason = reason;
        emitOn(execution.sseInstrumentation, {
          type: 'workflow_interrupted',
          data: { executionId: execution.executionId, reason, connectionError: true },
        });
      } else if (isInterrupt) {
        // User-driven cancellation: cancelWorkflow already set the
        // status, snapshot, reason, and emitted `workflow_interrupted`.
        // Don't downgrade the status to 'error' here — that would
        // make the UI show a red error badge for a clean cancel.
        execution.status = 'interrupted';
        if (!execution.error) execution.error = execution.interruptReason ?? 'Workflow interrupted';
      } else {
        execution.status = 'error';
        outcome = 'error';
        execution.error = error.message || String(error);
        emitOn(execution.sseInstrumentation, { type: 'error', data: { error: execution.error } });
      }
    } finally {
      slot?.release();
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

      // Stop the narrator, drop a client registered under the execution id
      // (the agent-handler API's stream) and cancel any pending human input.
      execution.narrator?.stop();
      execution.sseInstrumentation.unregisterClient(execution.executionId);
      this.humanInputHandler.cancelAllForExecution(execution.executionId);
      // The execution stays in the map so its session can show the result;
      // a finished run's MCP servers are not left running for it.
      if (execution.status === 'completed' || execution.status === 'error') await this.releaseMcp(execution);
      // Last, so a session that reacts by resuming or reading the run finds it at rest.
      if (outcome && execution.parentSessionId) {
        this.runFinished?.({
          executionId: execution.executionId, parentSessionId: execution.parentSessionId, outcome,
          workflow: execution.workflowConfig?.name || path.basename(execution.workflowPath, '.json'),
          startTime: execution.startTime, result: execution.result, error: execution.error,
        });
      }
    }
  }

  /**
   * Close a finished run's MCP clients. A completed run cannot be resumed; a
   * failed one can, and `resumeWorkflow` rebuilds its runtime first. An
   * interrupted run keeps them: Stop and then Resume is the usual pairing.
   */
  private async releaseMcp(execution: WorkflowExecution): Promise<void> {
    const wrapper = execution.mcpWrapper;
    if (!wrapper) return;
    execution.mcpWrapper = undefined;
    execution.mcpReleased = true;
    await this.closeMcp(wrapper, execution.executionId);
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
    if (success) emitOn(execution.sseInstrumentation, { type: 'human_input_received', data: { option, params } });
    return success;
  }

  /** Send an event to the viewers of a run (the human-input handler's requests and notifications). */
  public emitToRun(executionId: string, event: RunEvent): void {
    const execution = this.executions.get(executionId);
    if (execution) emitOn(execution.sseInstrumentation, event);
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
   * showing up in the sidebar history. True when there was either to delete.
   */
  public async deleteExecution(executionId: string): Promise<boolean> {
    const live = this.executions.has(executionId);
    await this.forgetExecution(executionId);
    const stored = this.sessionStore ? await this.sessionStore.deleteWorkflow(executionId) : false;
    await this.dropStoredEvents(executionId);
    return live || stored;
  }

  /** Remove a run's stored events (after any write still pending). */
  private async dropStoredEvents(executionId: string): Promise<void> {
    const journal = this.journals.get(executionId);
    this.journals.delete(executionId);
    await journal?.flush().catch(() => {});
    await this.eventStore?.deleteChat(executionId).catch((err) => console.warn(`[WorkflowManager] Could not remove the stored events of ${executionId}:`, err));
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
    // What it has not stored yet is written first; a failure here is logged, not lost silently.
    const journal = this.journals.get(executionId);
    this.journals.delete(executionId);
    await journal?.flush().catch((err) => console.warn(`[WorkflowManager] Could not store the last events of ${executionId}:`, err));
    this.executions.delete(executionId);
    live?.slot?.stop();
    if (live) this.humanInputHandler.cancelAllForExecution(executionId);
    await this.closeMcp(live?.mcpWrapper, executionId);
  }

  /** Rename a run's stored row (a loaded run's session holds the title it shows). */
  public async renameExecution(executionId: string, title: string): Promise<void> {
    await this.sessionStore?.updateWorkflowStatus(executionId, { title });
  }

  /**
   * File a run under another project and task: its row, and while it is
   * loaded its execution (what its snapshot reports and a rebuilt runtime runs
   * in) and its agent (what its knowledge, rules and skills read).
   */
  public async refileExecution(executionId: string, scope: WorkspaceScope): Promise<void> {
    await this.sessionStore?.updateWorkflowStatus(executionId, { projectId: scope.projectId, taskId: scope.taskId });
    const live = this.executions.get(executionId);
    if (!live) return;
    live.workspaceScope = scope;
    live.agent?.setWorkspaceScope?.(scope);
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
   *     `interrupted` flag AND calls `executor.interrupt(reason)`, whose
   *     AbortController rejects the in-flight LLM request, so the run does
   *     not carry on until that request ends. The agent then exits its
   *     loop at the next check, throwing WorkflowInterruptedError.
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
    execution.slot?.stop();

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

    // Tell the run's viewers now, so the badge changes before the agent loop unwinds.
    emitOn(execution.sseInstrumentation, { type: 'workflow_interrupted', data: { executionId, reason: cancelReason } });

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
    if (isRegistryId(workflowPath)) {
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
   * Build a dormant in-memory `WorkflowExecution` from a persisted
   * row, keyed by the SAME executionId. The agent is constructed via
   * the factory and seeded with the persisted snapshot, but the run
   * loop is NOT started — this path serves the sidebar's "open a
   * historical workflow" flow where the user wants to view the
   * graph + currentState + memory of a past run. Call
   * `resumeWorkflow(executionId)` to actually kick the loop again.
   *
   * Idempotent: returns the live execution if one already exists.
   * Returns null when the row is missing or when re-creating the
   * executor or agent throws. MCP servers are not brought up until the run
   * is resumed.
   */
  public async hydrateExecutionFromRow(executionId: string): Promise<WorkflowExecution | null> {
    const live = this.executions.get(executionId);
    if (live) return live;
    return joined(this.hydrating, executionId, () => this.buildExecutionFromRow(executionId));
  }

  private async buildExecutionFromRow(executionId: string): Promise<WorkflowExecution | null> {
    if (!this.sessionStore) return null;
    const row = await this.sessionStore.getWorkflow(executionId);
    if (!row) return null;

    try {
      const config = await this.loadWorkflowConfig(row.workflowPath);
      const params: Record<string, unknown> = row.params ? JSON.parse(row.params) : {};
      const connection = await this.storedConnection(row.connectionId, row.executionSettings);
      const workspaceScope = this.storedScope(row.projectId, row.taskId);
      const logToFile = row.logToFile === true;
      // The events stored while it ran: the newest come back into memory, a
      // client opening it is replayed the rest from the store.
      const stored = this.eventStore ? await this.eventStore.readEventTail(executionId, STORED_EVENTS_LOADED).catch((err) => {
        console.warn(`[WorkflowManager] Could not read the stored events of ${executionId}:`, err);
        return [];
      }) : [];
      const stream = this.createRunStream(executionId, stored);
      // Opening a stored run only shows it: its MCP servers come up when it is resumed.
      const { agent, sseInstrumentation } = await this.buildRuntime(executionId, config, params, connection, { workflowPath: row.workflowPath, logToFile, workspaceScope, withoutMcp: true, sseInstrumentation: stream });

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

      const result = row.result ? this.safeParse(row.result) : undefined;
      // A stored log already ends with the run's own completion.
      this.replayRestoredState(agent, sseInstrumentation, row.currentState, row.status === 'completed' && stored.length === 0 ? result : undefined);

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
        sseInstrumentation,
        params,
        connection,
        workspaceScope,
        logToFile,
        startTime: new Date(row.startTime),
        status: effectiveStatus,
        currentState: row.currentState ?? (typeof agent.getCurrentState === 'function' ? agent.getCurrentState() : undefined),
        result,
        error: orphanRunning ? orphanError : (row.error ?? undefined),
        mcpReleased: workflowUsesAbilities(config),
        agentSnapshot: row.agentSnapshot ?? undefined,
        interruptReason: effectiveStatus === 'interrupted' ? (orphanRunning ? orphanError : (row.error ?? undefined)) : undefined,
        // Still a delegate of the turn that launched it (see todoRunFor).
        ...(row.todoDelegate ? { todoDelegate: row.todoDelegate } : {}),
        ...(row.parentSessionId ? { parentSessionId: row.parentSessionId } : {}),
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
   * The connection a stored run was built from: the one named on its row
   * (else the manager's default and, failing that, the server's default
   * native text connection), with the model and effort it ran with.
   */
  private async storedConnection(connectionId: string | null | undefined, settings: string | null | undefined): Promise<ConnectionConfig> {
    let connection: ConnectionConfig | undefined;
    if (connectionId) {
      try {
        const stored = await ConnectionService.getConnection(connectionId);
        if (stored) connection = stored as unknown as ConnectionConfig;
      } catch (err) {
        console.warn(`[WorkflowManager] Could not load persisted connection ${connectionId}:`, err);
      }
    }
    if (!connection) connection = await this.defaultConnection();
    if (!settings) return connection;
    const selected = executionSettings(JSON.parse(settings));
    return { ...connection, ...(selected.model ? { model: selected.model } : {}), ...(selected.effort ? { reasoningEffort: selected.effort } : {}) };
  }

  /**
   * The project and task a stored run is filed under, as the registry has
   * them now (a deleted project or task reads as General / Default). None
   * for a row that predates the columns.
   */
  private storedScope(projectId: string | null | undefined, taskId: string | null | undefined): WorkspaceScope | undefined {
    if (!projectId) return undefined;
    try {
      return getWorkspaceRegistry().resolveScope({ projectId, ...(taskId ? { taskId } : {}) });
    } catch (err) {
      console.warn('[WorkflowManager] Could not read the workspace registry; using the stored scope as is:', err);
      return taskId ? { projectId, taskId } : undefined;
    }
  }

  /**
   * Put a revived run's state into its stream, so a client opening it gets
   * the inspector (current state, memory, parameters) and, for a finished
   * run with no stored log (one from before runs' events were stored), its
   * output. Clients build those panes from events only. The events are
   * `ephemeral`: shown, never stored, so reopening a run adds nothing to its log.
   */
  private replayRestoredState(agent: any, sse: SSEStreamInstrumentation, storedState: string | null | undefined, result: unknown): void {
    try {
      const restoredState = typeof agent.getCurrentState === 'function' ? agent.getCurrentState() : storedState;
      if (restoredState) emitOn(sse, { type: 'state_changed', data: { state: restoredState, restored: true, ephemeral: true } });
      const memory = typeof agent.getWorkflowMemory === 'function' ? agent.getWorkflowMemory() : undefined;
      if (memory && typeof memory.toObject === 'function') {
        emitOn(sse, { type: 'memory_snapshot', data: { memory: memory.toObject(), restored: true, ephemeral: true } });
      }
      const stateParams = typeof agent.getStateParameters === 'function' ? agent.getStateParameters() : undefined;
      if (stateParams && typeof stateParams.entries === 'function') {
        emitOn(sse, { type: 'params_snapshot', data: { params: Object.fromEntries(stateParams.entries()), restored: true, ephemeral: true } });
      }
      if (result !== undefined) emitOn(sse, { type: 'workflow_completed', data: { result, restored: true, ephemeral: true } });
    } catch (err) {
      console.warn('[WorkflowManager] Failed to broadcast post-hydrate snapshots:', err);
    }
  }

  /**
   * Resume an interrupted (or otherwise-paused) workflow: hydrate
   * the in-memory execution if needed, flip the status to 'running',
   * clear the agent's interrupt flag, and kick the run loop again
   * from the persisted state. The run's viewers receive a fresh
   * `workflow_started` event and then the usual progression.
   *
   * False when the row is missing or when status is already
   * 'running' / 'completed' (idempotent guard against double-resume).
   * The status says 'running' only once the runtime is rebuilt, so a resume
   * asked for meanwhile (the restart sweep and a script, say) joins this one:
   * a second loop would queue behind the first and replace its agent, and the
   * run's snapshots would then be taken from the wrong one.
   */
  public async resumeWorkflow(executionId: string): Promise<boolean> {
    return joined(this.resuming, executionId, () => this.startResume(executionId));
  }

  private async startResume(executionId: string): Promise<boolean> {
    // Reuse the live execution when there is one: opening the session
    // hydrated it, and its viewers are subscribed to THAT execution's stream.
    // Hydrating again would mint a new stream nobody listens to.
    const exec = this.executions.get(executionId) ?? (await this.hydrateExecutionFromRow(executionId));
    if (!exec) return false;
    if (exec.status === 'running' || exec.status === 'completed') return false;
    if (exec.mcpReleased && !(await this.rebuildRuntime(exec))) return false;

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
    if (this.sessionStore) {
      this.sessionStore
        .updateWorkflowStatus(executionId, { status: 'running', error: null })
        .catch(err => console.warn('[WorkflowManager] Persist resume failed:', err));
    }

    await this.takeSlot(exec);
    void this.runWorkflowAsync(exec, true);
    return true;
  }

  /**
   * Build a run's runtime again, MCP clients included, on the same stream so
   * its viewers stay subscribed, and carry the agent's state over. False when
   * the rebuild fails; the run keeps the agent it had.
   */
  private async rebuildRuntime(exec: WorkflowExecution): Promise<boolean> {
    try {
      const snapshot = typeof exec.agent?.toJSON === 'function' ? exec.agent.toJSON() : exec.agentSnapshot;
      const runtime = await this.buildRuntime(exec.executionId, exec.workflowConfig, exec.params, exec.connection ?? (await this.defaultConnection()), {
        workflowPath: exec.workflowPath,
        sseInstrumentation: exec.sseInstrumentation,
        logToFile: exec.logToFile === true,
        workspaceScope: exec.workspaceScope,
      });
      if (snapshot) await runtime.agent.fromJSON(snapshot);
      exec.agent = runtime.agent;
      exec.mcpWrapper = runtime.mcpWrapper;
      exec.mcpReleased = false;
      return true;
    } catch (err) {
      console.warn(`[WorkflowManager] Could not rebuild the runtime of ${exec.executionId} to resume it:`, err);
      return false;
    }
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
   * Transcript sink (on by default): appends every instrumentation event of the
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
    this.slots.close();
    for (const [_, execution] of this.executions) {
      execution.sseInstrumentation.closeAll();
    }
    this.executions.clear();
  }
}
