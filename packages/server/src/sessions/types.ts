/**
 * Shared types for the unified Session abstraction.
 *
 * A Session is a single long-running interaction with an LLM/agent.
 * Chat and workflow sessions expose the same lifecycle so clients can render
 * them through one UI and drive them through one REST contract.
 */

export type {
  ChatGoal,
  MessageSegment,
  SessionAttachment,
  SessionEvent,
  SessionMessage,
  SessionSnapshot,
  SessionStatus,
  SessionType,
} from '@syndatis-agent/session-view';

import type { ResearchAreaSnapshot } from '../services/research/research-chat.js';

/**
 * One workflow attached to a chat as an inline tool. `workflowId` is a
 * registry id (file under ~/.synagent/workflows/<id>.json). `pinnedParams`
 * are fixed input values merged into every invocation and hidden from the
 * LLM's tool schema.
 */
export interface ChatWorkflowToolSpec {
  workflowId: string;
  pinnedParams?: Record<string, unknown>;
}

export interface CreateChatSessionParams {
  selfImprovementWorker?: boolean;
  coordinator?: boolean;
  /** Open a main chat on these areas of the research map (services/research/research-chat.ts). */
  researchAreas?: ResearchAreaSnapshot[];
  /** Folders the chat may move to with fs_cwd besides its own. */
  grantedDirectories?: string[];
  /** Open a reflection chat on this session (services/reflection.ts). */
  reflectionOf?: string;
  /** Open a followup chat from this session (services/followup.ts). */
  followupOf?: string;
  /** When opening a followup chat, ask the previous model to write a handoff note first. */
  handoffNote?: boolean;
  /**
   * Connection backing this chat. Optional: when omitted the server falls
   * back to the starred default (`DEFAULT_CONNECTION_ID`), which lets a
   * persona track that default instead of pinning a copy that goes stale.
   */
  connectionId?: string;
  model?: string;
  effort?: string;
  /**
   * Persona this chat was started from, when it was started from one. Used
   * to keep an agent out of its own subagent catalogue — an Orchestrator
   * delegating to itself is a expensive way to achieve nothing.
   */
  personaId?: string;
  /**
   * Grant this chat the ability to spawn ANY configured persona as a subagent
   * (orchestrator included). Subagent access is fail-closed by default — a
   * chat with no persona gets an empty allow-list and cannot delegate — so a
   * general/scoped chat that is meant to orchestrate must opt in explicitly.
   * Maps to `SubagentHost.allowed = undefined` (all personas), which stays
   * fresh as personas are added rather than snapshotting the list at creation.
   */
  allowAllSubagents?: boolean;
  systemPrompt?: string;
  title?: string;
  /**
   * Absolute path to the project directory this chat operates within.
   * Native file/shell tools resolve relative paths against it (via
   * `runWithWorkingDirectory`), and any attached workflow tools auto-fill
   * their `projectDirectory` param from it. Required in the UI; falls back
   * to the server process cwd when omitted.
   */
  projectDirectory?: string;
  /**
   * The project and task this chat is filed under — the user's own grouping,
   * and the knowledge scope every tool call in it reads and writes. A
   * DIRECTORY IS NOT A PROJECT: `projectDirectory` says where the work
   * happens, this says what body of work it belongs to. Defaults to the
   * General project's Default task.
   */
  projectId?: string;
  taskId?: string;
  /**
   * The session that spawned this chat (via workspace_launch), so the two
   * form a tree rather than two sibling rows. Absent for a user-started chat.
   */
  parentSessionId?: string;
  /**
   * Workflows to expose to this chat as inline tools. Each is loaded from
   * the workflow registry and registered as a `run_<workflowId>` tool that
   * runs the workflow synchronously on the chat's executor. `pinnedParams`
   * are merged in as fixed defaults (hidden from the LLM); the chat's
   * `projectDirectory` auto-fills any `projectDirectory`-typed param.
   */
  workflows?: ChatWorkflowToolSpec[];
  /**
   * Names of MCP servers (matching `~/.synagent/mcp.json`) whose tools
   * should be registered with the executor for this session. Empty or
   * undefined means no MCP tools.
   */
  mcpServers?: string[];
  /**
   * Names of in-process native plugins (see `@syndatis-agent/core/plugins`)
   * whose tools should be registered with the executor for this session.
   * Empty or undefined means no plugin tools.
   */
  nativePlugins?: string[];
  /** Starts with coding tools and discovers other configured tools on demand. */
  toolProfile?: 'default' | 'parallel' | 'coding';
  /**
   * Require a `wfDescription` on every tool call — the chat's own tools and
   * those of any subagent it delegates to — so transcript rows read as what
   * the call is FOR rather than the raw tool name. Defaults to on; pass
   * `false` to opt out.
   */
  descriptiveMode?: boolean;
}

export interface CreateWorkflowSessionParams {
  /**
   * The project and task this run is filed under — the knowledge scope every
   * state's tools read and write. Defaults to General / Default.
   */
  projectId?: string;
  taskId?: string;
  /**
   * The session that spawned this run (via workspace_launch), so the run
   * nests under the chat that started it. Absent for an API-started run.
   */
  parentSessionId?: string;

  /** Filesystem path to a workflow JSON. One of workflowPath or workflowId is required. */
  workflowPath?: string;
  /** Registry id (file under ~/.synagent/workflows/<id>.json). Resolved by WorkflowManager. */
  workflowId?: string;
  params?: Record<string, unknown>;
  title?: string;
  /**
   * Optional override: run this execution against the named connection
   * instead of the WorkflowManager's default. Useful for the editor's
   * test-run flow where the user wants to try a draft against a
   * different model than the editor's chat connection.
   */
  connectionId?: string;
  model?: string;
  effort?: string;
  /**
   * When true, every tool the LLM is offered for this execution is
   * wrapped to require a `wfDescription` string parameter — a short
   * natural-language sentence describing what the call is for. The UI
   * then displays the description in the action log in place of the
   * raw tool name. Runtime only; never persisted into the workflow
   * config. Defaults to false.
   */
  descriptiveMode?: boolean;
  /**
   * Opt-in full transcript logging: when true the execution appends
   * every instrumentation event (prompts, completions, tool calls and
   * results, state transitions) as JSON Lines to
   * ~/.synagent/logs/<executionId>/transcript.jsonl. Persisted with the execution
   * so a resume keeps appending to the same file. Defaults to false.
   */
  logToFile?: boolean;
  /**
   * Marks this as an ITERATIVE workflow session: it is driven from the
   * chat composer (each `sendMessage` is one iteration) rather than only
   * via the structured `/input` endpoint. The session translates each
   * message into the awaited HumanInTheLoop answer. Usually inferred from
   * the workflow config's `iterative` flag; may be forced here.
   */
  iterative?: boolean;
}
