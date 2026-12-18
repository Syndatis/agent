
import type { ConnectionConfig, ConnectionStrategy } from './connection.js';

export interface AgentConfig {
  // Legacy single-connection fields - maintained for backward compatibility
  provider?: string; // The provider name (e.g., 'openai', 'openai-compatible', 'anthropic')
  baseUrl?: string;
  apiKey?: string; // Optional API key for authentication
  model?: string;
  /**
   * Effective context window (tokens). Copied from the resolved
   * ConnectionConfig so the persona/workflow executor path
   * (PersonaExecutorFactory) can apply it — otherwise only the chat path
   * (ConnectionService) honoured the connection's `contextWindow`.
   */
  contextWindow?: number;
  /**
   * Max output tokens (`max_completion_tokens`). Copied from the
   * resolved ConnectionConfig so the persona/workflow executor path
   * applies it; unset → the executor's provider default.
   */
  maxCompletionTokens?: number;
  /**
   * Quiet-stream timeout of the stall watchdog (ms). Copied from the resolved
   * ConnectionConfig so the persona/workflow executor path applies it.
   */
  stallTimeout?: number;

  // Existing fields
  selectedServerNames: string[];
  systemPrompt: string;
  uniqueId?: string; // For debugging double initialization
  streaming?: boolean; // Whether to use streaming responses
  toolHandler?: string; // Optional tool handler for custom tool execution
  fileSizeLimit?: number; // Maximum file size in bytes for attachments (optional)
  allowedFileTypes?: string[]; // Allowed file extensions for attachments (optional)

  // New connection management fields
  /**
   * Array of connection configurations for multiple connection support
   * When provided, takes precedence over legacy single-connection fields
   */
  connections?: ConnectionConfig[];

  /**
   * Strategy for using multiple connections
   * - 'single': Use only one connection (default)
   * - 'primary-failover': Try primary first, then fallback connections
   * - 'load-balance': Distribute requests across connections
   */
  connectionStrategy?: ConnectionStrategy;

  /**
   * ID of the primary connection when using multiple connections
   * Required when connectionStrategy is 'primary-failover'
   */
  primaryConnectionId?: string;
}
