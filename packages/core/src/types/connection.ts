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

/**
 * Connections that drive a vendor's own agent (a subscription) rather than an
 * executor of ours. Never an inference backend: `isTextConnection` leaves them
 * out, so no persona, workflow or one-shot request can route through them.
 * The same ids as session-view's `CODING_PROVIDERS`.
 */
export type AgentProvider = 'claude-code' | 'codex' | 'antigravity' | 'mistral-agents';
export type LLMProvider = AgentProvider | 'openai' | 'mistral' | 'gemini' | 'anthropic' | 'openai-compatible';
export type SpeechProvider = 'openai-stt' | 'openai-tts' | 'google-stt' | 'google-tts' | 'gemini-stt' | 'gemini-tts' | 'faster-whisper';
export type Provider = LLMProvider | SpeechProvider;

/** See {@link ConnectionConfig.wireApi}. */
export type WireApi = 'chat' | 'responses';

export function isLLMProvider(provider: Provider) {
  return new Set(['claude-code', 'codex', 'antigravity', 'mistral-agents', 'openai', 'mistral', 'gemini', 'anthropic', 'openai-compatible']).has(provider);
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
  /** Provider name (e.g., 'openai', 'openai-compatible', 'anthropic', 'openai-stt', 'google-tts', etc.) */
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
   * Quiet-stream timeout of the stall watchdog, in milliseconds: how long a
   * streaming response may send nothing before the request is aborted and
   * retried as `[STREAM_STALL]`. Unset derives the window from `timeout`
   * (floored at 60 s). The first-token allowance scales from this value — ×5
   * on a local endpoint, ×2 on a hosted one, with floors of 10 and 2 minutes —
   * so raise it for a slow model or a gateway with a long prefill.
   */
  stallTimeout?: number;
  /**
   * Effective context window for this connection, in tokens. Without it
   * the executor knows a window only when its provider reports one, and
   * nothing compacts ahead of an overflow. Set it for local servers
   * (llama.cpp, LM Studio, Ollama), whose window depends on how the server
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
   * How much may run on this connection at once: elements of a
   * parallel-enabled Foreach loop (the batch width of its grouped
   * dispatch), and workflow runs on the server, where one more waits for
   * another to finish. Unset or 1 = one at a time. Size it to what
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
  /**
   * The text connection that answers while this one cannot (it does not
   * respond, is out of credit, refuses the key, or is deactivated). This one is
   * tested in the background and takes over again once it answers. The
   * fallback may have a fallback of its own.
   */
  fallbackConnectionId?: string;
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

/** How the user knows each agent, and what it is ("the Codex CLI", "the Mistral Vibe ACP CLI"). */
const AGENT_PROVIDER_NAMES: Record<AgentProvider, { label: string; what: string }> = {
  'claude-code': { label: 'Claude Code', what: 'the Claude Code CLI' },
  codex: { label: 'Codex', what: 'the Codex CLI' },
  antigravity: { label: 'Antigravity', what: 'the Antigravity CLI' },
  'mistral-agents': { label: 'Mistral Agents', what: 'the Mistral Vibe ACP CLI' },
};

/** "Codex", "Antigravity": the agent a connection drives, for messages. */
export function agentProviderLabel(provider: AgentProvider): string {
  return AGENT_PROVIDER_NAMES[provider].label;
}

/** "the Codex CLI", "the Mistral Vibe ACP CLI": what a connection runs, for messages. */
export function describeAgentProvider(provider: AgentProvider): string {
  return AGENT_PROVIDER_NAMES[provider].what;
}

export function isAgentProvider(provider: Provider | string | undefined): provider is AgentProvider {
  return provider === 'claude-code' || provider === 'codex' || provider === 'antigravity' || provider === 'mistral-agents';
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

/** A well-known server an `openai-compatible` connection can point at. */
export interface OpenAICompatiblePreset {
  id: string;
  label: string;
  /** Ends in `/v1`: the OpenAI SDK appends `/chat/completions` to what it is given. */
  baseUrl: string;
  /** The server refuses a request without a key. */
  requiresApiKey: boolean;
}

/** The base URLs the connection forms offer for an `openai-compatible` connection, by server name. */
export const OPENAI_COMPATIBLE_PRESETS: readonly OpenAICompatiblePreset[] = [
  { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', requiresApiKey: false },
  { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', requiresApiKey: false },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', requiresApiKey: true },
  { id: 'chutes', label: 'Chutes', baseUrl: 'https://llm.chutes.ai/v1', requiresApiKey: true },
];

const withoutTrailingSlash = (url: string) => url.trim().replace(/\/+$/, '');

/** The preset at this base URL (trailing slashes aside), if any. */
export function openAICompatiblePreset(baseUrl: string | undefined): OpenAICompatiblePreset | undefined {
  if (!baseUrl?.trim()) return undefined;
  const url = withoutTrailingSlash(baseUrl);
  return OPENAI_COMPATIBLE_PRESETS.find((preset) => withoutTrailingSlash(preset.baseUrl) === url);
}

/**
 * Provider types that became `openai-compatible` connections, each read at
 * the preset of the same id. `fixed`: its executor always used that address,
 * whatever base URL the connection held.
 */
const RETIRED_PROVIDERS: Readonly<Record<string, { fixed: boolean }>> = {
  lmstudio: { fixed: false },
  ollama: { fixed: false },
  openrouter: { fixed: true },
  chutes: { fixed: true },
};

/** The retired provider type this names (in any case), if it names one. */
function retiredProvider(provider: unknown): string | undefined {
  const name = typeof provider === 'string' ? provider.toLowerCase() : undefined;
  return name && Object.hasOwn(RETIRED_PROVIDERS, name) ? name : undefined;
}

/** The provider as it is named now: a retired provider type reads as `openai-compatible`. */
export function currentProviderName(provider: string): string {
  return retiredProvider(provider) ? 'openai-compatible' : provider;
}

/**
 * A connection, persona or agent config that names a retired provider type
 * (`lmstudio`, `ollama`, `openrouter`, `chutes`), as the `openai-compatible`
 * connection it ran as: the old provider's address goes in when it names
 * none, and always for OpenRouter and Chutes. Anything else comes back as it is.
 */
export function withCurrentProvider<T extends { provider?: string; baseUrl?: string }>(config: T): T {
  const provider = retiredProvider(config.provider);
  if (!provider) return config;
  const preset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === provider)!;
  const keep = !RETIRED_PROVIDERS[provider].fixed && typeof config.baseUrl === 'string' && config.baseUrl.trim() !== '';
  return { ...config, provider: 'openai-compatible', baseUrl: keep ? config.baseUrl : preset.baseUrl };
}
