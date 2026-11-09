/**
 * Type definitions for the CLI package
 */

import type { ConnectionConfig, ConnectionStatus } from '@syndatis-agent/core/types/connection';

// Re-export connection types
export type { ConnectionConfig, ConnectionStatus };

export interface CLIOptions {
  workflowPath?: string;
  projectFolder?: string;
  taskDescription?: string;
  params?: Record<string, unknown>;
  workflowParameters?: string; // JSON string of workflow-specific parameters
  connectionId?: string;
  verbose?: boolean;
  quiet?: boolean;
  hideReasoning?: boolean;
  /**
   * Opt-in transcript logging (--log-file). `true` (bare flag) logs to
   * ~/.synagent/logs/<workflow>-<timestamp>/transcript.jsonl; a string is used as
   * the exact file path to append to.
   */
  logFile?: string | boolean;
}

export interface WorkflowExecutionResult {
  success: boolean;
  finalState?: string;
  outputParams?: Record<string, unknown>;
  error?: string;
  duration: number;
  iterations: number;
}

export interface ObserverCallbacks {
  onStateEnter?: (stateName: string) => void;
  onStateExit?: (stateName: string) => void;
  onTransition?: (from: string, to: string) => void;
  onToolCall?: (toolName: string, args?: unknown) => void;
  onToolComplete?: (toolName: string) => void;
  onMessage?: (message: string) => void;
  onError?: (error: Error) => void;
  onComplete?: (result: WorkflowExecutionResult) => void;
  /**
   * Streaming text token for the current LLM turn. Emitted directly to
   * the chunk handler installed on the StateMachineAgent so callers can
   * render content live without waiting for state completion.
   */
  onToken?: (delta: string) => void;
  /**
   * Streaming reasoning / thinking token. Emitted alongside `onToken`
   * for providers that surface extended-thinking deltas.
   */
  onReasoningToken?: (delta: string) => void;
}

export interface CLIConfig {
  workflowsDir: string;
  defaultLlmProvider?: string;
  defaultModel?: string;
}

// ---------------------------------------------------------------------------
// External Agent types (Claude Code SDK, OpenCode SDK)
// ---------------------------------------------------------------------------

/**
 * The type of agent backend to use.
 * - 'core': the built-in LLMExecutor/LLMAgent framework (default)
 * - 'claude-code': the Claude Code Agent SDK
 * - 'opencode': the OpenCode SDK
 */
export type AgentType = 'core' | 'claude-code' | 'opencode';

/**
 * Options for the `chat` command and direct agent interaction.
 */
export interface ChatOptions {
  /** Which agent backend to use */
  agentType: AgentType;

  /** The prompt / instruction to send */
  prompt?: string;

  /** Working directory for the agent */
  cwd?: string;

  /** Connection ID to use (for core agents) */
  connectionId?: string;

  /** Verbose output */
  verbose?: boolean;
  /** Quiet mode */
  quiet?: boolean;

  /**
   * Output callback — if provided, the runner writes through this instead of
   * process.stdout directly. Enables TUI integration where the session
   * manages the terminal layout.
   *
   * Called with a line of styled text (may contain ANSI codes).
   */
  onOutput?: (line: string) => void;

  // ---- Claude Code specific ----
  /** Claude model (e.g. 'claude-sonnet-4-20250514') */
  model?: string;
  /** Tools to allow */
  allowedTools?: string[];
  /** Permission mode */
  permissionMode?: string;
  /** System prompt override */
  systemPrompt?: string;
  /** Max turns for the agentic loop */
  maxTurns?: number;
  /** Max budget in USD */
  maxBudgetUsd?: number;
  /** Resume a previous Claude Code session by ID */
  resumeSession?: string;
  /** Continue the most recent Claude Code session */
  continueSession?: boolean;

  // ---- OpenCode specific ----
  /** OpenCode server URL */
  serverUrl?: string;
  /** OpenCode provider ID */
  providerId?: string;
  /** OpenCode model ID */
  modelId?: string;

  // ---- Core agent specific ----
  /**
   * Names of in-process native plugins to attach to the core executor
   * (`@syndatis-agent/core/plugins`). Ignored for claude-code/opencode
   * which use their own tool systems.
   */
  nativePlugins?: string[];
}

/**
 * Result from an external agent chat interaction.
 */
export interface ChatResult {
  success: boolean;
  resultText: string;
  /** SDK-specific session ID for resumption */
  sessionId?: string;
  /** Cost in USD (if available) */
  totalCostUsd?: number;
  /** Number of agentic turns (if available) */
  numTurns?: number;
  error?: string;
  duration: number;
}
