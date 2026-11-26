/**
 * Connection management system types and interfaces
 * Provides comprehensive type definitions and runtime values for managing multiple AI provider connections
 */

/**
 * Connection status enumeration
 * Represents the current state of a connection
 */
export enum ConnectionStatus {
  /** Connection is active and ready to use */
  ACTIVE = 'active',
  /** Connection is inactive but can be activated */
  INACTIVE = 'inactive',
  /** Connection is in the process of connecting */
  CONNECTING = 'connecting',
  /** Connection has encountered an error */
  ERROR = 'error'
}

/**
 * Retry policy configuration for connection attempts
 * Defines how the system should handle connection failures
 */
export interface RetryPolicy {
  /** Maximum number of retry attempts */
  maxRetries: number;
  /** Initial delay before first retry (in milliseconds) */
  initialDelay: number;
  /** Maximum delay between retries (in milliseconds) */
  maxDelay: number;
  /** Backoff multiplier for exponential backoff strategy */
  backoffMultiplier: number;
  /** Whether to use jitter in retry delays to avoid thundering herd */
  useJitter?: boolean;
}

/**
 * Connection strategy enumeration
 * Defines how multiple connections should be used
 */
export type ConnectionStrategy =
  /** Use only a single connection (default behavior) */
  | 'single'
  /** Use primary connection, fallback to secondary connections on failure */
  | 'primary-failover'
  /** Distribute requests across multiple connections for load balancing */
  | 'load-balance';

export type AgentProvider = 'claude-code' | 'codex';
export type LLMProvider = AgentProvider | 'openai' | 'lmstudio' | 'ollama' | 'mistral' | 'gemini' | 'anthropic' | 'openrouter' | 'openai-compatible' | 'chutes';
export type SpeechProvider = 'openai-stt' | 'openai-tts' | 'google-stt' | 'google-tts' | 'gemini-stt' | 'gemini-tts' | 'faster-whisper';
export type Provider = LLMProvider | SpeechProvider;

/** See {@link ConnectionConfig.wireApi}. */
export type WireApi = 'chat' | 'responses';

export function isLLMProvider(provider: Provider) {
  return new Set(['claude-code', 'codex', 'openai', 'lmstudio', 'ollama',  'mistral', 'gemini', 'anthropic', 'openrouter', 'openai-compatible', 'chutes']).has(provider);
}

/**
 * Input modalities a connection's model was probed (or catalogued) to
 * accept. Recorded on the connection so the clients can gate their
 * attachment UI and the executors can avoid sending content the model
 * cannot see.
 */
export interface ConnectionModalities {
  /** The model accepts image input. */
  image?: boolean;
  /** The model accepts audio input. */
  audio?: boolean;
  /** When the answer was last established (ISO-8601). */
  probedAt?: string;
  /** How the answer was obtained. */
  source?: 'probe' | 'catalog' | 'manual';
  /** The provider's own words when the answer was "no" — evidence for the user. */
  detail?: string;
}

/**
 * Configuration for an individual connection
 * Defines all the necessary parameters to establish and manage a connection
 */
export interface ConnectionConfig {
  /** Unique identifier for this connection */
  id: string;
  /** Human-readable name for the connection */
  name: string;
  /** Provider name (e.g., 'openai', 'lmstudio', 'ollama', 'openai-stt', 'google-tts', etc.) */
  provider: LLMProvider | SpeechProvider;
  /** Base URL for the API endpoint (optional, provider may have defaults) */
  baseUrl?: string;
  /** API key for authentication (optional, may not be required for all providers) */
  apiKey?: string;
  /** Model name to use with this connection */
  model?: string;
  reasoningEffort?: string;
  /**
   * Which OpenAI API an OpenAI-family connection speaks: `chat` (Chat
   * Completions, `/chat/completions`; the default) or `responses` (the
   * Responses API, `/responses`). Responses carries a reasoning model's
   * reasoning across tool rounds and shows its summaries, and some OpenAI
   * models are served there only. Ignored by other providers.
   */
  wireApi?: WireApi;
  /** Connection timeout in milliseconds */
  timeout?: number;
  /**
   * Effective context window for this connection, in tokens. Without it
   * the executor knows a window only when its provider reports one, and
   * nothing compacts ahead of an overflow. Set it for local providers
   * (llama.cpp, lmstudio, ollama), whose window depends on how the server
   * was launched (`-c <n>`).
   */
  contextWindow?: number;
  /**
   * Maximum number of tokens the model may generate per response
   * (the provider `max_tokens` / `max_completion_tokens`). Leave unset
   * to use the executor's provider default (Anthropic & Mistral: 64000;
   * OpenAI: the model maximum). Set this when a provider's default is
   * either too low (the SDK-era Anthropic 4096 truncates large tool-call
   * arguments mid-stream) or higher than you want to pay for.
   */
  maxCompletionTokens?: number;
  /**
   * Maximum number of elements a parallel-enabled Foreach loop may
   * process concurrently on this connection (the batch width of the
   * loop's grouped dispatch). Unset or 1 = sequential. Size it to what
   * the backing server can actually serve in parallel (e.g. llama.cpp
   * `--parallel <n>` slots, a remote provider's rate limits).
   */
  maxParallel?: number;
  /**
   * Input modalities this connection's model accepts, probed by testing the
   * connection when it is added or saved (see `ConnectionService.probeModalities`).
   * Unset means "not probed yet" — the executors then assume the content is
   * acceptable, which is the pre-probe behaviour.
   */
  modalities?: ConnectionModalities;
  /**
   * `false` deactivates the connection without deleting it (out of credit, a
   * server that is down): nothing new runs on it and no picker offers it, but
   * its settings, and the chats that ran on it, stay. Absent means active.
   */
  active?: boolean;
  /** Retry policy for handling connection failures */
  retryPolicy?: RetryPolicy;
  /** Additional provider-specific settings and metadata */
  metadata?: Record<string, unknown> & {
    /** Default language code for speech processing (e.g., 'en-US', 'es-ES') */
    defaultLanguage?: string;
    access?: 'read-only' | 'workspace-write';
    directory?: string;
    /** Default voice for TTS providers */
    defaultVoice?: string;
    /** Path to local model files for local providers */
    modelPath?: string;
    /** Whether to filter profanity in transcriptions */
    profanityFilter?: boolean;
    /** Whether to include word-level timing information */
    enableWordTimeOffsets?: boolean;
    /** Whether to automatically add punctuation */
    enableAutomaticPunctuation?: boolean;
  };
}

/**
 * Runtime connection object
 * Represents an active or inactive connection with its current state
 */
export interface Connection {
  /** Configuration used to create this connection */
  config: ConnectionConfig;
  /** Current status of the connection */
  status: ConnectionStatus;
  /** Timestamp of when the connection was last used */
  lastUsed?: Date;
  /** Error message if the connection is in error state */
  errorMessage?: string;
  /** Health check method to verify connection viability */
  healthCheck(): Promise<boolean>;
}

/** Whether a connection may be used: everything is, unless it was deactivated (`active: false`). */
export function isConnectionActive(connection: Pick<ConnectionConfig, 'active'> | null | undefined): boolean {
  return !!connection && connection.active !== false;
}

export function isAgentProvider(provider: Provider | string | undefined): provider is AgentProvider {
  return provider === 'claude-code' || provider === 'codex';
}

/**
 * A connection an executor can be built on: an LLM provider that is not a CLI
 * (Claude Code, Codex). What a workflow, a persona, a one-shot request and
 * every picker for them need; a CLI connection runs plain chats only.
 */
export function isTextConnection(connection: Pick<ConnectionConfig, 'provider'> | null | undefined): boolean {
  return !!connection && isLLMProvider(connection.provider) && !isAgentProvider(connection.provider);
}

/** The connections a workflow, persona or one-shot picker offers: text connections that are active. */
export function usableTextConnections<T extends Pick<ConnectionConfig, 'provider' | 'active'>>(connections: readonly T[]): T[] {
  return connections.filter((c) => isTextConnection(c) && isConnectionActive(c));
}

/**
 * Where an OpenAI-compatible provider listens when a connection names no
 * base URL. Each ends in `/v1`: the OpenAI SDK appends `/chat/completions`
 * to what it is given.
 */
export const PROVIDER_DEFAULT_BASE_URLS = {
  lmstudio: 'http://127.0.0.1:1234/v1',
  ollama: 'http://127.0.0.1:11434/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  chutes: 'https://llm.chutes.ai/v1',
  openai: 'https://api.openai.com/v1',
} as const satisfies Partial<Record<Provider, string>>;
