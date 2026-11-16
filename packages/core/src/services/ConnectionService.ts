import * as crypto from 'crypto';

import AnthropicLLMExecutor from '../classes/AnthropicLLMExecutor.js';
import GeminiLLMExecutor from '../classes/GeminiLLMExecutor.js';
import type { LLMExecutor } from '../classes/LLMExecutor.js';
import MistralLLMExecutor from '../classes/MistralLLMExecutor.js';
import OpenAILLMExecutor from '../classes/OpenAILLMExecutor.js';
import OpenAIResponsesLLMExecutor from '../classes/OpenAIResponsesLLMExecutor.js';
import { applyReasoningEffort } from '../lib/reasoning-effort.js';
import type {
  ConnectionConfig,
  ConnectionModalities,
  RetryPolicy
} from '../types/connection.js';
import { ConnectionStatus, isAgentProvider, isConnectionActive, isLLMProvider, isTextConnection } from '../types/connection.js';

import {
  applyConnectionAdapters,
  collectAdapterHeaders,
  createAdapterContext,
  resolveConnectionAdapters,
} from './ConnectionAdapters.js';
import { EnvService } from './EnvService.js';
import { FileService } from './FileService.js';

/**
 * Service for managing connection configurations including speech processing providers
 * Provides high-level operations for connection CRUD operations and validation
 * Works with both general LLM connections and speech processing configurations (STT/TTS)
 */
/** A connection the user deactivated was asked to run something. */
export class ConnectionInactiveError extends Error {
  constructor(readonly connection: Pick<ConnectionConfig, 'id' | 'name'>) {
    super(
      `The connection '${connection.name || connection.id}' is deactivated. Activate it in the Connection Editor, ` +
      'or use another connection.',
    );
    this.name = 'ConnectionInactiveError';
    // The server answers it as a refusal with this reason, not as a fault.
    (this as { status?: number }).status = 409;
  }
}

export class AgentConnectionError extends Error {
  readonly status = 409;
  constructor(connection: ConnectionConfig) {
    super(`“${connection.name}” runs the ${connection.provider === 'codex' ? 'Codex' : 'Claude Code'} CLI, so it cannot back a workflow state, a persona or a one-shot request. Pick a text connection for those.`);
    this.name = 'AgentConnectionError';
  }
}

/** A default that names no connection, or a native default that names a CLI or speech connection. Answered 400. */
export class DefaultConnectionError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'DefaultConnectionError';
  }
}

/**
 * Where the native default comes from: chosen as such, the starred default
 * (a text connection), DEFAULT_CONNECTION_ID in the server's environment, the
 * first active text connection on disk, or nothing.
 */
export type NativeDefaultSource = 'native' | 'starred' | 'environment' | 'first-active' | 'none';

export interface NativeDefaultResolution {
  /** The connection chosen as the native default, whether or not it is usable. */
  chosenId: string | null;
  /** The connection one-shot requests, workflows and personas will run on. */
  effectiveId: string | null;
  source: NativeDefaultSource;
}

/** An update that would turn a CLI connection into a text one, or back. Answered 400. */
export class ConnectionKindChangeError extends Error {
  readonly status = 400;
  constructor() {
    super('A connection cannot change between a CLI and a text provider; create a new connection.');
    this.name = 'ConnectionKindChangeError';
  }
}

export class ConnectionService {
  /**
   * Default retry policy configuration
   * Provides sensible defaults for connection retry behavior
   */
  private static readonly DEFAULT_RETRY_POLICY: RetryPolicy = {
    maxRetries: 3,
    initialDelay: 1000,
    maxDelay: 10000,
    backoffMultiplier: 2,
    useJitter: true
  };

  /**
   * Default connection timeout in milliseconds
   */
  private static readonly DEFAULT_TIMEOUT = 30000;

  // ===============================================================================================
  // CRUD OPERATIONS
  // ===============================================================================================

  /**
   * Create a new connection or speech configuration with validation
   * @param config - The connection or speech configuration to create
   * @returns Promise resolving to the created connection or speech configuration
   * @throws Error if validation fails or configuration already exists
   */
  static async createConnection(config: ConnectionConfig): Promise<ConnectionConfig> {
    try {
      // Validate the connection configuration
      const validation = await this.validateConnection(config);
      if (!validation.isValid) {
        throw new Error(`Connection validation failed: ${validation.errors.join(', ')}`);
      }

      // Check if connection ID already exists
      const existingConfig = await this.getConnection(config.id);
      if (existingConfig) {
        throw new Error(`Connection with ID '${config.id}' already exists`);
      }

      // Set default values if not provided
      const completeConfig = this.ensureDefaults(config);

      // Probe which input modalities the model accepts (non-fatal, opt-out)
      // and persist the answer on the connection.
      const probedConfig = await this.attachProbedModalities(completeConfig);

      // Save the connection configuration
      await FileService.saveConnectionConfig(config.id, probedConfig);

      return probedConfig;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to create connection '${config.id}': ${message}`);
    }
  }

  /**
   * Retrieve a connection or speech configuration by ID
   * @param connectionId - The unique identifier of the connection or speech configuration
   * @returns Promise resolving to the connection or speech configuration or null if not found
   */
  static async getConnection(connectionId: string): Promise<ConnectionConfig | null> {
    try {
      if (!connectionId || connectionId.trim() === '') {
        throw new Error('Connection ID cannot be empty');
      }

      return await FileService.loadConnectionConfig(connectionId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to get connection '${connectionId}': ${message}`);
    }
  }

  /**
   * List all available connections and speech configurations
   * @returns Promise resolving to an array of all connection and speech configurations
   */
  static async listConnections(): Promise<ConnectionConfig[]> {
    try {
      const connectionIds = await FileService.listConnectionFiles();
      const connections: ConnectionConfig[] = [];

      for (const connectionId of connectionIds) {
        try {
          const config = await FileService.loadConnectionConfig(connectionId);
          if (config) {
            connections.push(config);
          }
        } catch (error) {
          console.warn(`Failed to load connection '${connectionId}':`, error);
          // Continue with other connections even if one fails
        }
      }

      return connections;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to list connections: ${message}`);
    }
  }

  /**
   * Update an existing connection or speech configuration
   * @param connectionId - The unique identifier of the connection or speech configuration to update
   * @param updates - Partial connection or speech configuration with the fields to update
   * @returns Promise resolving to the updated connection or speech configuration or null if not found
   */
  static async updateConnection(
    connectionId: string,
    updates: Partial<ConnectionConfig>
  ): Promise<ConnectionConfig | null> {
    try {
      if (!connectionId || connectionId.trim() === '') {
        throw new Error('Connection ID cannot be empty');
      }

      // Get the existing connection
      const existingConfig = await this.getConnection(connectionId);
      if (!existingConfig) {
        return null;
      }

      // A chat, persona or workflow pinned to this connection was built for
      // its kind: a text connection turned into a CLI one (or back) leaves
      // every one of them unopenable.
      if (updates.provider !== undefined && isAgentProvider(updates.provider) !== isAgentProvider(existingConfig.provider)) {
        throw new ConnectionKindChangeError();
      }

      // Merge updates with existing configuration. An explicit null for the
      // model or the effort unsets it ("CLI default", "Model default"): the
      // merge alone can only replace a value, never remove one.
      const mergedConfig = { ...existingConfig, ...updates };
      const sent = updates as Record<string, unknown>;
      for (const key of ['model', 'reasoningEffort'] as const) {
        if (sent[key] === null) delete mergedConfig[key];
      }
      // An effort belongs to the model it was chosen for: a CLI connection
      // whose model changes without naming an effort drops the old one, which
      // the new model may not take (every new chat on it was then refused).
      if (isAgentProvider(mergedConfig.provider) && 'model' in sent && !('reasoningEffort' in sent)
        && (mergedConfig.model ?? undefined) !== (existingConfig.model ?? undefined)) {
        delete mergedConfig.reasoningEffort;
      }

      // Validate the updated configuration
      const validation = await this.validateConnection(mergedConfig);
      if (!validation.isValid) {
        throw new Error(`Connection validation failed: ${validation.errors.join(', ')}`);
      }

      // Re-probe modalities when something that could change the answer moved
      // (provider/model/endpoint/key), or when it was never probed.
      const updatedConfig = await this.attachProbedModalities(mergedConfig, existingConfig);

      // Save the updated configuration
      await FileService.saveConnectionConfig(connectionId, updatedConfig);

      return updatedConfig;
    } catch (error) {
      if (error instanceof ConnectionKindChangeError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to update connection '${connectionId}': ${message}`);
    }
  }

  /**
   * Delete a connection or speech configuration by ID
   * @param connectionId - The unique identifier of the connection or speech configuration to delete
   * @returns Promise resolving to true if deleted, false if not found
   */
  /**
   * Activate or deactivate a connection. Saved as is: no validation or
   * capability probe, which would call an endpoint that may be out of credit.
   */
  static async setConnectionActive(connectionId: string, active: boolean): Promise<ConnectionConfig | null> {
    const existing = await this.getConnection(connectionId);
    if (!existing) return null;
    const { active: _previous, ...rest } = existing;
    const next: ConnectionConfig = active ? rest : { ...rest, active: false };
    await FileService.saveConnectionConfig(connectionId, next);
    return next;
  }

  static async deleteConnection(connectionId: string): Promise<boolean> {
    try {
      if (!connectionId || connectionId.trim() === '') {
        throw new Error('Connection ID cannot be empty');
      }

      return await FileService.deleteConnectionConfig(connectionId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to delete connection '${connectionId}': ${message}`);
    }
  }

  // ===============================================================================================
  // VALIDATION METHODS
  // ===============================================================================================

  /**
   * Comprehensive validation of connection or speech configuration
   * @param config - The configuration object to validate
   * @returns Promise resolving to validation result with validity status and error messages
   */
  static async validateConnection(config: unknown): Promise<{ isValid: boolean; errors: string[] }> {
    const errors: string[] = [];

    try {
      // Basic type validation using FileService
      if (!FileService.validateConnectionConfig(config)) {
        errors.push('Configuration does not match ConnectionConfig schema');
        return { isValid: false, errors };
      }

      const connectionConfig = config as ConnectionConfig;

      // Validate required fields
      if (!connectionConfig.id || connectionConfig.id.trim() === '') {
        errors.push('Connection ID is required');
      }

      if (!connectionConfig.name || connectionConfig.name.trim() === '') {
        errors.push('Connection name is required');
      }

      if (!connectionConfig.provider || connectionConfig.provider.trim() === '') {
        errors.push('Provider is required');
      }

      // Validate connection ID format
      if (connectionConfig.id && !/^[a-zA-Z0-9_-]+$/.test(connectionConfig.id)) {
        errors.push('Connection ID must contain only alphanumeric characters, hyphens, and underscores');
      }

      // Validate timeout if provided
      if (connectionConfig.timeout !== undefined && connectionConfig.timeout <= 0) {
        errors.push('Timeout must be a positive number');
      }

      // Validate maxParallel if provided
      if (
        connectionConfig.maxParallel !== undefined &&
        (!Number.isInteger(connectionConfig.maxParallel) || connectionConfig.maxParallel < 1)
      ) {
        errors.push('maxParallel must be a positive integer (1 = sequential)');
      }

      if (connectionConfig.wireApi !== undefined && connectionConfig.wireApi !== 'chat' && connectionConfig.wireApi !== 'responses') {
        errors.push("wireApi must be 'chat' or 'responses'");
      }

      // Validate retry policy if provided
      if (connectionConfig.retryPolicy) {
        const retryPolicy = connectionConfig.retryPolicy;
        if (retryPolicy.maxRetries < 0) {
          errors.push('maxRetries must be non-negative');
        }
        if (retryPolicy.initialDelay < 0) {
          errors.push('initialDelay must be non-negative');
        }
        if (retryPolicy.maxDelay < 0) {
          errors.push('maxDelay must be non-negative');
        }
        if (retryPolicy.backoffMultiplier <= 0) {
          errors.push('backoffMultiplier must be positive');
        }
        if (retryPolicy.maxDelay < retryPolicy.initialDelay) {
          errors.push('maxDelay must be greater than or equal to initialDelay');
        }
      }

      // Provider-specific validations
      await this.validateProviderSpecific(config as ConnectionConfig, errors);

      return { isValid: errors.length === 0, errors };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`Validation error: ${message}`);
      return { isValid: false, errors };
    }
  }

  /**
   * Generate unique connection IDs
   * @param name - The human-readable name for the connection
   * @returns A unique connection ID based on the name
   */
  static generateConnectionId(name: string): string {
    if (!name || name.trim() === '') {
      throw new Error('Connection name is required for ID generation');
    }

    // Create a base ID from the name
    const baseId = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');

    // Add a short hash for uniqueness
    const hash = crypto.createHash('md5')
      .update(name + Date.now().toString())
      .digest('hex')
      .substring(0, 6);

    return `${baseId}-${hash}`;
  }

  /**
   * Test connection or speech configuration viability (placeholder implementation)
   * @param config - The connection or speech configuration to test
   * @returns Promise resolving to test result with success status and error message if failed
   */
  /**
   * Live end-to-end connection test: builds the executor exactly as a real
   * run would (same provider, base URL, model, and generation params) and
   * sends a tiny prompt to the endpoint, then confirms the model actually
   * answers. This exercises the whole path — reachability, auth, the model
   * name, and that the endpoint speaks the expected protocol — rather than
   * just validating the config shape. Bounded by a timeout so an
   * unreachable or hung endpoint fails fast instead of blocking the UI.
   *
   * `response` (on success) is a short preview of the model's reply so the
   * caller can show proof-of-life rather than a bare "OK".
   */
  static async testConnection(
    config: ConnectionConfig,
    options?: { probeModalities?: boolean },
  ): Promise<{ success: boolean; error?: string; response?: string; modalities?: ConnectionModalities }> {
    if (isAgentProvider(config.provider)) throw new AgentConnectionError(config);
    // Basic shape validation first — a malformed config can't be tested.
    const validation = await this.validateConnection(config);
    if (!validation.isValid) {
      return {
        success: false,
        error: `Configuration validation failed: ${validation.errors.join(', ')}`,
      };
    }

    let executor: LLMExecutor;
    try {
      executor = await this.createExecutor(config);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { success: false, error: `Could not initialise the ${config.provider} client: ${message}` };
    }

    const TEST_PROMPT =
      'This is an automated connectivity check. Reply with just the word: OK';
    const TIMEOUT_MS = 30000;

    try {
      const response = await Promise.race([
        executor.execute(TEST_PROMPT),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`No response within ${TIMEOUT_MS / 1000}s (endpoint unreachable or too slow)`)),
            TIMEOUT_MS,
          ),
        ),
      ]);

      // A returned Response means the endpoint accepted the request and the
      // model produced a completion. Prefer visible content; fall back to
      // the reasoning channel for models that answer a trivial prompt there.
      const content = (response?.content ?? '').trim();
      const thinking = (response?.thinking ?? '').trim();
      const reply = content || thinking;
      if (!reply) {
        return {
          success: false,
          error:
            'The endpoint accepted the request but the model returned an empty response. Check the model name and that it is a chat/completions model.',
        };
      }
      // The endpoint answered a text prompt, so it is live — now ask which
      // input modalities the model accepts (image, and audio where the
      // provider's format allows it). Opt-out via `probeModalities: false`.
      if (options?.probeModalities === false) {
        return { success: true, response: reply.length > 200 ? `${reply.slice(0, 200)}…` : reply };
      }
      const modalities = await this.probeModalities(config).catch(() => undefined);
      return {
        success: true,
        response: reply.length > 200 ? `${reply.slice(0, 200)}…` : reply,
        ...(modalities ? { modalities } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { success: false, error: message };
    }
  }

  // ===============================================================================================
  // INPUT-MODALITY PROBING
  // ===============================================================================================

  /** A 1×1 PNG — the smallest valid image payload (~70 bytes base64). */
  private static readonly TINY_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  /** A one-sample 8-bit PCM WAV — the smallest valid audio payload. */
  private static tinyWavBase64(): string {
    const sampleRate = 8000;
    const data = Buffer.alloc(1, 128);
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + data.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(1, 22); // mono
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate, 28); // byte rate
    header.writeUInt16LE(1, 32); // block align
    header.writeUInt16LE(8, 34); // bits per sample
    header.write('data', 36);
    header.writeUInt32LE(data.length, 40);
    return Buffer.concat([header, data]).toString('base64');
  }

  /**
   * Ask the model which input modalities it accepts by actually SENDING one
   * of each. The distinction that matters: a 4xx that names the content is a
   * verdict ("this model cannot see"), while a 5xx, a timeout or a network
   * error is NOT — collapsing them would record a working endpoint as
   * text-only. Unknown answers stay `undefined`.
   */
  static async probeModalities(config: ConnectionConfig): Promise<ConnectionModalities> {
    if (isAgentProvider(config.provider)) return { image: false, audio: false, source: 'manual', detail: 'The CLI is sent text only; attachments are not passed to it.' };
    const provider = config.provider.toLowerCase();
    const probedAt = new Date().toISOString();

    // Speech providers have no chat modalities at all.
    if (!isLLMProvider(config.provider)) {
      return { probedAt, source: 'catalog' };
    }

    // Catalog answers for what our own stack cannot render: recording
    // image:true for Mistral (whose converter is text-only by design) would
    // be a lie, and Anthropic's Messages API has no audio input.
    if (provider === 'mistral') {
      return {
        image: false,
        audio: false,
        probedAt,
        source: 'catalog',
        detail: 'The Mistral executor renders text-only message content.',
      };
    }

    let executor: LLMExecutor;
    try {
      executor = await this.createExecutor(config);
    } catch {
      return { probedAt, source: 'probe' };
    }

    const modalities: ConnectionModalities = { probedAt, source: 'probe' };
    modalities.image = await this.probeOneModality(executor, {
      images: [{ data: this.TINY_PNG_BASE64, mimeType: 'image/png' }],
    });
    // Neither Anthropic's Messages API nor OpenAI's Responses API takes audio input.
    if (provider === 'anthropic' || config.wireApi === 'responses') {
      modalities.audio = false;
    } else {
      modalities.audio = await this.probeOneModality(executor, {
        audio: [{ data: this.tinyWavBase64(), mimeType: 'audio/wav' }],
      });
    }
    return modalities;
  }

  /**
   * One modality probe: send a trivial prompt carrying the content and read
   * the verdict off the outcome. `true` = accepted, `false` = refused with a
   * client error, `undefined` = unknown (endpoint trouble).
   */
  private static async probeOneModality(
    executor: LLMExecutor,
    attachments: { images?: Array<{ data: string; mimeType: string }>; audio?: Array<{ data: string; mimeType: string }> },
  ): Promise<boolean | undefined> {
    const PROBE_TIMEOUT_MS = 15000;
    try {
      const response = await Promise.race([
        executor.execute('Reply with just: OK', attachments),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`modality probe timed out after ${PROBE_TIMEOUT_MS / 1000}s`)), PROBE_TIMEOUT_MS),
        ),
      ]);
      const reply = (response?.content ?? '').trim() || (response?.thinking ?? '').trim();
      return reply.length > 0;
    } catch (error) {
      const err = error as { status?: number; message?: string };
      if (typeof err.status === 'number' && err.status >= 400 && err.status < 500) {
        // The endpoint understood the request and refused the content.
        return false;
      }
      const message = err.message ?? String(error);
      if (/image|vision|multimodal|audio|modality|content part|invalid_type|unsupported|bad request/i.test(message)) {
        return false;
      }
      return undefined;
    }
  }

  /**
   * Probe-and-attach for the save paths. Never blocks a save: any failure
   * leaves the config untouched. Opt out per-connection with
   * `metadata.skipCapabilityProbe`, or globally with
   * `SYNDATIS_SKIP_CAPABILITY_PROBE=1`.
   */
  private static async attachProbedModalities(
    config: ConnectionConfig,
    existing?: ConnectionConfig | null,
  ): Promise<ConnectionConfig> {
    if (!isLLMProvider(config.provider)) return config;
    if (config.metadata?.skipCapabilityProbe === true) return config;
    if (process.env.SYNDATIS_SKIP_CAPABILITY_PROBE === '1') return config;
    // On update, re-probe only when something that could change the answer
    // moved — otherwise a rename would re-run two network round trips.
    if (existing?.modalities?.probedAt) {
      const moved =
        existing.provider !== config.provider ||
        existing.model !== config.model ||
        existing.baseUrl !== config.baseUrl ||
        existing.apiKey !== config.apiKey;
      if (!moved) return config;
    }
    try {
      const modalities = await this.probeModalities(config);
      return { ...config, modalities };
    } catch {
      return config;
    }
  }

  // ===============================================================================================
  // UTILITY METHODS
  // ===============================================================================================

  /**
   * Filter connections and speech configurations by provider
   * @param provider - The provider name to filter by
   * @returns Promise resolving to an array of connections and speech configurations for the specified provider
   */
  static async getConnectionsByProvider(provider: string): Promise<ConnectionConfig[]> {
    try {
      const allConnections = await this.listConnections();
      return allConnections.filter(connection =>
        connection.provider.toLowerCase() === provider.toLowerCase()
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to get connections for provider '${provider}': ${message}`);
    }
  }

  /**
   * Create LLMExecutor instance for a specific connection
   * @param connectionConfig - Connection configuration
   * @returns Promise resolving to configured LLMExecutor
   */
  static async createExecutor(
    connectionConfig: ConnectionConfig,
    options?: {
      /**
       * Stable conversation id for provider quirks that need one (see
       * AdapterContext.sessionId). Pass the run's own id when rebuilding an
       * executor for a resumed conversation; omit for a fresh one.
       */
      sessionId?: string;
      /**
       * Build it although the connection is deactivated: a chat on one is
       * still opened (to be moved elsewhere); its turns refuse instead.
       */
      allowInactive?: boolean;
    },
  ): Promise<LLMExecutor> {
    if (isAgentProvider(connectionConfig.provider)) throw new AgentConnectionError(connectionConfig);
    if (!options?.allowInactive && !isConnectionActive(connectionConfig)) throw new ConnectionInactiveError(connectionConfig);
    try {
      const provider = connectionConfig.provider.toLowerCase();

      // Provider quirks are declared as adapters rather than executor
      // subclasses; headers must be collected first because SDK clients take
      // their defaults at construction.
      const adapters = resolveConnectionAdapters(connectionConfig);
      const adapterContext = createAdapterContext(connectionConfig, options?.sessionId);
      const headers = collectAdapterHeaders(connectionConfig, adapterContext, adapters);
      const clientOptions = Object.keys(headers).length > 0 ? { headers } : undefined;

      let executor: LLMExecutor;
      const OpenAIExecutor = connectionConfig.wireApi === 'responses' ? OpenAIResponsesLLMExecutor : OpenAILLMExecutor;

      switch (provider) {
        case 'openai':
        case 'openai-compatible':
          executor = new OpenAIExecutor(
            connectionConfig.baseUrl || undefined,
            connectionConfig.apiKey,
            clientOptions
          );
          break;

        case 'mistral':
          executor = new MistralLLMExecutor(connectionConfig.apiKey);
          break;

        case 'ollama':
          // Ollama speaks OpenAI-compatible on /v1.
          executor = new OpenAIExecutor(
            connectionConfig.baseUrl || 'http://127.0.0.1:11434/v1',
            connectionConfig.apiKey || 'ollama',
            clientOptions,
          );
          break;

        case 'lmstudio':
          // LMStudio speaks OpenAI-compatible.
          executor = new OpenAIExecutor(
            connectionConfig.baseUrl || 'http://127.0.0.1:1234/v1',
            connectionConfig.apiKey || 'lm-studio',
            clientOptions,
          );
          break;

        case 'gemini':
          executor = new GeminiLLMExecutor(connectionConfig.apiKey);
          break;

        case 'anthropic':
          // baseUrl is optional for Anthropic — when set it points the SDK at
          // a custom Anthropic-compatible endpoint (proxy / gateway / self-host)
          // instead of api.anthropic.com.
          executor = new AnthropicLLMExecutor(
            connectionConfig.apiKey,
            connectionConfig.baseUrl || undefined,
            clientOptions,
          );
          break;

        case 'openrouter':
          executor = new OpenAIExecutor('https://openrouter.ai/api/v1', connectionConfig.apiKey, clientOptions);
          break;

        case 'chutes':
          executor = new OpenAIExecutor('https://llm.chutes.ai/v1', connectionConfig.apiKey, clientOptions);
          break;

        default:
          throw new Error(`Unsupported provider: ${connectionConfig.provider}`);
      }

      // Configure the executor with connection settings
      if (connectionConfig.model) {
        executor.setModel(connectionConfig.model);
      }

      // Wire the connection's timeout into the streaming stall watchdog
      // (OpenAI-family executors). NOT passed as the SDK request timeout —
      // that would abort slow-but-legitimate local-model prefills; instead
      // it bounds the gap between streamed chunks so a stalled stream or a
      // wedged proxy (Lemonade StreamingProxy) aborts + retries instead of
      // hanging the workflow forever.
      executor.setRetryPolicy?.(connectionConfig.retryPolicy ?? this.DEFAULT_RETRY_POLICY);
      if (executor instanceof OpenAILLMExecutor) {
        executor.setStreamStallTimeout(connectionConfig.timeout);
      }

      // Apply a user-declared context window when present. Without
      // this, `checkContextLimit` falls back to the hardcoded model
      // name lookup and returns infinity for any model it doesn't
      // recognise — which means local-llama / lmstudio / ollama runs
      // never trip the proactive compaction trigger.
      if (
        typeof connectionConfig.contextWindow === 'number' &&
        Number.isFinite(connectionConfig.contextWindow) &&
        connectionConfig.contextWindow > 0
      ) {
        executor.setMaxContextSize(connectionConfig.contextWindow);
      }

      // Record the probed input modalities so the executor can gate content
      // the model cannot accept (an image sent to a text-only model is a
      // provider 400; the gate strips it with a note instead). Mirrors the
      // contextWindow consumption above: unset means "not probed", and the
      // executor then assumes the content is acceptable.
      if (connectionConfig.modalities) {
        executor.setModalities?.(connectionConfig.modalities);
      }

    // Set reasonable defaults for generation. NOTE: max_completion_tokens
    // is only set when the connection explicitly declares one — the old
    // unconditional 4096 silently capped EVERY provider's output (and
    // overrode each executor's own, higher default, e.g. Anthropic/Mistral
    // 64000), truncating large tool-call arguments mid-stream. Unset →
    // the executor's provider default governs.
    // Mistral gets no sampling defaults: each model has its own
    // (`defaultModelTemperature`: 0.3 for Large 3, 1.0 for the reasoning
    // models), and 0.7 / top-p 0.9 overrode both.
         executor.setParams({
           ...(connectionConfig.provider === 'mistral' ? {} : { temperature: 0.7, top_p: 0.9 }),
           ...(typeof connectionConfig.maxCompletionTokens === 'number' && connectionConfig.maxCompletionTokens > 0
             ? { max_completion_tokens: connectionConfig.maxCompletionTokens }
             : {}),
         });

      applyReasoningEffort(executor, connectionConfig.provider, connectionConfig.reasoningEffort);

      // Enforce tool response size limit to prevent context overflow
      executor.setToolResponseLimit(15000);

      // Belt-and-braces: explicitly enable token tracking on every
      // executor we hand out. The base class already defaults this on,
      // but the call here protects against an executor subclass that
      // overrides the default for its own reasons — production
      // workflows always want the usage figures (UI badge, context-
      // limit checks, calibration store).
      executor.setTokenTrackingEnabled(true);

      // Adapter adjustments run last so a quirk can override any default set
      // above rather than being clobbered by it.
      applyConnectionAdapters(executor, connectionConfig, adapterContext, adapters);

      return executor;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to create executor for connection '${connectionConfig.name}': ${message}`);
    }
  }

  // ===============================================================================================
  // DEFAULT CONNECTION RESOLUTION
  // ===============================================================================================

  /**
   * Read DEFAULT_CONNECTION_ID from ~/.synagent/.env (falling back to
   * process.env). Returns undefined if unset.
   */
  static getDefaultConnectionId(): string | undefined {
    return EnvService.get('DEFAULT_CONNECTION_ID');
  }

  /**
   * Set (or, with `id === null`, clear) DEFAULT_CONNECTION_ID in
   * ~/.synagent/.env. When setting, the connection must exist. Used by the
   * "star a connection as default" affordance in the Connection Editor and
   * as the connection the server uses for housekeeping generation (titles,
   * iterative progress narration, …).
   */
  static async setDefaultConnectionId(id: string | null): Promise<void> {
    if (id !== null) {
      const existing = await this.getConnection(id);
      if (!existing) {
        throw new DefaultConnectionError(`Cannot set default connection: no connection with id '${id}' exists.`);
      }
    }
    EnvService.set('DEFAULT_CONNECTION_ID', id);
  }

  /**
   * The default native connection, DEFAULT_NATIVE_CONNECTION_ID in
   * ~/.synagent/.env: what workflows, personas and one-shot requests (titles,
   * progress updates, status reports) run on. It is chosen apart from the
   * starred default because that one may be a Claude Code or Codex connection,
   * which cannot answer them. Unset, they fall back to the starred default when
   * it is a text connection, then to the first active text connection on disk.
   */
  static getDefaultNativeConnectionId(): string | undefined {
    return EnvService.get('DEFAULT_NATIVE_CONNECTION_ID');
  }

  /** Set (or, with `id === null`, clear) the default native connection. It must be a text connection. */
  static async setDefaultNativeConnectionId(id: string | null): Promise<void> {
    if (id !== null) {
      const existing = await this.getConnection(id);
      if (!existing) {
        throw new DefaultConnectionError(`Cannot set the default native connection: no connection with id '${id}' exists.`);
      }
      if (!isTextConnection(existing)) {
        throw new DefaultConnectionError(
          isAgentProvider(existing.provider)
            ? `“${existing.name}” runs the ${existing.provider === 'codex' ? 'Codex' : 'Claude Code'} CLI, which cannot answer one-shot requests; pick a text connection as the native default.`
            : `“${existing.name}” is not a text connection; pick a text connection as the native default.`,
        );
      }
    }
    EnvService.set('DEFAULT_NATIVE_CONNECTION_ID', id);
  }

  /** Which connection workflows, personas and one-shot requests run on, and why that one. */
  static async resolveDefaultNative(): Promise<NativeDefaultResolution> {
    const chosenId = this.getDefaultNativeConnectionId() ?? null;
    const usable = async (id: string | undefined) => {
      if (!id) return false;
      const connection = await this.getConnection(id);
      return !!connection && isConnectionActive(connection) && isTextConnection(connection);
    };
    const candidates: Array<[string | undefined, NativeDefaultSource]> = [
      [chosenId ?? undefined, 'native'],
      [this.getDefaultConnectionId(), 'starred'],
      [process.env.DEFAULT_CONNECTION_ID, 'environment'],
    ];
    const tried = new Set<string>();
    for (const [id, source] of candidates) {
      if (!id || tried.has(id)) continue;
      tried.add(id);
      if (await usable(id)) return { chosenId, effectiveId: id, source };
    }
    const first = (await this.listConnections()).find((c) => isConnectionActive(c) && isTextConnection(c));
    return first
      ? { chosenId, effectiveId: first.id, source: 'first-active' }
      : { chosenId, effectiveId: null, source: 'none' };
  }

  /** Active text default for workflows, personas and one-shot requests. */
  static async getDefaultExecutorConnectionId(): Promise<string | undefined> {
    return (await this.resolveDefaultNative()).effectiveId ?? undefined;
  }

  static async createDefaultExecutor(): Promise<LLMExecutor> {
    const id = await this.getDefaultExecutorConnectionId();
    if (!id) {
      throw new Error(
        'No active text connection is configured. Add one for workflows, personas and one-shot requests.',
      );
    }
    const config = await this.getConnection(id);
    if (!config) {
      throw new Error(`DEFAULT_CONNECTION_ID points to '${id}', but no connection with that id exists in ~/.synagent/connections/.`);
    }
    return this.createExecutor(config);
  }

  /**
   * Get connection summary information
   * @param connectionId - The unique identifier of the connection
   * @returns Promise resolving to connection summary or null if not found
   */
  static async getConnectionSummary(connectionId: string): Promise<{ id: string; name: string; provider: string; status: ConnectionStatus } | null> {
    try {
      const config = await this.getConnection(connectionId);
      if (!config) {
        return null;
      }

      // Determine status (placeholder - in real implementation this would check actual connection state)
      const status = ConnectionStatus.INACTIVE;

      return {
        id: config.id,
        name: config.name,
        provider: config.provider,
        status
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to get connection summary for '${connectionId}': ${message}`);
    }
  }

  /**
   * Export connection as JSON string
   * @param connectionId - The unique identifier of the connection to export
   * @returns Promise resolving to JSON string representation of the connection
   */
  static async exportConnection(connectionId: string): Promise<string> {
    try {
      const config = await this.getConnection(connectionId);
      if (!config) {
        throw new Error(`Connection '${connectionId}' not found`);
      }

      return JSON.stringify(config, null, 2);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to export connection '${connectionId}': ${message}`);
    }
  }

  /**
   * Import connection from JSON string
   * @param connectionData - JSON string representation of the connection
   * @returns Promise resolving to the imported connection configuration
   */
  static async importConnection(connectionData: string): Promise<ConnectionConfig> {
    try {
      if (!connectionData || connectionData.trim() === '') {
        throw new Error('Connection data cannot be empty');
      }

      let parsedConfig: unknown;
      try {
        parsedConfig = JSON.parse(connectionData);
      } catch (_parseError) {
        throw new Error('Invalid JSON format in connection data:' + JSON.stringify(_parseError));
      }

      // Validate the parsed configuration
      const validation = await this.validateConnection(parsedConfig);
      if (!validation.isValid) {
        throw new Error(`Invalid connection configuration: ${validation.errors.join(', ')}`);
      }

      const config = parsedConfig as ConnectionConfig;

      // Check if connection ID already exists
      const existingConfig = await this.getConnection(config.id);
      if (existingConfig) {
        // Generate a new ID to avoid conflicts
        config.id = this.generateConnectionId(`${config.name}_imported`);
      }

      return await this.createConnection(config);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to import connection: ${message}`);
    }
  }

  // ===============================================================================================
  // CONNECTION MANAGEMENT METHODS
  // ===============================================================================================

  /**
   * Duplicate an existing connection
   * @param connectionId - The unique identifier of the connection to duplicate
   * @param newName - Optional new name for the duplicated connection
   * @returns Promise resolving to the duplicated connection configuration or null if source not found
   */
  static async duplicateConnection(
    connectionId: string,
    newName?: string
  ): Promise<ConnectionConfig | null> {
    try {
      const sourceConfig = await this.getConnection(connectionId);
      if (!sourceConfig) {
        return null;
      }

      // Create a copy of the configuration
      const duplicatedConfig = {
        ...sourceConfig,
        id: '', // Will be set by createConnection
        name: newName || `${sourceConfig.name} (Copy)`
      };

      // Generate a new unique ID
      duplicatedConfig.id = this.generateConnectionId(duplicatedConfig.name);

      return await this.createConnection(duplicatedConfig);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to duplicate connection '${connectionId}': ${message}`);
    }
  }

  /**
   * Migrate from legacy single-connection format
   * @param legacyConfig - The legacy configuration object
   * @returns Promise resolving to the migrated connection configuration
   */
  static async migrateLegacyConfig(legacyConfig: any): Promise<ConnectionConfig> {
    try {
      if (!legacyConfig || typeof legacyConfig !== 'object') {
        throw new Error('Legacy configuration must be an object');
      }

      // Extract connection information from legacy format
      const migratedConfig: ConnectionConfig = {
        id: legacyConfig.connectionId || legacyConfig.id || this.generateConnectionId('migrated-connection'),
        name: legacyConfig.connectionName || legacyConfig.name || 'Migrated Connection',
        provider: legacyConfig.provider || 'unknown',
        baseUrl: legacyConfig.baseUrl,
        apiKey: legacyConfig.apiKey,
        model: legacyConfig.model,
        timeout: legacyConfig.timeout || this.DEFAULT_TIMEOUT,
        retryPolicy: legacyConfig.retryPolicy || this.DEFAULT_RETRY_POLICY,
        metadata: {
          migrated: true,
          migrationDate: new Date().toISOString(),
          originalConfig: legacyConfig
        }
      };

      // Validate the migrated configuration
      const validation = await this.validateConnection(migratedConfig);
      if (!validation.isValid) {
        throw new Error(`Migration failed validation: ${validation.errors.join(', ')}`);
      }

      return migratedConfig;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to migrate legacy configuration: ${message}`);
    }
  }

  // ===============================================================================================
  // PRIVATE HELPER METHODS
  // ===============================================================================================

  /**
   * Ensure default values are set for optional configuration fields
   * @param config - The connection configuration
   * @returns Connection configuration with default values applied
   */
  private static ensureDefaults(config: ConnectionConfig): ConnectionConfig {
    return {
      ...config,
      timeout: config.timeout ?? this.DEFAULT_TIMEOUT,
      retryPolicy: config.retryPolicy ?? { ...this.DEFAULT_RETRY_POLICY }
    };
  }

  /**
   * Provider-specific validation logic
   * @param config - The connection configuration
   * @param errors - Array to collect validation errors
   */
  private static async validateProviderSpecific(config: ConnectionConfig, errors: string[]): Promise<void> {
    const provider = config.provider.toLowerCase();

    if (isAgentProvider(config.provider)) {
      if (config.model !== undefined && (typeof config.model !== 'string' || !config.model.trim() || config.model.length > 200)) errors.push('Model must be a non-empty identifier of at most 200 characters.');
      if (config.reasoningEffort !== undefined && (typeof config.reasoningEffort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(config.reasoningEffort))) errors.push('Invalid effort level.');
      if (config.metadata?.access !== undefined && !['read-only', 'workspace-write'].includes(config.metadata.access)) errors.push('Invalid coding task access.');
      if (config.metadata?.directory !== undefined && typeof config.metadata.directory !== 'string') errors.push('Directory must be a string.');
      return;
    }

    // Check if this is a speech provider
    const isSpeechProvider = [
      'openai-stt', 'openai-tts',
      'google-stt', 'google-tts',
      'gemini-stt', 'gemini-tts',
      'faster-whisper'
    ].includes(provider);

    if (isSpeechProvider) {
      // Speech provider validation
      switch (provider) {
        case 'openai-stt':
          if (!config.apiKey) {
            errors.push('OpenAI STT connections require an API key');
          }
          if (!config.model) {
            config.model = 'whisper-1'; // Default model
          }
          break;

        case 'openai-tts':
          if (!config.apiKey) {
            errors.push('OpenAI TTS connections require an API key');
          }
          if (!config.model) {
            config.model = 'tts-1'; // Default model
          }
          break;

        case 'google-stt':
          if (!config.apiKey) {
            errors.push('Google STT connections require an API key');
          }
          if (!config.baseUrl) {
            config.baseUrl = 'https://speech.googleapis.com/v1'; // Default base URL
          }
          break;

        case 'google-tts':
          if (!config.apiKey) {
            errors.push('Google TTS connections require an API key');
          }
          if (!config.baseUrl) {
            config.baseUrl = 'https://texttospeech.googleapis.com/v1'; // Default base URL
          }
          break;

        case 'gemini-stt':
          if (!config.apiKey) {
            errors.push('Gemini STT connections require an API key');
          }
          break;

        case 'gemini-tts':
          if (!config.apiKey) {
            errors.push('Gemini TTS connections require an API key');
          }
          break;

        case 'faster-whisper':
          // Local provider, no API key required
          if (!config.metadata?.modelPath) {
            errors.push('Faster-Whisper connections require a modelPath in metadata');
          }
          break;

        default:
          // For unknown speech providers, just ensure basic requirements are met
          console.warn(`Unknown speech provider '${config.provider}' - skipping provider-specific validation`);
      }
    } else {
      // Regular LLM provider validation
      switch (provider) {
        case 'openai':
          if (!config.apiKey) {
            errors.push('OpenAI connections require an API key');
          }
          if (!config.model) {
            config.model = 'gpt-5'; // Default model
          }
          break;

        case 'openai-compatible':
          if (!config.apiKey) {
            errors.push('OpenAI Compatible connections require an API key');
          }
          if (!config.baseUrl) {
            errors.push('OpenAI Compatible connections require a base URL');
          }
          if (!config.model) {
            errors.push('OpenAI Compatible connections require a model name');
          }
          break;

        case 'mistral':
          if (!config.apiKey) {
            errors.push('Mistral connections require an API key');
          }
          if (!config.model) {
            config.model = 'mistral-large-latest'; // Default model
          }
          break;

        case 'ollama':
        case 'lmstudio':
          if (!config.baseUrl) {
            errors.push(`${config.provider} connections require a base URL`);
          }
          if (!config.model) {
            errors.push(`${config.provider} connections require a model name`);
          }
          break;

        case 'gemini':
          if (!config.apiKey) {
            errors.push('Gemini connections require an API key');
          }
          if (!config.model) {
            config.model = 'gemini-2.0-flash-001'; // Default model
          }
          break;

        case 'anthropic':
          if (!config.apiKey) {
            errors.push('Anthropic connections require an API key');
          }
          if (!config.model) {
            config.model = 'claude-3-5-sonnet-20241022'; // Default model
          }
          break;

        case 'openrouter':
          if (!config.apiKey) {
            errors.push('OpenRouter connections require an API key');
          }
          if (!config.model) {
            config.model = 'openai/gpt-4'; // Default model
          }
          break;

        case 'chutes':
          if (!config.apiKey) {
            errors.push('Chutes connections require an API key');
          }
          if (!config.model) {
            config.model = 'llama3.1-8b'; // Default model
          }
          break;

        default:
          // For unknown providers, just ensure basic requirements are met
          console.warn(`Unknown provider '${config.provider}' - skipping provider-specific validation`);
      }
    }
  }
}
