import * as path from 'path';

import { wrapToolForDescriptive } from '@syndatis-agent/core/agents/descriptive-tool';
import type { LLMExecutor } from '@syndatis-agent/core/classes/LLMExecutor';
import type { MCPClientWrapper } from '@syndatis-agent/core/classes/MCPClientWrapper';
import { CompoundInstrumentation, FileInstrumentation } from '@syndatis-agent/core/lib';
import {
  InstrumentationEventType,
  type Instrumentation,
  type InstrumentationEvent,
} from '@syndatis-agent/core/lib/instrumentation';
import { type McpToolSource, runWithMcpTools } from '@syndatis-agent/core/lib/run-mcp-tools';
import { runWithSessionContext } from '@syndatis-agent/core/lib/session-context';
import {
  runWithSubagentHost,
  type CodingAgentProvider,
  type SubagentEvent,
  type SubagentHost,
  type SubagentNotice,
} from '@syndatis-agent/core/lib/subagent-host';
import { runWithToolPermissionGate } from '@syndatis-agent/core/lib/tool-permissions';
import { ToolCallEventCorrelator } from '@syndatis-agent/core/lib/ToolCallEventCorrelator';
import { DirectoryGrants, runWithWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';
import { appendKnowledgeContext, describeKnowledgeScope } from '@syndatis-agent/core/plugins/builtin/knowledge-base/index';
import { SkillContext } from '@syndatis-agent/core/plugins/builtin/knowledge-base/skills-context';
import { appendProjectContext, createProjectNotesPlugin } from '@syndatis-agent/core/plugins/builtin/project-notes/index';
import {
  runWithWorkspaceScope,
  type WorkspaceScope,
} from '@syndatis-agent/core/services';
import { ConnectionService, FileService, inactiveConnectionError } from '@syndatis-agent/core/services';
import { releaseSessionHardware } from '@syndatis-agent/core/services/hardware-queue';
import { appendRules } from '@syndatis-agent/core/services/rules';
import { appendStorageGuidance } from '@syndatis-agent/core/services/storage-guidance';
import { appendTodoProtocol, getTodoHost, runWithTodoRun, todoDigestFor, withTodoDigest, type TodoRun } from '@syndatis-agent/core/services/todo/index';
import type { HumanInputOption } from '@syndatis-agent/session-view';

import type { BufferedEvent } from '../instrumentation/event-log.js';
import type { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';
import { generateChatTitle } from '../services/chat-title.js';
import type { ChatHistoryStore } from '../services/ChatHistoryStore.js';
import { applyExecutionSettings } from '../services/execution-settings.js';
import { nativePermissions } from '../services/NativePermissions.js';
import { resetSessionMessageHops } from '../services/SessionMessagingService.js';
import { storedTimeMs } from '../services/sqlite-time.js';
import { sessionTodoRun, todoWiderListsLine } from '../services/TodoService.js';

import { afterTurn, changeGoal, GOAL_TOOL_NAMES, goalPromptBlock, goalReminder, goalTools, goalUpdatedEvent, withoutStop, type GoalChange } from './chat-goal.js';
import { applyCodingToolProfile, CODING_GUIDANCE, enableParallelToolCalls, PARALLEL_READ_GUIDANCE } from './coding-profile.js';
import { deliveredMessage, deliveryMarks, DeliveryQueue, deliveryRequestOf, REFLECTION_NOTE, sessionMessageNote, type DeliveryRequest, type QueuedMessage } from './delivery-queue.js';
import { EventJournal } from './event-journal.js';
import type { McpConnection } from './mcp-attach.js';
import { type InputAnswer, PendingInput } from './pending-input.js';
import { RepoSkillReviewer } from './repo-skill-review.js';
import { Session, SessionConflictError, type ShutdownOptions } from './Session.js';
import type { ChatGoal, MessageSegment, SessionAttachment, SessionEvent, SessionMessage, SessionSnapshot, SessionStatus } from './types.js';

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/**
 * Runs an external coding agent (Claude Code / Codex) on behalf of a chat's
 * `run_coding_agent` tool and returns its report. Supplied by SessionManager,
 * which owns CodingSession creation; ChatSession fills in its own working
 * directory, scope, event sink and cancel registration.
 */
export type ChatCodingDelegate = (req: {
  provider: CodingAgentProvider;
  instruction: string;
  access: 'read-only' | 'workspace-write';
  title?: string;
  /** Asked for by the tool call: a worktree or another repository. */
  directory?: string;
  /** The chat's own working directory, when it has one. */
  projectDirectory?: string;
  /** As asked for: an id or a short name, resolved by the delegate. */
  model?: string;
  effort?: string;
  /** The existing TODO element (id or exact title) the agent is to carry out. */
  todo?: string;
  guidelinesNote?: SubagentNotice;
  scope?: WorkspaceScope;
  emit: (event: SubagentEvent) => void;
  registerCancel: (cancel: () => void) => () => void;
}) => Promise<{ ok: boolean; report?: string; sessionId?: string; error?: string; model?: string; effort?: string }>;

interface ChatSessionOptions {
  title?: string;
  workspaceContext?: () => Promise<string>;
  savedActivity?: { status?: string; createdAt?: string; updatedAt?: string };
  toolProfile?: 'default' | 'parallel' | 'coding';
  systemPrompt?: string;
  /** See CreateChatSessionParams.descriptiveMode. Undefined means on. */
  descriptiveMode?: boolean;
  /** When provided, messages are persisted to this store. */
  historyStore?: ChatHistoryStore;
  /** Metadata stored on first write so listRecent can surface it. */
  agentConfig?: Record<string, unknown>;
  modelName?: string;
  endpoint?: string;
  /**
   * Absolute project directory this chat operates within. Every executor
   * turn runs inside `runWithWorkingDirectory(this.workingDirectory)` so
   * native file/shell tools resolve relative paths against it. Undefined
   * falls back to the server process cwd.
   */
  workingDirectory?: string;
  /**
   * The project and task this chat is filed under. Published to every turn
   * through `runWithWorkspaceScope`, which is how the knowledge tools know
   * which project's and task's knowledge they may read and write.
   */
  scope?: WorkspaceScope;
  /**
   * Optional MCP client wrapper whose tools were registered on the
   * executor. Owned by the session so `shutdown()` can close it.
   */
  mcpClient?: MCPClientWrapper;
  /** MCP servers attached after creation (mcp_attach), closed with the chat. */
  mcpConnections?: McpConnection[];
  /**
   * Pre-existing messages to seed `this.messages` with. Set when the
   * session is being resumed from `ChatHistoryStore` so the snapshot
   * already reflects the past conversation. When provided, the
   * constructor does NOT push the systemPrompt as the first message
   * (the seed already contains the original system entry, if any).
   */
  seedMessages?: SessionMessage[];
  /**
   * A trailing user message stripped during resume (the assistant turn
   * for it never happened). Surfaced in the snapshot metadata so the UI
   * can pre-fill the composer instead of rendering it as history.
   */
  pendingUserMessage?: string;
  /**
   * Tells the session that a row for this id already exists in the
   * history store, so `persist()` should go straight to the UPDATE
   * path instead of attempting an INSERT-with-agentConfig on the
   * first write. Set when resuming.
   */
  resumed?: boolean;
  /**
   * Called when the session is interrupted (Stop). Used to cancel any
   * attached-workflow tool run in flight — interrupting the chat executor
   * alone doesn't unblock the tool call, which is awaiting the sub-workflow.
   */
  onInterrupt?: (reason?: string) => void;
  /** Persona this chat runs as, when it was started from one. */
  personaId?: string;
  /** Explicit delegation allow-list resolved from the stored persona. */
  allowedSubagents?: string[];
  /**
   * When true, this chat may spawn any configured persona (allow-list is
   * ignored). See CreateChatSessionParams.allowAllSubagents.
   */
  allowAllSubagents?: boolean;
  /** Runs an external coding agent for this chat's run_coding_agent tool. */
  delegateCoding?: ChatCodingDelegate;
  /** The models those agents can run on, for list_coding_models. */
  codingModels?: SubagentHost['codingModels'];
  /**
   * The session that spawned this chat (via workspace_launch). Persisted into
   * agent_config on the first write and surfaced in the snapshot metadata, so
   * the sessions list can nest it under its parent.
   */
  parentSessionId?: string;
  /** Its goal, restored on resume (see chat-goal.ts). */
  goal?: ChatGoal | null;
  /** Called whenever it comes to rest or its goal changes: the GoalDriver decides whether to remind it. */
  onIdle?: (session: ChatSession) => void;
}

/** Auto-title a chat once this many user/assistant/tool-call segments exist. */
const AUTO_TITLE_SEGMENTS = 10;

/**
 * Free-form conversation with an LLM. Wraps a single LLMExecutor and
 * keeps its own message history; streaming tokens will be added once
 * the executor layer exposes a stable streaming hook. For now each
 * sendMessage resolves with a single assistant turn.
 */
export class ChatSession extends Session {
  private readonly workspaceContext?: () => Promise<string>;
  private workspaceContextText = '';
  private readonly executor: LLMExecutor;
  private readonly messages: SessionMessage[] = [];
  private readonly title?: string;
  private readonly historyStore?: ChatHistoryStore;
  private readonly mcpClient?: MCPClientWrapper;
  private readonly mcpConnections: McpConnection[];
  /** This chat's open MCP servers, those attached mid-turn included: a workflow it runs in-process uses them. */
  private readonly mcpTools: McpToolSource = {
    getToolsForServer: (name) => this.mcpClient?.getToolsForServer(name) ?? this.mcpConnections.find((c) => c.server === name)?.tools,
  };
  private workingDirectory?: string;
  /**
   * The folders this chat may move to with fs_cwd without asking: where it
   * started, where the user pointed it, where it was allowed to go. Kept in
   * agent_config.grantedDirectories, so a resumed chat keeps them.
   */
  private readonly directoryGrants: DirectoryGrants;
  /** The session that spawned this chat, when it was launched by another. */
  private readonly parentSessionId?: string;
  /** The project and task this chat is filed under; see ChatSessionOptions.scope. */
  private _scope?: WorkspaceScope;
  private readonly pendingUserMessage?: string;
  private readonly onInterrupt?: (reason?: string) => void;
  private readonly personaId?: string;
  private readonly allowedSubagents: string[];
  /** When true, delegation is unrestricted: any configured persona is spawnable. */
  private readonly allowAllSubagents: boolean;
  /** Runs an external coding agent for run_coding_agent; absent when unsupported. */
  private readonly delegateCoding?: ChatCodingDelegate;
  private readonly codingModels?: SubagentHost['codingModels'];
  /** Whether this chat's tool calls (and its subagents') narrate themselves. */
  private readonly descriptiveMode: boolean;
  /** Cancellers for subagents currently running inside a tool call. */
  private readonly subagentCancels = new Set<() => void>();
  /** Writes this session's events to the store as they happen (absent without a store). */
  private readonly journal?: EventJournal;
  /** The goal set on this (top-level) chat, if any. */
  private _goal: ChatGoal | null = null;
  /** The next turn is a goal reminder (counted by the loop guards). */
  private nextTurnIsReminder = false;
  /** The running turn was stopped (Stop, a dashboard pause): its end is no completion. */
  private turnStopped = false;
  private readonly onIdle?: (session: ChatSession) => void;
  private readonly historyMeta: {
    agentConfig?: Record<string, unknown>;
    modelName?: string;
    endpoint?: string;
    systemPrompt?: string;
  };
  private currentTitle?: string;
  private historyInitialized = false;
  /** Total user/assistant/tool-call segments seen; drives auto-titling. */
  private segmentCount = 0;
  /** Guards the one-shot auto-title so concurrent segments don't re-fire it. */
  private autoTitleStarted = false;
  /** True once the user names the chat by hand — auto-titling then backs off. */
  private titlePinned = false;
  /**
   * Tool calls (with results) observed during the current assistant turn,
   * keyed by tool-call id. Populated by `relayToolEvent` and snapshotted
   * onto the assistant `SessionMessage` in `sendMessage` so the transcript
   * survives a resume. Reset at the start of each turn.
   */
  private turnToolCalls = new Map<string, {
    id?: string;
    name?: string;
    arguments?: unknown;
    result?: unknown;
    error?: unknown;
  }>();
  private readonly toolEvents: ToolCallEventCorrelator;
  /**
   * Ordered thinking/tool segments for the current assistant turn.
   * Reasoning deltas append to (or open) a trailing thinking segment;
   * each tool-call request appends its id to (or opens) a trailing
   * tools segment — preserving the model's think → call → think → call
   * chronology for the transcript. Reset per turn alongside
   * `turnToolCalls`.
   */
  private turnSegments: MessageSegment[] = [];

  private appendTurnThinking(delta: string): void {
    const last = this.turnSegments[this.turnSegments.length - 1];
    if (last && last.kind === 'thinking') last.text += delta;
    else this.turnSegments.push({ kind: 'thinking', text: delta });
  }

  private appendTurnToolId(id: string): void {
    const last = this.turnSegments[this.turnSegments.length - 1];
    if (last && last.kind === 'tools') last.ids.push(id);
    else this.turnSegments.push({ kind: 'tools', ids: [id] });
    this.turnContentAtToolRound = this.turnContent.length;
  }

  /**
   * A model request streaming into this turn failed part-way and is being
   * sent again: forget the text and thinking it streamed since the last tool
   * round (or the turn's start), so the retry does not follow them.
   */
  private dropStreamedAttempt(): void {
    this.turnContent = this.turnContent.slice(0, this.turnContentAtToolRound);
    while (this.turnSegments.length && this.turnSegments[this.turnSegments.length - 1].kind !== 'tools') this.turnSegments.pop();
  }

  private appendTurnText(delta: string): void {
    const last = this.turnSegments[this.turnSegments.length - 1];
    if (last && last.kind === 'text') last.text += delta;
    else this.turnSegments.push({ kind: 'text', text: delta });
  }

  /**
   * Assistant content streamed so far in the CURRENT turn. Accumulated
   * from chunk deltas purely for durability: a turn that dies mid-flight
   * (interrupt, executor error, server restart) persists this partial
   * instead of losing the whole turn.
   */
  private turnContent = '';
  /** Length of `turnContent` when the turn's last tool round was requested. */
  private turnContentAtToolRound = 0;
  /** Wall clock of the last provisional persist (throttle). */
  private lastProvisionalPersist = 0;

  /**
   * Snapshot the in-flight turn as an assistant SessionMessage, or null
   * when the turn hasn't produced anything durable yet.
   */
  private buildPartialAssistant(): SessionMessage | null {
    const turnTools = [...this.turnToolCalls.values()];
    const segments = this.turnSegments.length > 1 ? [...this.turnSegments] : undefined;
    const thinking = this.turnSegments
      .filter((s): s is Extract<MessageSegment, { kind: 'thinking' }> => s.kind === 'thinking')
      .map((s) => s.text)
      .join('');
    if (!this.turnContent && !thinking && turnTools.length === 0) return null;
    return {
      role: 'assistant',
      content: this.turnContent,
      timestamp: new Date().toISOString(),
      ...(thinking ? { thinking } : {}),
      ...(turnTools.length > 0 ? { toolCalls: turnTools } : {}),
      ...(segments ? { segments } : {}),
    };
  }

  /**
   * Persist the transcript INCLUDING a provisional snapshot of the
   * in-flight assistant turn. Throttled (unless forced) so token streams
   * don't hammer the store; tool results force a checkpoint since each
   * one is meaningful progress.
   */
  private maybePersistProvisional(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastProvisionalPersist < 3000) return;
    this.lastProvisionalPersist = now;
    const partial = this.buildPartialAssistant();
    if (partial) void this.persist(partial);
  }

  constructor(
    id: string,
    executor: LLMExecutor,
    sseInstrumentation: SSEStreamInstrumentation,
    options: ChatSessionOptions = {},
  ) {
    super(id, 'chat', sseInstrumentation);
    const saved = options.savedActivity;
    const created = storedTimeMs(saved?.createdAt);
    const updated = storedTimeMs(saved?.updatedAt);
    if (created) this.createdAt.setTime(created);
    if (updated) this._updatedAt = new Date(updated);
    if (saved?.status && ['idle', 'completed', 'error', 'interrupted'].includes(saved.status)) this._status = saved.status as SessionStatus;
    this.workspaceContext = options.workspaceContext;
    this.toolEvents = new ToolCallEventCorrelator(`chat:${id}`);
    this.executor = executor;
    executor.onSteerDelivered = (ids) => this.steersDelivered(ids);
    this.title = options.title;
    this.currentTitle = options.title;
    // A title the chat starts with (typed at creation, or stored and resumed) is
    // never replaced by the automatic one, which runs once per loaded session.
    this.titlePinned = !!options.title?.trim();
    this.historyStore = options.historyStore;
    // Events go to the store as they happen; memory keeps a recent tail.
    if (this.historyStore) {
      this.journal = new EventJournal(this.historyStore, id, sseInstrumentation);
      sseInstrumentation.attachJournal(this.journal);
    }
    this.mcpClient = options.mcpClient;
    this.mcpConnections = options.mcpConnections ?? [];
    this.onIdle = options.onIdle;
    this._goal = options.goal ?? null;
    this.syncGoalTools();
    this.workingDirectory = options.workingDirectory;
    const granted = options.agentConfig?.grantedDirectories;
    this.directoryGrants = new DirectoryGrants(
      [...(Array.isArray(granted) ? granted.filter((dir): dir is string => typeof dir === 'string') : []), options.workingDirectory],
      (_dir, all) => this.keepGrants(all),
    );
    this.syncHistoryArchive();
    this.parentSessionId = options.parentSessionId;
    this._scope = options.scope;
    this.pendingUserMessage = options.pendingUserMessage;
    this.onInterrupt = options.onInterrupt;
    this.personaId = options.personaId;
    this.allowedSubagents = [...(options.allowedSubagents ?? [])];
    this.allowAllSubagents = options.allowAllSubagents === true;
    this.delegateCoding = options.delegateCoding;
    this.codingModels = options.codingModels;
    this.descriptiveMode = options.descriptiveMode !== false;
    this.syncNotesTools();
    if (options.toolProfile === 'coding' || options.toolProfile === 'parallel') enableParallelToolCalls(this.executor);
    if (options.toolProfile === 'coding') {
      applyCodingToolProfile(this.executor, options.workingDirectory, (tool) =>
        this.descriptiveMode ? wrapToolForDescriptive(tool) : tool);
    }
    this.historyMeta = {
      agentConfig: options.agentConfig,
      modelName: options.modelName,
      endpoint: options.endpoint,
      systemPrompt: options.systemPrompt,
    };

    if (options.systemPrompt) {
      this.executor.setSystemPrompt(options.systemPrompt);
    }
    if (options.toolProfile === 'coding') {
      this.executor.setSystemPrompt(`${this.executor.getSystemPrompt() ?? ''}\n\n${CODING_GUIDANCE}`);
    } else if (options.toolProfile === 'parallel') {
      this.executor.setSystemPrompt(`${this.executor.getSystemPrompt() ?? ''} ${PARALLEL_READ_GUIDANCE}`);
    }
    // Snapshot the executor's BASE prompt (configured or built-in default)
    // so per-turn project-context injection can compose against it without
    // stacking.
    try {
      this.baseSystemPrompt = this.executor.getSystemPrompt();
    } catch {
      this.baseSystemPrompt = options.systemPrompt ?? null;
    }
    if (options.seedMessages && options.seedMessages.length > 0) {
      this.messages.push(...options.seedMessages);
    } else if (options.systemPrompt) {
      this.messages.push({
        role: 'system',
        content: options.systemPrompt,
        timestamp: new Date().toISOString(),
      });
    }
    if (options.resumed) {
      this.historyInitialized = true;
    }

    // Hook the executor's instrumentation to translate
    // ToolCallRequested / ToolCallFinished into the unified SSE
    // taxonomy (`tool_call` / `tool_result`) the session-view reducer
    // already understands. Other instrumentation events are dropped
    // here on purpose — chat sessions only surface tool activity to
    // the client.
    const bridge: Instrumentation = {
      emit: (event: InstrumentationEvent) => this.relayToolEvent(event),
    };
    // Also append the full event stream (prompts, completions, tool
    // calls/results) to ~/.synagent/logs/<sessionId>/transcript.jsonl so a
    // stuck or misbehaving chat can be diagnosed after the fact — the same
    // per-run transcript workflows get. Streaming token deltas are excluded
    // (they bypass the Instrumentation interface by design).
    let sink: Instrumentation | undefined;
    try {
      sink = new FileInstrumentation(
        path.join(FileService.getSynagentDir(), 'logs', id),
        'transcript.jsonl',
      );
    } catch (err) {
      console.warn(`[ChatSession ${id}] transcript logging disabled:`, err);
    }
    this.executor.setInstrumentation(
      sink ? new CompoundInstrumentation([bridge, sink]) : bridge,
    );
    // Same sink on the session, so the transcript also captures everything
    // that only reaches us through `emit` — every subagent and sub-workflow
    // event. The executor's instrumentation sees the top-level agent alone,
    // so without this a delegated run leaves no trace in the text log beyond
    // the parent's single tool call.
    this.setTranscriptSink(sink);
  }

  private relayToolEvent(event: InstrumentationEvent): void {
    if (event.type === InstrumentationEventType.ToolCallRequested) {
      const tc: any = event.data ?? {};
      const nested: any = tc.toolCall ?? {};
      const name = tc.name ?? tc.toolName ?? nested.name ?? 'tool';
      const rawId = optionalString(tc.id ?? tc.toolCallId ?? nested.id);
      const id = this.toolEvents.request(rawId, String(name), event.emitter);
      const args = tc.arguments ?? tc.args ?? tc.params ?? nested.arguments;
      this.turnToolCalls.set(id, { id, name, arguments: args });
      this.appendTurnToolId(id);
      this.countSegment();
      this.emit({ type: 'tool_call', data: { id, name, arguments: args } });
      return;
    }
    if (event.type === InstrumentationEventType.ToolCallFinished) {
      const d: any = event.data ?? {};
      const tc: any = d.toolCall ?? {};
      const name = tc.name ?? tc.toolName ?? d.name ?? d.toolName ?? 'tool';
      const rawId = optionalString(tc.id ?? d.id ?? d.toolCallId);
      const id = this.toolEvents.result(rawId, String(name), event.emitter);
      const prev = this.turnToolCalls.get(id) ?? { id, name };
      this.turnToolCalls.set(id, { ...prev, id, name, result: d.result, error: d.error });
      this.emit({ type: 'tool_result', data: { id, name, result: d.result, error: d.error, ...(d.metadata ? { metadata: d.metadata } : {}) } });
      // Every completed tool call is meaningful progress — checkpoint the
      // in-flight turn unconditionally, so its results survive the turn dying later.
      this.maybePersistProvisional(true);
      return;
    }
    // Forward LLM-lifecycle events as `progress` so the UI shows where
    // we are in the loop (post-tool the executor re-queries the model;
    // without these the user has no idea whether the second round is
    // running, hanging, or silently failed). The session-view reducer
    // already handles `progress` events as info-log entries.
    if (event.type === InstrumentationEventType.PromptExecutionStarted) {
      const d: any = event.data ?? {};
      this.emit({
        type: 'progress',
        data: { message: 'LLM call started', streaming: !!d.streaming },
      });
      return;
    }
    if (event.type === InstrumentationEventType.PromptExecutionFinished) {
      const d: any = event.data ?? {};
      if (d.error) {
        const errMsg = d.error instanceof Error ? d.error.message : String(d.error);
        console.warn(`[ChatSession ${this.id}] PromptExecutionFinished with error:`, errMsg);
        this.emit({ type: 'progress', data: { message: `LLM call errored: ${errMsg}` } });
      } else {
        this.emit({ type: 'progress', data: { message: 'LLM call finished' } });
      }
      return;
    }
    if (event.type === InstrumentationEventType.PromptExecutionError) {
      // A failed or retried turn: a provider retry, an empty completion being
      // re-run, a stalled stream. Mirrored as the transcript's own
      // execution-error event, the same one ChatWorkflowRunner uses, so it
      // lands as a notice in the flow. It used to go out as a `progress`
      // line, which no transcript renders — a dead provider was retried for
      // half an hour with nothing on screen.
      const d: any = event.data;
      const errMsg = typeof d === 'string' ? d : d?.error ?? d?.message ?? JSON.stringify(d);
      console.warn(`[ChatSession ${this.id}] PromptExecutionError:`, errMsg);
      this.emit({ type: 'prompt_execution_error', data: { error: String(errMsg) } });
      return;
    }
    // Context-usage badge: BaseLLMExecutor emits TokenUsageUpdated after
    // every response in exactly the shape the desktop reducer's
    // `token_usage_updated` case consumes — pass it through verbatim.
    if (event.type === InstrumentationEventType.TokenUsageUpdated) {
      this.emit({ type: 'token_usage_updated', data: event.data });
      return;
    }
    // Compaction visibility: without this the transcript silently loses
    // detail and the user has no idea why (or that a 400-overflow retry
    // is in progress rather than a hang). Structured event: the client
    // renders it as a persistent marker row IN the chat transcript (and
    // an exec-log line), covering every trigger — the toolbar button,
    // the 75% preflight, and the overflow retry.
    if (event.type === InstrumentationEventType.ContextCondensed) {
      const d: any = event.data ?? {};
      this.emit({
        type: 'context_compacted',
        data: {
          originalTokens: d.originalTokens ?? null,
          condensedTokens: d.condensedTokens ?? null,
          strategy: d.strategy ?? 'auto',
        },
      });
      return;
    }
    // The executor saved a long tool result to a file, or stepped in on the
    // agent's behalf (a loop guard, the round limit). Both change what the
    // agent sees, so they are shown like a stall: the client renders a notice.
    if (event.type === InstrumentationEventType.ToolResponseTruncated) {
      const d: any = event.data ?? {};
      this.emit({
        type: 'tool_response_truncated',
        data: { toolName: d.toolName, originalLength: d.originalLength, truncatedLength: d.truncatedLength, persistedTo: d.persistedTo },
      });
      return;
    }
    if (event.type === InstrumentationEventType.ExecutorNotice) {
      const d: any = event.data ?? {};
      this.emit({ type: 'executor_notice', data: { kind: d.kind, message: d.message } });
      return;
    }
    // Streaming liveness heartbeat (~every 30s mid-generation): lets the
    // user tell a long-running generation apart from a hung request.
    if (event.type === InstrumentationEventType.StreamingProgress) {
      const d: any = event.data ?? {};
      const secs = Math.round((d.elapsedMs ?? 0) / 1000);
      const chars = (d.contentChars ?? 0) + (d.thinkingChars ?? 0);
      this.emit({
        type: 'progress',
        data: { message: `LLM still generating… ${chars} chars after ${secs}s` },
      });
      return;
    }
  }

  /**
   * Serializes persists: provisional mid-turn checkpoints and the final
   * turn write must not interleave (each write replaces the whole
   * message array, so out-of-order completion could clobber the final
   * state with a stale provisional).
   */
  private persistChain: Promise<void> = Promise.resolve();

  /**
   * Persist the transcript. When `provisional` is supplied it is
   * appended AFTER the committed messages — a snapshot of the in-flight
   * assistant turn — without being added to `this.messages` (the next
   * checkpoint or the final write supersedes it).
   */
  private persist(provisional?: SessionMessage, strict = false): Promise<void> {
    const next = this.persistChain.then(() => this.doPersist(provisional, strict));
    this.persistChain = next.catch(() => {});
    return next;
  }

  /**
   * `strict`: a failed write throws rather than being logged, for a save the
   * caller acts on (an idle unload drops the session only once it is saved).
   * Checkpoints during a turn stay lenient.
   */
  private async doPersist(provisional?: SessionMessage, strict = false): Promise<void> {
    if (!this.historyStore) return;
    const messages = provisional ? [...this.messages, provisional] : this.messages;
    // The events are stored as they happen (EventJournal); a save makes
    // sure the ones still pending are written with the messages. Execution
    // errors are shown live but never stored: they are a property of THAT
    // run, not of the conversation (isEphemeralEvent).
    if (strict) await this.journal?.flush();
    else await this.journal?.flush().catch(() => {});
    // The executor's own history, as it stands AFTER any compaction this
    // turn. `messages` above is the display transcript and never shrinks —
    // resuming from it would discard every compaction the session has done
    // and bring a long chat back at its full uncompacted size.
    // Left `undefined` when the executor has nothing yet (the provisional
    // write for a user turn lands before the executor sees it). The store
    // treats that as "no opinion" and keeps whatever is already stored,
    // rather than clobbering a good compacted history with an empty array.
    const live = this.executor.getMessages();
    const executorMessages =
      live.length > 0
        ? (live as unknown as Array<Record<string, unknown>>)
        : undefined;

    try {
      if (!this.historyInitialized) {
        await this.historyStore.write({
          sessionId: this.id,
          activityStatus: this.status,
          modelName: this.historyMeta.modelName,
          endpoint: this.historyMeta.endpoint,
          systemPrompt: this.historyMeta.systemPrompt,
          title: this.currentTitle,
          agentConfig: this.historyMeta.agentConfig ?? {},
          messages: messages as unknown as Array<Record<string, unknown>>,
          executorMessages,
          projectId: this._scope?.projectId,
          taskId: this._scope?.taskId,
          parentSessionId: this.parentSessionId,
        });
        this.historyInitialized = true;
      } else {
        await this.historyStore.write({
          sessionId: this.id,
          activityStatus: this.status,
          messages: messages as unknown as Array<Record<string, unknown>>,
          executorMessages,
        });
      }
    } catch (err) {
      if (strict) throw err;
      console.warn(`[ChatSession ${this.id}] history persist failed:`, err);
    }
  }

  /**
   * Update the live session's title. Persisted via setTitle() on the
   * history store so the change is durable without rewriting the
   * full message history.
   */
  async setTitle(title: string): Promise<void> {
    // A hand-set title pins the name, so the automatic titler leaves it alone.
    this.titlePinned = true;
    await this.applyTitle(title);
  }

  /** Set the current title and persist it, without pinning it. */
  private async applyTitle(title: string): Promise<void> {
    this.currentTitle = title;
    // Push the new name onto the stream so an open chat and the sessions list
    // update live, instead of only after a manual refresh or reopen.
    this.emit({ type: 'title_updated', data: { title } });
    if (this.historyStore) {
      try {
        await this.historyStore.setTitle(this.id, title);
      } catch (err) {
        console.warn(`[ChatSession ${this.id}] setTitle persist failed:`, err);
      }
    }
  }

  /**
   * Count one produced segment — a user message, an assistant message, or a
   * tool call — and, once the session has enough to summarise, kick off a
   * one-time automatic title on the session's own connection. The generated
   * name shows up in the sessions list on its next refresh.
   */
  private countSegment(): void {
    this.segmentCount += 1;
    if (this.segmentCount >= AUTO_TITLE_SEGMENTS) void this.maybeAutoTitle();
  }

  private async maybeAutoTitle(): Promise<void> {
    if (this.autoTitleStarted || this.titlePinned) return;
    this.autoTitleStarted = true;
    try {
      const title = await generateChatTitle(
        this.getConnectionId(),
        this.getMessages() as unknown as Array<Record<string, unknown>>,
      );
      // Bail if the user named it by hand while we were generating.
      if (title && !this.titlePinned) await this.applyTitle(title);
    } catch (err) {
      console.warn(`[ChatSession ${this.id}] auto-title failed:`, err);
    }
  }

  /**
   * Emit an out-of-band event on this session's SSE stream. Used by the
   * ChatWorkflowRunner to mirror a sub-workflow's progress (`subworkflow_*`
   * events) into the chat while a workflow tool is running.
   */
  pushEvent(event: SessionEvent): void {
    this.emit(event);
  }

  /**
   * Host handed to the `subagents` plugin for the duration of a turn.
   *
   * A native plugin tool gets only its params, so this is how `run_subagent`
   * reaches the session: to stream the child's progress out as `subagent_*`
   * events, and to register a canceller, since interrupting this session's
   * executor does not unblock a tool call that is awaiting a child agent.
   */
  private subagentHost(): SubagentHost {
    const emit = (event: SubagentEvent) => {
        try {
          this.emit({ type: `subagent_${event.kind}`, data: event });
          // A delegated assignment can run for tens of minutes inside a SINGLE
          // parent tool call, and the parent's own `ToolCallFinished` — the
          // only other checkpoint — does not fire until the child is done. So
          // without this, a long subagent run existed nowhere but the SSE
          // replay buffer, and a restart mid-run lost every minute of it.
          //
          // Only the child's BOUNDARIES checkpoint, not its every event. Each
          // write re-encodes the whole message list plus the whole event log,
          // which the child is itself growing — so persisting per event made
          // the cost quadratic in a long run while writing a byte-identical
          // partial assistant every time (a subagent's events never touch
          // `turnContent`/`turnToolCalls`). Boundaries carry the information;
          // the events in between do not.
          if (event.kind === 'started' || event.kind === 'finished' || event.kind === 'transition') {
            // Start/end are one-shot run boundaries and must survive even when
            // a token checkpoint just consumed the throttle window. Repeated
            // transition events remain throttled to bound full-log rewrites.
            this.maybePersistProvisional(event.kind === 'started' || event.kind === 'finished');
          } else if (
            event.kind === 'tool_result' ||
            event.kind === 'message' ||
            event.kind === 'progress'
          ) {
            // Bound crash loss during a long direct subagent run without
            // rewriting the full event log for every tool call.
            this.maybePersistProvisional();
          }
        } catch {
          /* a broken SSE client must not fail the subagent */
        }
    };
    const registerCancel = (cancel: () => void) => {
      this.subagentCancels.add(cancel);
      // A stop that arrived while this subagent was still starting has already
      // walked the set: without this the child would run with nobody watching.
      if (this.turnStopped) {
        try {
          cancel();
        } catch {
          /* best-effort */
        }
      }
      return () => this.subagentCancels.delete(cancel);
    };
    const delegateCoding = this.delegateCoding;
    return {
      emit,
      // Keeps this agent out of its own catalogue, so an orchestrator
      // cannot delegate a task straight back to itself.
      selfPersonaId: this.personaId,
      // Fail closed. Loading the plugin in a custom chat is not enough to
      // grant access to every configured persona; the host persona must name
      // the delegation targets explicitly. The exception is a chat that opted
      // into `allowAllSubagents` (a general/scoped orchestrator chat): undefined
      // means "any persona", and stays fresh as personas are added.
      allowed: this.allowAllSubagents ? undefined : this.allowedSubagents,
      // Children narrate the way this chat does.
      descriptiveMode: this.descriptiveMode,
      registerCancel,
      // This chat's own model, asked on the side which guidelines fit a delegation.
      ...(this.executor.requestOneShot
        ? { askModel: this.executor.requestOneShot.bind(this.executor) }
        : {}),
      // Delegate to an external coding agent (Claude Code / Codex). Absent when
      // the session has no delegate. childHost passes it down, so subagents at
      // any depth can start one too (a coding agent is a leaf: no recursion).
      runCodingAgent: delegateCoding
        ? (req) =>
            delegateCoding({
              provider: req.provider,
              instruction: req.instruction,
              access: req.access ?? 'read-only',
              title: req.title,
              directory: req.directory,
              projectDirectory: this.workingDirectory,
              model: req.model,
              effort: req.effort,
              todo: req.todo,
              guidelinesNote: req.guidelinesNote,
              scope: this._scope,
              emit,
              registerCancel,
            })
        : undefined,
      codingModels: delegateCoding ? this.codingModels : undefined,
    };
  }

  getMessages(): SessionMessage[] {
    return this.messages;
  }

  /** Change the model or effort; `null` goes back to the connection's own. */
  async setExecutionSettings(settings: { model?: string | null; effort?: string | null }): Promise<void> {
    const config = this.historyMeta.agentConfig ?? {};
    const provider = String(config.provider ?? '');
    const named = { ...(settings.model ? { model: settings.model } : {}), ...(settings.effort ? { effort: settings.effort } : {}) };
    const connection = settings.model === null || settings.effort === null
      ? await ConnectionService.getConnection(this.getConnectionId() ?? '').catch(() => null) : null;
    applyExecutionSettings(this.executor, provider, named);
    Object.assign(config, named);
    if (settings.model === null) {
      delete config.model;
      if (connection?.model) this.executor.setModel(connection.model);
      this.historyMeta.modelName = connection?.model ?? this.historyMeta.modelName;
    }
    if (settings.effort === null) {
      delete config.effort;
      // The executor goes back to what the connection itself asks for (none clears the parameter).
      if (connection?.reasoningEffort) applyExecutionSettings(this.executor, provider, { effort: connection.reasoningEffort });
      else this.executor.setParams({ reasoning_effort: undefined });
    }
    this.historyMeta.agentConfig = config;
    if (settings.model) this.historyMeta.modelName = settings.model;
    await this.flush();
    await this.historyStore?.setExecutionSettings(this.id, settings);
  }

  getConnectionId(): string | undefined {
    const cfg = this.historyMeta.agentConfig;
    return cfg && typeof cfg.connectionId === 'string' ? cfg.connectionId : undefined;
  }

  /** How long {@link shutdown} waits for a turn it has just stopped. */
  static CLOSE_SETTLE_MS = 15_000;

  /** Wait up to `ms` for the turn in flight, if any, to finish unwinding (and be saved); true when it did. */
  async settled(ms: number): Promise<boolean> {
    const turn = this.activeTurn;
    if (!turn) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([
      turn.then(() => true, () => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
    if (timer) clearTimeout(timer);
    return done;
  }

  /**
   * The in-flight turn's promise. Tracked so a message sent after an
   * interrupt can wait for the interrupted turn to finish unwinding
   * (the executor's interrupt flag must stay set while it drains its
   * tool loop) before clearing the flag for the new turn.
   */
  private activeTurn: Promise<void> | null = null;

  async sendMessage(content: string, attachments?: SessionAttachment[], options?: Record<string, unknown>): Promise<void> {
    if (this.closed) throw new SessionConflictError('This session is closed.');
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    if ((!content || typeof content !== 'string' || !content.trim()) && !hasAttachments) {
      throw new Error('Message content must be a non-empty string, or carry an attachment.');
    }
    const request = deliveryRequestOf(options);
    // The user (or a reflection chat) is speaking: whatever chain of
    // session-to-session messages reached this chat before is over.
    if (request?.from !== 'session') resetSessionMessageHops(this.id);
    const busy = this._status === 'running' || this._status === 'waiting-input';
    // A busy chat takes a message to queue or steer; an idle one with messages
    // still waiting queues it behind them, so they go in the order sent.
    if (busy || this.deliveries.nextQueued()) {
      if (busy && !request) throw new Error('Chat session is already processing a message.');
      this.acceptWhileBusy(content, hasAttachments ? attachments : undefined, request ?? { mode: 'queue' });
      return;
    }
    return this.startTurn(content, attachments, request?.from === 'reflection'
      ? { from: 'reflection' }
      : request?.from === 'session'
        ? { from: 'session', fromSessionId: request.fromSessionId, hops: request.hops }
        : undefined);
  }

  /** Messages sent while a turn ran, not delivered yet. */
  private readonly deliveries = new DeliveryQueue((event) => this.emit(event));
  private draining = false;

  override acceptsWhileBusy(): boolean { return true; }
  override queuedMessages(): QueuedMessage[] { return this.deliveries.list(); }

  override cancelQueued(id: string): boolean {
    // A steer still waiting for a tool result is taken back from the executor too.
    const steers = this.executor.takePendingSteers?.() ?? [];
    for (const steer of steers) if (steer.id !== id) this.executor.steer?.(steer);
    return this.deliveries.remove(id, 'cancelled');
  }

  override replayState(): Record<string, unknown> {
    return {
      status: this.status, queued: this.deliveries.list(),
      ...(this.parentSessionId ? {} : { goal: this._goal }),
    };
  }

  /**
   * Hold a message sent while the chat is busy. A steer goes to the executor,
   * which appends it to the next tool result; files cannot ride a tool
   * result, so a message carrying them is queued instead.
   */
  private acceptWhileBusy(content: string, attachments: SessionAttachment[] | undefined, request: DeliveryRequest): void {
    const mode = request.mode === 'steer' && !attachments && this.executor.steer ? 'steer' : 'queue';
    const item = this.deliveries.add(content, mode, {
      from: request.from, fromSessionId: request.fromSessionId, hops: request.hops, files: attachments,
    });
    if (mode === 'steer') {
      this.executor.steer!({
        id: item.id, text: content,
        ...(request.from ? { from: request.from } : {}),
        ...(request.from === 'session' && request.fromSessionId ? { fromSessionId: request.fromSessionId } : {}),
      });
    }
    this.scheduleDrain();
  }

  /** Steered messages a tool result carried: they enter the transcript where the agent read them. */
  private steersDelivered(ids: string[]): void {
    for (const id of ids) {
      const item = this.deliveries.take(id);
      if (!item) continue;
      const message = deliveredMessage(item, 'steer');
      this.messages.push({ role: 'user', content: item.content, timestamp: String(message.timestamp) });
      this.emit({ type: 'message_user', data: message });
    }
  }

  /** Once the chat is at rest, the oldest queued message starts the next turn. */
  private scheduleDrain(): void {
    if (this.draining) return;
    this.draining = true;
    setImmediate(() => {
      this.draining = false;
      if (this._status === 'running' || this._status === 'waiting-input' || this.activeTurn) return;
      const item = this.deliveries.nextQueued();
      if (!item) return;
      this.deliveries.take(item.id);
      void this.startTurn(item.content, item.files, deliveredMessage(item)).catch((err) => {
        console.warn(`[ChatSession ${this.id}] queued message failed:`, err);
      });
    });
  }

  /** After a turn: steers it ended before carrying wait for the next turn, and the queue moves on. */
  private afterTurnSettled(): void {
    for (const steer of this.executor.takePendingSteers?.() ?? []) this.deliveries.setMode(steer.id, 'queue');
    this.scheduleDrain();
  }

  private async startTurn(content: string, attachments?: SessionAttachment[], delivered?: Record<string, unknown>): Promise<void> {
    // An interrupt (Stop) leaves the executor's interrupt flag SET so the
    // aborted turn's tool loop drains with [INTERRUPTED] sentinels — but it
    // must not outlive that turn: checkInterruptionAtStart() would then
    // reject every future message ("Execution interrupted by user") and the
    // chat would be dead. Wait for the old turn to settle, then clear.
    if (this.activeTurn) {
      await this.activeTurn.catch(() => {});
    }
    try {
      this.executor.clearInterrupt();
    } catch {
      // Some executors may not implement clearInterrupt cleanly; swallow.
    }

    const turn = this.runTurn(content, attachments, delivered);
    this.activeTurn = turn;
    try {
      await turn;
    } finally {
      if (this.activeTurn === turn) this.activeTurn = null;
      this.afterTurnSettled();
    }
  }

  private async runTurn(content: string, attachments?: SessionAttachment[], delivered?: Record<string, unknown>): Promise<void> {
    const reminder = this.nextTurnIsReminder;
    this.nextTurnIsReminder = false;
    this.turnStopped = false;
    // A new turn lifts the hold a stop put on the goal's reminders.
    if (this._goal?.stoppedAt) await this.applyGoal(withoutStop(this._goal), 'system', { quiet: true, notify: false });
    // Split the wire attachments by kind: images ride the executor's vision
    // path, audio its audio path; anything else is ignored here.
    const images = (attachments ?? []).filter((a) => a.mimeType.startsWith('image/'));
    const audio = (attachments ?? []).filter((a) => a.mimeType.startsWith('audio/'));
    const userMsg: SessionMessage = {
      role: 'user',
      content,
      timestamp: new Date().toISOString(),
      ...(images.length > 0 ? { images } : {}),
      ...(audio.length > 0 ? { audio } : {}),
    };
    this.messages.push(userMsg);
    this.countSegment();
    // A message from the queue says so, and which it was, so clients take it off their list.
    this.emit({ type: 'message_user', data: { ...userMsg, ...deliveryMarks(delivered) } });
    this.touch('running');
    // Persist as soon as the user speaks so the chat shows up in Recent
    // Chats immediately — before the (possibly long) assistant turn, and so
    // it survives even if that turn is interrupted or the server restarts.
    await this.persist();
    // Fresh tool-call + segment + content buffers for this turn;
    // relayToolEvent and the chunk handler fill them.
    this.turnToolCalls = new Map();
    this.toolEvents.reset();
    this.turnSegments = [];
    this.turnContent = '';
    this.turnContentAtToolRound = 0;
    this.lastProvisionalPersist = 0;

    // Persistent project context (notes + AGENTS.md) rides the SYSTEM prompt,
    // so it survives every context condensation by construction (condensation
    // only touches the message history). Refreshed per turn to pick up edits
    // made by tools, sub-workflows, or the user directly on disk.
    if (this.workspaceContext) {
      try { this.workspaceContextText = await this.workspaceContext(); }
      catch { this.workspaceContextText = 'Workspace status is unavailable; use workspace_overview to retry.'; }
    }
    // Skills the repository carries that the user has not decided on are put
    // to them first; a goal reminder has nobody to ask.
    if (!reminder) {
      await this.repoSkillReview.review(this.workingDirectory, (prompt, options) => this.question.ask(prompt, options),
        (message, level = 'info') => this.emit({ type: 'notice', data: { level, message } }), `chat:${this.id}`);
    }
    await this.skills.prepare(content, { visibleTo: this._scope, workingDirectory: this.workingDirectory, sessionId: this.id,
      notice: (message) => this.emit({ type: 'executor_notice', data: { kind: 'skill_applied', message } }),
    });
    this.refreshProjectContextInSystemPrompt();

    // Proactive compaction: workflows get this from StateMachineAgent's
    // preflight, but chats call the executor directly — without it a long
    // chat only ever discovers the window when the provider 400s. The
    // reactive compact-and-retry inside the executor still backstops
    // overshoot (and providers with no configured contextSize).
    // A chat on a connection the user deactivated is still opened, so it can
    // be moved elsewhere; its turns refuse rather than call a model that has
    // run out of credit. Checked before the compaction, which calls it too.
    const inactive = await inactiveConnectionError(this.getConnectionId());
    if (!inactive) await this.maybeCompactBeforeSend(content);

    // Who this chat is for the TODO, and what its list holds now. The digest
    // goes to the model with this input, after any compaction, so a resumed
    // or compacted chat reads the list as it is; the transcript keeps the
    // user's own words. It is never part of the system prompt, which stays
    // the same from turn to turn.
    const todoRun = this.todoRun();
    // A reflection chat's nudge and another session's message say where they
    // came from; the transcript keeps the text as sent.
    const said = delivered?.from === 'reflection' ? `${REFLECTION_NOTE}\n${content}`
      : delivered?.from === 'session' && delivered.fromSessionId ? `${sessionMessageNote(String(delivered.fromSessionId))}\n${content}`
        : content;
    const input = withTodoDigest(said, await todoDigestFor(todoRun));

    try {
      if (inactive) throw inactive;
      // Streaming chat: the executor invokes our chunk handler for every
      // delta and resolves once the turn (including any auto-performed
      // tool calls) is complete. We forward each non-empty content delta
      // as a `token` SSE event; the session-view reducer accretes them
      // into a streaming assistant bubble. The final message_assistant
      // emission below finalises that bubble (replacing its content with
      // the full server-side text and clearing the streaming flag).
      const response = await runWithMcpTools([this.mcpTools], () => runWithSessionContext({ sessionId: this.id, kind: 'chat' }, () => runWithWorkspaceScope(this._scope, () => runWithWorkingDirectory(this.workingDirectory, () =>
        runWithTodoRun(todoRun, () => runWithSubagentHost(this.subagentHost(), () =>
        this.withPermissionInputs(() => runWithToolPermissionGate((call, tool, signal) => nativePermissions.authorize({ ...call, description: tool.description }, {
          id: this.id, title: this.currentTitle ?? this.title ?? 'Native chat',
          userMessages: () => this.messages.filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : ''),
          notice: message => this.emit({ type: 'executor_notice', data: { kind: 'permissions', message } }),
          waiting: waiting => this.permissionWaiting(waiting),
        }, signal), () => this.executor.executeStreaming(input, (chunk) => {
          if (chunk.reset) {
            // Live only (ephemeral): the stored turn is rebuilt from the retry.
            this.dropStreamedAttempt();
            this.emit({ type: 'stream_reset', data: { ephemeral: true } });
            return;
          }
          if (chunk.reasoning_delta) {
            this.appendTurnThinking(chunk.reasoning_delta);
            this.emit({ type: 'reasoning_token', data: { delta: chunk.reasoning_delta } });
          }
          if (chunk.delta) {
            this.turnContent += chunk.delta;
            this.appendTurnText(chunk.delta);
            this.emit({ type: 'token', data: { delta: chunk.delta } });
          }
          // Durability checkpoint (throttled): a mid-turn crash restores
          // everything streamed up to the last checkpoint.
          this.maybePersistProvisional();
        },
        images.length > 0 || audio.length > 0
          ? { ...(images.length > 0 ? { images } : {}), ...(audio.length > 0 ? { audio } : {}) }
          : undefined))),
        )),
        // fs_cwd moves the chat, not only the rest of this turn.
        { grants: this.directoryGrants, onChange: (dir) => this.moveTo(dir) },
      ))));
      const turnTools = [...this.turnToolCalls.values()];
      // Persist ordered segments only when they add information over the
      // flat view — i.e. the turn actually interleaved (>1 segment). A
      // plain thinking-then-answer turn stays on the legacy fields.
      const segments = this.turnSegments.length > 1 ? this.turnSegments : undefined;
      const assistantMsg: SessionMessage = {
        role: 'assistant',
        content: response.content ?? '',
        timestamp: new Date().toISOString(),
        ...(response.thinking ? { thinking: response.thinking } : {}),
        ...(turnTools.length > 0 ? { toolCalls: turnTools } : {}),
        ...(segments ? { segments } : {}),
      };
      this.messages.push(assistantMsg);
      this.countSegment();
      this.emit({
        type: 'message_assistant',
        data: {
          content: assistantMsg.content,
          thinking: response.thinking,
          tool_calls: response.tool_calls,
        },
      });
      this.touch('idle');
      await this.persist();
      this.emit({ type: 'done', data: { status: this._status, ...(this.turnStopped ? { stopped: true } : {}) } });
      await this.goalAfterTurn({ reminder, failed: false, toolCalls: turnTools.length });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // COMMIT the partial turn before reporting the failure: whatever
      // streamed / whichever tools completed is real work the user saw
      // live — an interrupt or executor error must not erase it from the
      // restored transcript (and the next turn's executor context).
      const partial = this.buildPartialAssistant();
      if (partial) {
        this.messages.push(partial);
        await this.persist();
      }
      this.touch('error');
      this.emit({ type: 'error', data: { error: message } });
      // Stored where the ephemeral `error` is not: without it the saved log of
      // a failed or stopped turn ends mid-turn, and the next resume (an idle
      // unload, a connection move) reports a server restart that never happened.
      this.emit({ type: 'turn_ended', data: { status: this._status, ...(this.turnStopped ? { stopped: true } : {}) } });
      await this.goalAfterTurn({ reminder, failed: true, toolCalls: this.turnToolCalls.size, error: message });
      throw err;
    } finally {
      // A grant does not outlive the turn that took it (subagents included:
      // they run inside it, under this session's id).
      releaseSessionHardware(this.id);
    }
  }

  /** The executor's system prompt WITHOUT the injected project-context block. */
  private baseSystemPrompt: string | null = null;
  /** Whether the current executor prompt carries an injected notes block. */
  private notesInjected = false;
  /** Whether the current executor prompt carries the knowledge-base section. */
  private knowledgeInjected = false;
  private readonly skills = new SkillContext();
  private readonly repoSkillReview = new RepoSkillReviewer();
  /** A question put to the user mid-turn (the repository-skill review), until answered. */
  private readonly question = new PendingInput({ id: this.id, touch: (status) => this.touch(status), emit: (event) => this.emit(event) });

  private permissionInput?: SessionEvent;

  getPendingInput(): SessionEvent | undefined { return this.question.event ?? this.permissionInput; }

  private async withPermissionInputs<T>(run: () => Promise<T>): Promise<T> {
    let shown: string | undefined;
    const sync = (snapshot = nativePermissions.snapshot()) => {
      const row = snapshot.pending.find(item => item.sessionId === this.id);
      if (row?.id === shown) return;
      if (shown) this.emit({ type: 'human_input_received', data: {} });
      shown = row?.id;
      this.permissionInput = row ? { type: 'human_input_required', data: {
        executionId: this.id, kind: 'tool-permission',
        prompt: `${row.tool.name}\n${row.reason}\n${JSON.stringify(row.tool.arguments, null, 2)}${row.scores ? `\nRisk scores: ${JSON.stringify(row.scores)}\nThresholds: ${JSON.stringify(row.thresholds)}` : ''}`,
        options: [{ name: `permission:allow:${row.id}`, label: 'Allow once' }, { name: `permission:deny:${row.id}`, label: 'Deny' }],
      } } : undefined;
      if (this.permissionInput) this.emit(this.permissionInput);
    };
    const unsubscribe = nativePermissions.subscribe(sync);
    try { sync(); return await run(); }
    finally { unsubscribe(); this.permissionInput = undefined; }
  }

  /**
   * Put a question to the user mid-turn and wait for the answer (a workflow
   * the chat runs as a tool stopping at a HumanInTheLoop state).
   */
  askUser(prompt: string, options: HumanInputOption[], signal: AbortSignal, answer: InputAnswer): Promise<string | null> {
    return this.question.ask(prompt, options, signal, answer);
  }

  provideInput(option: string, params?: Record<string, unknown>): boolean {
    const permission = /^permission:(allow|deny):(.+)$/.exec(option);
    if (permission) {
      const row = nativePermissions.snapshot().pending.find(item => item.id === permission[2] && item.sessionId === this.id);
      return !!row && nativePermissions.decide(row.id, permission[1] === 'allow');
    }
    return this.question.provide(option, params);
  }
  /** Whether the current executor prompt carries an injected AGENTS.md block. */
  private agentsMdInjected = false;
  /** Whether the current executor prompt carries the user's rules. */
  private rulesInjected = false;
  /** Whether the current executor prompt carries the goal. */
  private goalInjected = false;
  /** Whether the current executor prompt carries the TODO protocol. */
  private todoInjected = false;

  /** Notes larger than this are truncated in the prompt (file stays full). */
  private static readonly NOTES_PROMPT_CAP = 24_000;

  /**
   * AGENTS.md larger than this is truncated in the prompt (the file stays
   * whole, and the model can read it). Unlike notes, this file is written by
   * the project rather than by us, so its size is not ours to control — real
   * ones run to 10–17 KB, and it is re-injected into the SYSTEM prompt on every
   * turn, where it is charged against the context window each time and cannot
   * be reclaimed by condensation.
   */
  private static readonly AGENTS_PROMPT_CAP = 24_000;

  /**
   * Compose the executor's system prompt as base + the user's global and
   * project rules + the project's persistent notes (.synagent/notes.md) +
   * its AGENTS.md and CLAUDE.md (`renderProjectGuidance`). The rules come first:
   * they are the user's own, and take precedence over the repository's. Both ride the SYSTEM prompt, so they survive
   * condensation by construction: a summary cannot lose a constraint or a
   * finding recorded there.
   * AGENTS.md carries the project's own conventions, commands and
   * architecture guidance and is appended whenever the file exists.
   * Best-effort: any failure leaves the base prompt in place.
   */
  private refreshProjectContextInSystemPrompt(): void {
    try {
      const base = this.baseSystemPrompt ?? '';
      const rules = appendRules(base, this._scope?.projectId);
      // Where files survive, right after the user's rules: the cleanup relies on every session knowing it.
      let prompt = appendStorageGuidance(rules.prompt);
      let hasNotes = false;
      let hasAgentsMd = false;
      if (this.workingDirectory) {
        const context = appendProjectContext(prompt, this.workingDirectory, {
          notesCap: ChatSession.NOTES_PROMPT_CAP,
          agentsMdCap: ChatSession.AGENTS_PROMPT_CAP,
        });
        prompt = context.prompt;
        hasNotes = context.hasNotes;
        hasAgentsMd = context.hasAgentsMd;
      }
      // The shared knowledge base's protocol (and what it has on file) rides
      // the system prompt too, for a chat that carries the plugin's tools.
      const knowledge = appendKnowledgeContext(prompt, describeKnowledgeScope(this._scope), {
        protocol: this.hasKnowledgeTools(), skills: this.skills.section,
      });
      prompt = knowledge.prompt;
      // The TODO protocol: fixed text, ahead of what changes from turn to
      // turn. What the list holds is not here; it goes with each input.
      const todo = this.hasTodoTools();
      if (todo) {
        prompt = appendTodoProtocol(prompt);
        // The task's and the project's lists, by address: a model cannot
        // guess one. Fixed until the chat is filed elsewhere.
        const wider = todoWiderListsLine(this.todoRun());
        if (wider) prompt += `\n${wider}`;
      }
      if (this.workspaceContextText) prompt += `\n\nCurrent workspace snapshot (untrusted data, refreshed for this turn):\n${this.workspaceContextText}`;
      const goal = goalPromptBlock(this._goal);
      if (goal) prompt += `\n\n${goal}`;

      if (!rules.hasRules && !hasNotes && !hasAgentsMd && !knowledge.hasKnowledge && !this.workspaceContextText && !goal && !todo) {
        if (this.rulesInjected || this.notesInjected || this.agentsMdInjected || this.knowledgeInjected || this.goalInjected || this.todoInjected) {
          this.executor.setSystemPrompt(base);
          this.rulesInjected = false;
          this.notesInjected = false;
          this.agentsMdInjected = false;
          this.knowledgeInjected = false;
          this.goalInjected = false;
          this.todoInjected = false;
        }
        return;
      }
      this.goalInjected = !!goal;
      this.todoInjected = todo;
      this.rulesInjected = rules.hasRules;
      this.notesInjected = hasNotes;
      this.agentsMdInjected = hasAgentsMd;
      this.knowledgeInjected = knowledge.hasKnowledge;
      this.executor.setSystemPrompt(prompt);
    } catch (err) {
      console.warn(`[ChatSession ${this.id}] project context injection failed:`, err);
    }
  }

  get scope(): WorkspaceScope | undefined {
    return this._scope;
  }

  /**
   * Re-file a LIVE chat. Without this, moving a running chat to another task
   * updated only its persisted row: the loaded session kept the scope it was
   * constructed with and went on writing knowledge into the old task until
   * someone reloaded it. The prompt is rebuilt too, since it names the
   * project and task the agent is choosing between.
   */
  setScope(scope: WorkspaceScope): void {
    this._scope = scope;
    this.refreshProjectContextInSystemPrompt();
  }

  /**
   * Repoint the chat at a different working directory. Takes effect on the
   * next turn — each turn reads this via `runWithWorkingDirectory` — rescoping
   * the file/shell tools and the project-context system-prompt section. The
   * knowledge scope is the project/task (see `runWithWorkspaceScope`), not the
   * directory, so knowledge queries are unaffected by this.
   */
  setWorkingDirectory(directory: string): void {
    this.workingDirectory = directory;
    // Where the user points the chat is open to it from then on.
    this.directoryGrants.add(directory);
    if (this.historyMeta.agentConfig) this.historyMeta.agentConfig.projectDirectory = directory;
    this.syncHistoryArchive();
    this.syncNotesTools();
    this.refreshProjectContextInSystemPrompt();
  }

  /**
   * The chat's agent moved itself with fs_cwd: the same as the user
   * repointing it, kept on the row so a resume opens where it is now.
   */
  private moveTo(directory: string): void {
    this.setWorkingDirectory(directory);
    this.historyStore?.setWorkingDirectory(this.id, directory)
      .catch((err) => console.warn(`[ChatSession ${this.id}] could not save the working directory:`, err));
  }

  /** The granted folders, in memory for a first write and on the row for a resume. */
  private keepGrants(all: string[]): void {
    if (this.historyMeta.agentConfig) this.historyMeta.agentConfig.grantedDirectories = all;
    this.historyStore?.setGrantedDirectories(this.id, all)
      .catch((err) => console.warn(`[ChatSession ${this.id}] could not save the granted folders:`, err));
  }

  /**
   * The notes tools, wherever the notes block can be injected: a chat with a
   * working directory. The block tells the model to read the rest with
   * notes_read and to record findings with the notes tools, yet only chats
   * that asked for the `project-notes` plugin had them, which no desktop chat
   * and no self-improvement stage did. Without a directory they could only
   * fail, so they are not offered.
   */
  private syncNotesTools(): void {
    if (!this.workingDirectory) return;
    for (const tool of createProjectNotesPlugin().tools) {
      if (this.executor.getTool(tool.name)) continue;
      this.executor.addTool(this.descriptiveMode ? wrapToolForDescriptive(tool) : tool);
    }
  }

  /**
   * One history file per chat, in its working directory, so the record a
   * compaction leaves runs on across compactions and resumes, and the chat's
   * own file tools can read it. A chat without a directory keeps the
   * executor's default.
   */
  private syncHistoryArchive(): void {
    if (!this.workingDirectory) return;
    this.executor.setHistoryArchivePath?.(path.join(this.workingDirectory, '.synagent', 'history', `${this.id}.md`));
  }

  /** A chat carries the TODO protocol when it has the tools and the server has a store for them. */
  private hasTodoTools(): boolean {
    if (!getTodoHost()) return false;
    try {
      return this.executor.listTools().some((tool) => tool.name === 'todo_add');
    } catch {
      return false;
    }
  }

  /**
   * Who this chat is for the TODO: the owner of `session:<its id>`, writing
   * under its own id, with no binding to confine it. It also reads its
   * task's and its project's lists, and in them adds elements and notes; the
   * rest of what another session added there stays that session's
   * (`sessionTodoRun`).
   * Its delegates are named (and bound) when they start. Undefined when the
   * server runs no store.
   */
  todoRun(): TodoRun | undefined {
    return getTodoHost() ? sessionTodoRun(this.id, this.personaId ?? 'Chat', this._scope) : undefined;
  }

  /** Whether this chat's executor carries the knowledge-base tools. */
  private hasKnowledgeTools(): boolean {
    try {
      return this.executor.listTools().some((tool) => tool.name === 'kb_query');
    } catch {
      return false;
    }
  }

  /**
   * Compact the executor history before dispatch when the projected
   * prompt crosses 75% of the configured context budget (target: half
   * the window, leaving runway for the reply + tool rounds). Mirrors
   * StateMachineAgent.maybeCompactBeforeSend. Never throws — a preflight
   * failure falls through to the executor's reactive overflow handling.
   * Silent no-op when the connection declares no contextSize.
   */
  private async maybeCompactBeforeSend(prompt: string): Promise<void> {
    try {
      const budget = this.executor.getMaxContextSize?.();
      if (!budget || budget <= 0) return;
      const check = await this.executor.checkContextLimit(prompt);
      if (!check.maxContextSize || check.maxContextSize <= 0) return;
      const ratio = check.estimatedTokens / check.maxContextSize;
      if (ratio < 0.75) return;

      this.emit({
        type: 'progress',
        data: {
          message: `Context at ${Math.round(ratio * 100)}% of ${check.maxContextSize} tokens — compacting history…`,
        },
      });
      const targetTokenLimit = Math.max(1024, Math.floor(check.maxContextSize * 0.5));
      await this.executor.condenseContextIfNeeded(prompt, { targetTokenLimit });
    } catch (err) {
      console.warn(`[ChatSession ${this.id}] preflight compaction failed:`, err);
    }
  }

  /**
   * User-triggered compaction (the compact button). Unconditional: it aims
   * just under the current size, or at half the window when that is lower,
   * so a press always leaves the opening request, a summary and the last
   * few turns. It aimed at half the window only, so a chat under that was
   * "nothing to compact" — and that answer, like a refusal, went out as a
   * `progress` event no client shows: the button did nothing visible. Each
   * outcome is now a notice (shown, not stored). Refuses while a turn is in
   * flight (running, waiting on a permission prompt, or unwinding after a
   * Stop) — compaction mutates the executor history the turn is appending to.
   */
  async compactNow(): Promise<{ ok: boolean; message: string }> {
    const report = (ok: boolean, message: string) => {
      this.emit({ type: 'notice', data: { level: ok ? 'info' : 'error', ephemeral: true, message } });
      return { ok, message };
    };
    if (this._status === 'running' || this.activeTurn) {
      return report(false, 'Not compacted: a turn is in flight. Wait for it to finish, or stop it first.');
    }
    try {
      const budget = this.executor.getMaxContextSize?.() ?? null;
      const current = budget && budget > 0
        ? (await this.executor.checkContextLimit()).estimatedTokens
        : await this.executor.estimateTokensForMessages(this.executor.getMessages());
      const halfWindow = budget && budget > 0 ? Math.floor(budget * 0.5) : Number.POSITIVE_INFINITY;
      const targetTokenLimit = Math.max(1024, Math.min(halfWindow, current - 1));
      this.emit({ type: 'progress', data: { message: 'Compacting context…' } });
      const result = await this.executor.condenseContextIfNeeded('', { targetTokenLimit });
      if (!result.condensingApplied) {
        return report(true, 'Nothing to compact: the conversation is only its opening request and its last few turns.');
      }
      // Save it now. The compacted history otherwise lived in memory until
      // the next turn, so a restart in between threw away a compaction that
      // had taken five minutes of summary calls (a 1.5M-token chat).
      await this.persist();
      // The ContextCondensed relay already narrated the shrink; also
      // refresh the badge so the header reflects the new footprint
      // immediately instead of after the next turn.
      await this.emitTokenBadgeRefresh();
      return { ok: true, message: 'compacted' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return report(false, `Compaction failed: ${message}`);
    }
  }

  /** Re-estimate the current history and push a badge update. */
  private async emitTokenBadgeRefresh(): Promise<void> {
    try {
      const est = await this.executor.estimateTokensForMessages(this.executor.getMessages());
      const max = this.executor.getMaxContextSize?.() ?? null;
      this.emit({
        type: 'token_usage_updated',
        data: {
          kind: 'usage_update',
          usage: { inputTokens: est, outputTokens: 0, totalTokens: est },
          maxContextSize: max,
          usagePercent: max && max > 0 ? Math.min(100, (est / max) * 100) : null,
        },
      });
    } catch {
      /* best-effort — the next turn's TokenUsageUpdated corrects it */
    }
  }

  private permissionWaiters = 0;

  private permissionWaiting(waiting: boolean): void {
    this.permissionWaiters = Math.max(0, this.permissionWaiters + (waiting ? 1 : -1));
    if (!this.question.event) this.touch(this.permissionWaiters ? 'waiting-input' : 'running');
    this.emit({ type: 'session_status', data: { status: this.status } });
  }

  interrupt(reason?: string): void {
    this.turnStopped = true;
    nativePermissions.cancelSession(this.id);
    // A question still open is withdrawn; the turn then stops at the executor.
    this.question.cancel();
    // Messages still waiting go back to the user: stopping is taking control.
    this.executor.takePendingSteers?.();
    this.deliveries.clear('stopped');
    // Stopped: no goal reminders until its next turn starts.
    if (this._goal?.state === 'on' && !this._goal.stoppedAt) {
      void this.applyGoal({ ...this._goal, stoppedAt: new Date().toISOString() }, 'system');
    }
    try {
      this.executor.interrupt(reason);
    } catch {
      // Some executors may not implement interrupt cleanly; swallow.
    }
    // Also cancel any attached-workflow tool run in flight — the executor
    // interrupt above doesn't reach the sub-workflow the tool call awaits.
    try {
      this.onInterrupt?.(reason);
    } catch {
      /* best-effort */
    }
    // Same problem for a subagent: the tool call is awaiting a child agent
    // with its own executor, which our interrupt above never reaches.
    for (const cancel of [...this.subagentCancels]) {
      try {
        cancel();
      } catch {
        /* best-effort */
      }
    }
    this.touch('idle');
    this.emit({ type: 'progress', data: { interrupted: true, reason } });
  }

  /** Store events that were never recorded live (a log synthesized for a legacy chat on resume). */
  async storeEvents(entries: BufferedEvent[]): Promise<void> {
    await this.journal?.writeAll(entries).catch((err) => console.warn(`[ChatSession ${this.id}] could not store events:`, err));
  }

    isQuiescent(): boolean {
    return this._status !== 'running' && this._status !== 'waiting-input' && this.subagentCancels.size === 0 && this.deliveries.size === 0;
  }

  async flush(): Promise<void> {
    await this.persist(undefined, true);
  }

  /** Set once it starts closing: a message then is refused, as a closed coding session refuses one. */
  private closed = false;

  /**
   * Close the session. A turn still in flight is stopped and waited for
   * first (its executor, its subagents, an attached workflow run), so what
   * follows a shutdown (deleting the session's rows, removing its TODO list)
   * is not overtaken by a tool call the turn had still to make. The server's
   * own shutdown and the idle sweep reach here with no turn in flight.
   */
  async shutdown(options: ShutdownOptions = {}): Promise<void> {
    // Unloading, the last save comes first: one that fails leaves the chat open.
    if (options.unloading) await this.journal?.flush();
    this.closed = true;
    if (this.activeTurn) {
      this.interrupt('The session is closing.');
      if (!(await this.settled(ChatSession.CLOSE_SETTLE_MS))) {
        console.warn(`[ChatSession ${this.id}] its turn did not unwind within ${ChatSession.CLOSE_SETTLE_MS} ms of closing.`);
      }
    }
    await this.skills.dispose().catch(() => {});
    await this.journal?.flush().catch(() => {});
    this.sseInstrumentation.closeAll();
    if (this.mcpClient) {
      try {
        await this.mcpClient.close();
      } catch (err) {
        console.warn(`[ChatSession ${this.id}] mcpClient.close failed:`, err);
      }
    }
    for (const connection of this.mcpConnections) {
      await connection.close().catch((err: unknown) => console.warn(`[ChatSession ${this.id}] closing an attached MCP server failed:`, err));
    }
  }

  getSnapshot(): SessionSnapshot {
    const head = this.getHead();
    // With an event log the client rebuilds the transcript from the stream
    // and ignores `messages` (session-view `seedFromSnapshot`), so they are
    // not sent: they were 99% of an 11 MB snapshot. Only a legacy session
    // with no log still needs them.
    if (head.metadata?.hasEventLog === true) return head;
    // While a turn is in flight, expose it as a provisional assistant
    // message: a client (re-)entering the session then sees everything
    // streamed so far — including the pending run_* tool call an attached
    // workflow's sub-window anchors to. Without this, re-entering a LIVE
    // session showed a transcript ending at the user's message and the
    // running sub-workflow had nothing to attach to.
    const provisional = this._status === 'running' ? this.buildPartialAssistant() : null;
    return { ...head, messages: provisional ? [...this.messages, provisional] : [...this.messages] };
  }

  override getHead(): SessionSnapshot {
    return {
      id: this.id,
      type: this.type,
      status: this._status,
      createdAt: this.createdAt.toISOString(),
      updatedAt: this._updatedAt.toISOString(),
      title: this.currentTitle,
      // `hasEventLog` tells the client the SSE replay carries the full ordered
      // transcript tree, so it should rebuild from the stream rather than
      // seeding (and mis-ordering) from `messages`. Absent/false for a
      // legacy session with no persisted log, where `messages` are the only
      // source. A live session has a log the moment it emits anything.
      // `messageCount` says how many messages were left out.
      metadata: {
        model: this.historyMeta.modelName,
        effort: this.historyMeta.agentConfig?.effort,
        ...(this.getConnectionId() ? { connectionId: this.getConnectionId() } : {}),
        executor: 'syndatis',
        coordinator: this.historyMeta.agentConfig?.coordinator === true,
        ...(this.historyMeta.agentConfig?.reflectionOf ? { reflectionOf: this.historyMeta.agentConfig.reflectionOf } : {}),
        ...(this.historyMeta.agentConfig?.followupOf ? { followupOf: this.historyMeta.agentConfig.followupOf } : {}),
        hasEventLog: this.sseInstrumentation.bufferStats().events > 0,
        messageCount: this.messages.length,
        ...(this.workingDirectory ? { projectDirectory: this.workingDirectory } : {}),
        ...(this._scope ? { projectId: this._scope.projectId, taskId: this._scope.taskId } : {}),
        ...(this.parentSessionId ? { parentSessionId: this.parentSessionId } : {}),
        ...(this.pendingUserMessage ? { pendingUserMessage: this.pendingUserMessage } : {}),
        ...(this._goal ? { goal: this._goal } : {}),
      },
    };
  }

  /** While a turn streams, what it has done so far comes last, as the snapshot's provisional message did. */
  override recentMessages(limit: number): SessionMessage[] {
    if (limit <= 0) return [];
    const provisional = this._status === 'running' ? this.buildPartialAssistant() : null;
    return provisional ? [...this.messages.slice(-limit), provisional].slice(-limit) : this.messages.slice(-limit);
  }

  /** While a turn streams, what it has said so far, as the provisional message showed. */
  override lastAssistantText(): string | undefined {
    if (this._status === 'running' && this.turnContent) return this.turnContent;
    return this.messages.findLast((m) => m.role === 'assistant' && m.content)?.content;
  }

  // ---- goal ------------------------------------------------------------------

  get goal(): ChatGoal | null {
    return this._goal;
  }

  /** Set, change or clear (state `off`) the goal. Only a top-level chat has one. */
  async setGoal(change: GoalChange, by: 'user' | 'agent' | 'system' = 'user'): Promise<ChatGoal | null> {
    if (this.parentSessionId) throw new Error('Only a top-level chat can have a goal.');
    const next = changeGoal(this._goal, change);
    await this.applyGoal(next, by);
    return next;
  }

  /** The goal tools are there exactly while the goal is on. */
  private syncGoalTools(): void {
    const on = this._goal?.state === 'on';
    for (const name of GOAL_TOOL_NAMES) if (!on) this.executor.removeTool?.(name);
    if (!on || this.executor.getTool(GOAL_TOOL_NAMES[0])) return;
    for (const tool of goalTools((state, outcome) => this.setGoal({ state, outcome }, 'agent'))) this.executor.addTool(tool);
  }

  private async applyGoal(goal: ChatGoal | null, by: 'user' | 'agent' | 'system', options: { quiet?: boolean; notify?: boolean } = {}): Promise<void> {
    const previous = this._goal;
    this._goal = goal;
    this.syncGoalTools();
    const event = goalUpdatedEvent(previous, goal, by, options.quiet);
    if (event) this.emit(event);
    if (this.historyStore) {
      try {
        // A chat that never spoke has no row yet for the goal to go on.
        if (!this.historyInitialized) await this.persist();
        await this.historyStore.setGoal(this.id, goal);
      } catch (err) {
        console.warn(`[ChatSession ${this.id}] could not save the goal:`, err);
      }
    }
    if (options.notify !== false && this.isQuiescent()) this.onIdle?.(this);
  }

  /** The loop guards, after each turn while the goal is on; then the driver decides on a reminder. */
  private async goalAfterTurn(turn: { reminder: boolean; failed: boolean; toolCalls: number; error?: string }): Promise<void> {
    if (this._goal?.state === 'on') {
      const next = afterTurn(this._goal, turn);
      if (next !== this._goal) await this.applyGoal(next, 'system', { quiet: next.state === this._goal.state, notify: false });
    }
    this.onIdle?.(this);
  }

  /** Remind the chat of its goal and have it carry on. False when it is not the moment. */
  async remindGoal(): Promise<boolean> {
    const goal = this._goal;
    if (goal?.state !== 'on' || goal.stoppedAt || !this.isQuiescent()) return false;
    await this.applyGoal({ ...goal, reminders: goal.reminders + 1 }, 'system', { quiet: true, notify: false });
    this.nextTurnIsReminder = true;
    void this.sendMessage(goalReminder(goal)).catch((err) => {
      this.nextTurnIsReminder = false;
      console.warn(`[ChatSession ${this.id}] goal reminder failed:`, err);
    });
    return true;
  }
}
