/**
 * Shared types for external agent integrations (Claude Code SDK, OpenCode SDK).
 * These types represent the session state and configuration for agents
 * that don't use the internal LLMExecutor/LLMAgent framework.
 */

// ---------------------------------------------------------------------------
// SSE helper
// ---------------------------------------------------------------------------

/**
 * Write a single SSE frame to an Express response.
 * Handles backpressure via `res.write` returning boolean.
 */
export function writeSSE(
  res: import('express').Response,
  event: string,
  data: unknown,
): void {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  res.write(`event: ${event}\ndata: ${payload}\n\n`);
}

/**
 * Set up standard SSE headers on an Express response.
 */
/**
 * How often an idle stream sends a comment line. Clients built on undici
 * (the VS Code extension host, Node fetch) time a response body out after
 * 300s of silence, so a session that produced nothing for five minutes had
 * its stream cut with "terminated" and reconnected, every five minutes to
 * the second. A comment is invisible to EventSource parsing and resets the
 * timer.
 */
export const SSE_KEEP_ALIVE_MS = 25_000;

export function initSSE(res: import('express').Response): void {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const ping = setInterval(() => {
    try {
      res.write(': keep-alive\n\n');
    } catch {
      clearInterval(ping);
    }
  }, SSE_KEEP_ALIVE_MS);
  ping.unref?.();
  res.once('close', () => clearInterval(ping));
}

// ---------------------------------------------------------------------------
// Claude Code types
// ---------------------------------------------------------------------------

/**
 * Configuration specific to the Claude Code Agent SDK handler.
 * Provided via the `extras` field in agent-handlers.json.
 */
export interface ClaudeCodeExtras {
  /** Tools to auto-approve (e.g. ["Read", "Edit", "Bash", "Glob", "Grep"]) */
  allowedTools?: string[];
  /** Tools to always deny */
  disallowedTools?: string[];
  /** Permission mode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto' */
  permissionMode?: string;
  /** Custom system prompt */
  systemPrompt?: string;
  /** Working directory for Claude Code */
  cwd?: string;
  /** Claude model to use */
  model?: string;
  /** Maximum agentic turns */
  maxTurns?: number;
  /** Maximum budget in USD */
  maxBudgetUsd?: number;
  /** Whether to persist sessions to disk (default: true) */
  persistSession?: boolean;
  /** MCP server configurations */
  mcpServers?: Record<string, unknown>;
  /** Subagent definitions */
  agents?: Record<string, unknown>;
  /** Additional directories Claude can access */
  additionalDirectories?: string[];
  /** Whether to enable debug mode */
  debug?: boolean;
  /** Effort level: 'low' | 'medium' | 'high' | 'max' */
  effort?: string;
  /**
   * Whether to automatically continue the previous session on createAgent.
   * If false (default), each createAgent starts a fresh session.
   */
  continueOnCreate?: boolean;
}

/**
 * Runtime state for a single Claude Code agent instance.
 */
export interface ClaudeCodeSession {
  /** Server-side instance ID (UUID) */
  instanceId: string;
  /** Claude Code SDK session ID (populated after first query) */
  sdkSessionId?: string;
  /** Base options derived from extras, reused across queries */
  baseOptions: Record<string, unknown>;
  /** Active AbortController for cancelling running queries */
  abortController?: AbortController;
}

// ---------------------------------------------------------------------------
// OpenCode types
// ---------------------------------------------------------------------------

/**
 * Configuration specific to the OpenCode SDK handler.
 * Provided via the `extras` field in agent-handlers.json.
 */
export interface OpenCodeExtras {
  /** URL of the OpenCode server to connect to (if using existing server) */
  serverUrl?: string;
  /**
   * Whether to start an OpenCode server automatically.
   * If false, connects to an existing server at serverUrl.
   */
  startServer?: boolean;
  /** Port for the OpenCode server (default 4096) */
  port?: number;
  /** Hostname for the OpenCode server (default 127.0.0.1) */
  hostname?: string;
  /** Provider ID for OpenCode (e.g. 'anthropic') */
  providerId?: string;
  /** Model ID for OpenCode (e.g. 'claude-3-5-sonnet-20241022') */
  modelId?: string;
  /**
   * Model string in "provider/model" format (e.g. 'anthropic/claude-3-5-sonnet-20241022').
   * Takes priority over separate providerId + modelId.
   * If omitted, the OpenCode server uses its default config.
   */
  model?: string;
}

/**
 * Runtime state for a single OpenCode agent instance.
 */
export interface OpenCodeSession {
  /** Server-side instance ID (UUID) */
  instanceId: string;
  /** OpenCode SDK session ID */
  sdkSessionId: string;
  /**
   * Prompt prepared by a handoff at createAgent time. Consumed and
   * cleared on the next executeCommand so the new agent starts with
   * the prior context.
   */
  pendingHandoffPrompt?: string;
}

// ---------------------------------------------------------------------------
// Handoff
// ---------------------------------------------------------------------------

/**
 * Context handed from a previous agent session to a new one.
 * Produced by `AgentHandler.getSummary()` on the source handler and
 * injected into the new handler's `createAgent` via the request body
 * (or the `/api/agents/handoff` endpoint).
 */
export interface HandoffContext {
  /** Short summary of what the previous agent was doing. */
  summary: string;
  /** Source agent identifier (informational). */
  sourceAgentId?: string;
  /** Source backend type (informational). */
  sourceAgentType?: 'core' | 'claude-code' | 'opencode' | 'workflow';
  /** Source instance ID (informational). */
  sourceInstanceId?: string;
  /** Optional structured result the source agent produced (e.g. workflow output). */
  result?: unknown;
}

/**
 * Result returned by `getSummary()`.
 */
export interface SummaryResult {
  summary: string;
  agentId: string;
  agentType: 'core' | 'claude-code' | 'opencode' | 'workflow';
  instanceId: string;
  result?: unknown;
}
