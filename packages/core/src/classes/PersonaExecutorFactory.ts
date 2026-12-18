import * as fsPromises from 'fs/promises';
import * as path from 'path';

import AnthropicLLMExecutor from '../classes/AnthropicLLMExecutor.js';
import BaseLLMExecutor from '../classes/BaseLLMExecutor.js';
import GeminiLLMExecutor from '../classes/GeminiLLMExecutor.js';
import { LLMExecutor } from '../classes/LLMExecutor.js';
import { MCPClientWrapper } from '../classes/MCPClientWrapper.js';
import MistralLLMExecutor from '../classes/MistralLLMExecutor.js';
import OpenAILLMExecutor, { PLACEHOLDER_API_KEY } from '../classes/OpenAILLMExecutor.js';
import { createToolHandler } from '../lib/createToolHandler.js';
import {
  applyConnectionAdapters,
  collectAdapterHeaders,
  createAdapterContext,
} from '../services/ConnectionAdapters.js';
import { AgentConnectionError, ConnectionService } from '../services/ConnectionService.js';
import { PersonaService } from '../services/PersonaService.js';
import { AgentConfig } from '../types/agent.js'
import { isAgentProvider, withCurrentProvider, type ConnectionConfig, type LLMProvider, type SpeechProvider } from '../types/connection.js';

export type PersonaConfig = {
  systemPrompt?: string,
  promptFile?: string,
  /** The connection the persona runs on. */
  connectionId?: string,
  /** A legacy inline connection, for personas written before connection ids. */
  config?: {
    provider: string,
    baseUrl?: string,
    apiKey?: string,
    model?: string
  },
  toolHandler?: string,
  mcpServers?: string[]
}

export class PersonaExecutorFactory {
  /**
   * Creates an LLMExecutor configured for a specific persona.
   *
   * A persona (raw persona JSON, the shape a workflow run wraps its
   * connection in) is built through `ConnectionService.createExecutor`, as
   * every chat is: its wire API, retry policy, stall watchdog, modality
   * gate, sampling defaults, reasoning effort and adapters, and its refusal
   * of a deactivated connection. Only the persona's prompt, tools and tool
   * handler are applied here. A legacy `AgentConfig` (the server's own
   * agent handlers) keeps the provider switch below.
   *
   * @param personaConfig The persona configuration (either AgentConfig or raw persona JSON)
   * @param mcpWrapper Initialized MCP client wrapper
   * @param personaFilePath (optional) Path to the persona JSON file, for a prompt file kept beside it
   */
  static async createExecutor(
    personaConfig: AgentConfig | Record<string, unknown>,
    mcpWrapper: MCPClientWrapper,
    personaFilePath?: string,
  ): Promise<LLMExecutor> {
    if (!this.isAgentConfig(personaConfig)) {
      const persona = personaConfig as PersonaConfig;
      if (!(await this.validatePersonaConfig(persona))) {
        throw new Error('Invalid persona configuration. Must have either connectionId or legacy config.');
      }
      const connectionConfig = await this.resolveConnectionForPersona(persona);
      if (!connectionConfig) {
        throw new Error('Failed to resolve connection configuration for persona. No valid connectionId or legacy config found.');
      }
      const config = await this.convertPersonaToAgentConfigFromConnection(persona, connectionConfig, personaFilePath);
      const executor = await ConnectionService.createExecutor(this.withEnvironment(connectionConfig));
      executor.setSystemPrompt(config.systemPrompt);
      this.addToolsFromMCP(executor, config, mcpWrapper);
      this.applyToolHandler(executor, config);
      return executor;
    }

    // An agent config (llm_config.json, agent-handlers.json) may name a retired provider type.
    const config = withCurrentProvider(personaConfig);
    let executor: BaseLLMExecutor;
    const provider = config.provider || 'openai';

    // A CLI connection (Claude Code, Codex) has no executor. Refused here,
    // before any client is built: the switch below would turn it into an
    // OpenAI executor pointed at api.openai.com.
    if (isAgentProvider(provider)) {
      throw new AgentConnectionError({ name: provider, provider } as ConnectionConfig);
    }

    // Provider quirks apply here too: an endpoint whose adapter supplies a
    // required header gets a client without it otherwise.
    const adapterConfig = config as unknown as ConnectionConfig;
     const adapterContext = createAdapterContext(adapterConfig);
     const adapterHeaders = collectAdapterHeaders(adapterConfig, adapterContext);
     const clientOptions =
       Object.keys(adapterHeaders).length > 0 ? { headers: adapterHeaders } : undefined;

     try {
       switch (provider) {
         case 'mistral':
           executor = new MistralLLMExecutor(config.apiKey);
           break;
         case 'anthropic':
           // Anthropic's own executor: an OpenAI one would send OpenAI-shaped
           // requests to a custom Anthropic endpoint.
           executor = new AnthropicLLMExecutor(config.apiKey, config.baseUrl, clientOptions);
           break;
         case 'gemini':
           executor = new GeminiLLMExecutor(config.apiKey);
           break;
         case 'openai-compatible':
           // A server that takes no key (LM Studio, Ollama, llama.cpp) gets a
           // placeholder, never OPENAI_API_KEY from the environment.
           executor = new OpenAILLMExecutor(config.baseUrl, config.apiKey || PLACEHOLDER_API_KEY, clientOptions);
           break;
         case 'openai':
         default:
           // OpenAI and anything else OpenAI-shaped share the OpenAI
           // executor; config.baseUrl selects the endpoint.
           executor = new OpenAILLMExecutor(config.baseUrl, config.apiKey, clientOptions);
       }
     } catch (error) {
       const message = error instanceof Error ? error.message : String(error);
       console.error(`[PersonaExecutorFactory] Failed to create ${provider} executor:`, error);
       throw new Error(`Failed to create ${provider} executor: ${message}`);
     }

      applyConnectionAdapters(executor, adapterConfig, adapterContext);

    // Apply persona configuration
      executor.setSystemPrompt(config.systemPrompt);
      executor.setParams({ model: config.model });

      // Apply the connection's max output tokens when set, so the
      // workflow path honours it instead of the executor's provider
      // default. Unset → leave params untouched so the provider default
      // (Anthropic/Mistral 64000, OpenAI model max) governs.
      if (typeof config.maxCompletionTokens === 'number' && config.maxCompletionTokens > 0) {
        executor.setParams({ max_completion_tokens: config.maxCompletionTokens });
      }

      // The connection's context window, so proactive compaction can fire.
      if (
        typeof config.contextWindow === 'number' &&
        Number.isFinite(config.contextWindow) &&
        config.contextWindow > 0
      ) {
        executor.setMaxContextSize(config.contextWindow);
      }

      // The connection's stall watchdog window, when it declares one.
      if (
        typeof config.stallTimeout === 'number' &&
        Number.isFinite(config.stallTimeout) &&
        config.stallTimeout > 0
      ) {
        executor.setStreamStallTimeout(undefined, config.stallTimeout);
      }

      // Enforce tool response size limit to prevent context overflow
      // Default: 15000 tokens (~45K chars). Override via executor.setToolResponseLimit(n)
      executor.setToolResponseLimit(15000);

     this.addToolsFromMCP(executor, config, mcpWrapper);
     this.applyToolHandler(executor, config);
     return executor;
   }

  private static applyToolHandler(executor: LLMExecutor, config: AgentConfig): void {
    if (config.toolHandler) executor.setAlternateToolProvider(createToolHandler(config.toolHandler));
  }

  /** The connection with `{{VAR}}` placeholders in its endpoint, key and model filled from the environment. */
  private static withEnvironment(connection: ConnectionConfig): ConnectionConfig {
    const fill = (value: string | undefined) => (typeof value === 'string' ? this.replaceEnvVars(value) : value);
    return { ...connection, baseUrl: fill(connection.baseUrl), apiKey: fill(connection.apiKey), model: fill(connection.model) };
  }

  /**
   * Checks if the object is an AgentConfig
   */
  public static isAgentConfig(obj: unknown): obj is AgentConfig {
    return typeof obj === 'object' && obj !== null && 'selectedServerNames' in obj && Array.isArray((obj as AgentConfig).selectedServerNames);
  }

  /**
   * Resolve connection configuration from persona config
   * @param personaConfig The persona configuration to resolve connection for
   * @returns Promise resolving to ConnectionConfig or null if not found/invalid
   */
  static async resolveConnectionForPersona(personaConfig: PersonaConfig): Promise<ConnectionConfig | null> {
    try {
      console.log(`[PersonaExecutorFactory] Starting connection resolution for persona`);

      // If connectionId is provided, resolve it from ConnectionService
      if (personaConfig.connectionId) {
        console.log(`[PersonaExecutorFactory] Resolving connection ID: ${personaConfig.connectionId}`);

        const connectionService = ConnectionService;
        const connectionConfig = await connectionService.getConnection(personaConfig.connectionId);

        if (!connectionConfig) {
          console.error(`[PersonaExecutorFactory] Connection ID '${personaConfig.connectionId}' not found in ConnectionService`);
          console.error(`[PersonaExecutorFactory] Available connections can be listed using ConnectionService.listConnections()`);
          return null;
        }

        console.log(`[PersonaExecutorFactory] Successfully resolved connection: ${connectionConfig.name} (${connectionConfig.provider})`);
        return connectionConfig;
      }

      // If legacy config is provided, migrate it to ConnectionConfig format
      if (personaConfig.config) {
        console.log(`[PersonaExecutorFactory] Using legacy inline config - migrating to new connection format`);
        console.warn(`[PersonaExecutorFactory] Legacy config detected. Consider migrating to use connectionId for better connection management.`);

        return await this.migrateLegacyPersonaConfig(personaConfig.config);
      }

      console.warn(`[PersonaExecutorFactory] No connection configuration found in persona config`);
      console.warn(`[PersonaExecutorFactory] Persona must have either 'connectionId' or 'config' property`);
      return null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[PersonaExecutorFactory] Error resolving connection for persona: ${message}`);
      console.error(`[PersonaExecutorFactory] Stack trace:`, error);

      // Re-throw with more context for critical errors
      if (error instanceof Error && error.message.includes('not found')) {
        throw new Error(`Connection resolution failed: ${message}. Please check if the connection ID exists.`);
      }

      return null;
    }
  }

  /**
   * Validate persona configuration
   * @param personaConfig The persona configuration to validate
   * @returns Promise resolving to true if valid, false otherwise
   */
  static async validatePersonaConfig(personaConfig: PersonaConfig): Promise<boolean> {
    try {
      // Must have either connectionId or legacy config
      const hasConnectionId = personaConfig.connectionId && personaConfig.connectionId.trim() !== '';
      const hasLegacyConfig = personaConfig.config && personaConfig.config.provider;

      if (!hasConnectionId && !hasLegacyConfig) {
        console.error(`[PersonaExecutorFactory] Persona config must have either connectionId or legacy config`);
        return false;
      }

      // If connectionId is provided, validate it exists
      if (hasConnectionId) {
        const connectionService = ConnectionService;
        const connectionConfig = await connectionService.getConnection(personaConfig.connectionId!);
        if (!connectionConfig) {
          console.error(`[PersonaExecutorFactory] Referenced connection ID '${personaConfig.connectionId}' does not exist`);
          console.error(`[PersonaExecutorFactory] Use ConnectionService.listConnections() to see available connections`);
          return false;
        }
      }

      // If legacy config is provided, validate it
      if (hasLegacyConfig) {
        const legacyConfig = personaConfig.config!;
        if (!legacyConfig.provider || legacyConfig.provider.trim() === '') {
          console.error(`[PersonaExecutorFactory] Legacy config must have a valid provider`);
          return false;
        }
      }

      return true;
    } catch (error) {
      console.error(`[PersonaExecutorFactory] Error validating persona config:`, error);
      return false;
    }
  }

  /**
   * Migrate legacy persona config to ConnectionConfig
   * @param legacyConfig The legacy config object
   * @returns Promise resolving to ConnectionConfig
   */
  static async migrateLegacyPersonaConfig(legacyConfig: {
    provider: string;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
  }): Promise<ConnectionConfig> {
    try {
      console.log(`[PersonaExecutorFactory] Migrating legacy config for provider: ${legacyConfig.provider}`);

      const connectionService = ConnectionService;

      const connectionConfig: ConnectionConfig = withCurrentProvider({
        id: connectionService.generateConnectionId(`legacy-${legacyConfig.provider}`),
        name: `Legacy ${legacyConfig.provider} Connection`,
        provider: legacyConfig.provider as (LLMProvider | SpeechProvider),
        baseUrl: legacyConfig.baseUrl,
        apiKey: legacyConfig.apiKey,
        model: legacyConfig.model,
        metadata: {
          migrated: true,
          migrationDate: new Date().toISOString(),
          originalConfig: legacyConfig
        }
      });

      // Validate the migrated configuration
      const validation = await connectionService.validateConnection(connectionConfig);
      if (!validation.isValid) {
        throw new Error(`Migration failed validation: ${validation.errors.join(', ')}`);
      }

      console.log(`[PersonaExecutorFactory] Successfully migrated legacy config to connection: ${connectionConfig.id}`);
      return connectionConfig;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[PersonaExecutorFactory] Error migrating legacy config: ${message}`);
      throw new Error(`Failed to migrate legacy configuration: ${message}`);
    }
  }

  /**
   * Converts raw persona JSON to AgentConfig using resolved connection
   * @param persona The raw persona object from JSON
   * @param connectionConfig The resolved connection configuration
   * @param personaFilePath Path to the persona JSON file for resolving relative paths
   */
  static async convertPersonaToAgentConfigFromConnection(
    persona: PersonaConfig,
    connectionConfig: ConnectionConfig,
    personaFilePath?: string
  ): Promise<AgentConfig> {
    const systemPrompt = await this.resolveSystemPrompt(persona, personaFilePath);

    // Use resolved connection config with environment variable replacement
    return {
      selectedServerNames: persona.mcpServers ?? [],
      provider: connectionConfig.provider,
      baseUrl: this.replaceEnvVars(connectionConfig.baseUrl),
      apiKey: this.replaceEnvVars(connectionConfig.apiKey),
      model: this.replaceEnvVars(connectionConfig.model),
      toolHandler: persona.toolHandler,
      // Carry the connection's context/output-token limits onto the
      // AgentConfig so createExecutor can apply them — the workflow
      // runner builds its executor through this conversion, so dropping
      // them here is what silently left `contextWindow` (and now
      // `maxCompletionTokens`) unapplied on the workflow path.
      contextWindow: connectionConfig.contextWindow,
      maxCompletionTokens: connectionConfig.maxCompletionTokens,
      stallTimeout: connectionConfig.stallTimeout,
      systemPrompt
    };
  }

  /**
   * The persona's prompt: its `promptFile` from the prompts directory, where
   * prompts are installed (contained there, as PersonaService reads it), else
   * beside the persona file, else its inline `systemPrompt`.
   */
  private static async resolveSystemPrompt(
    persona: PersonaConfig,
    personaFilePath?: string,
  ): Promise<string> {
    const systemPrompt = persona.systemPrompt || '';
    if (!persona.promptFile || typeof persona.promptFile !== 'string') return systemPrompt;

    try {
      const installed = await PersonaService.loadPromptFromFile(persona.promptFile);
      if (installed !== null) return installed;
    } catch {
      // A name that leaves the prompts directory: not read from there.
    }
    if (personaFilePath) {
      const dir = path.resolve(personaFilePath.endsWith('/') ? personaFilePath : path.dirname(personaFilePath));
      const localPath = path.resolve(dir, persona.promptFile);
      if (localPath.startsWith(dir + path.sep) && await this.fileExists(localPath)) {
        try {
          return await fsPromises.readFile(localPath, 'utf-8');
        } catch (error) {
          console.error(`Error reading prompt file: ${persona.promptFile}`, error);
        }
      }
    }
    return systemPrompt;
  }
  
  private static replaceEnvVars(str: string | undefined): string {
    if (typeof str !== 'string') return '';
    return str.replace(/\{\{(\w+)\}\}/g, (_, varName) => {
      return process.env[varName] || '';
    });
  }

  private static async fileExists(path: string): Promise<boolean> {
    try {
      await fsPromises.access(path);
      return true;
    } catch {
      return false;
    }
  }

  private static addToolsFromMCP(executor: LLMExecutor, config: AgentConfig, mcpWrapper: MCPClientWrapper) {
    for (const serverName of config.selectedServerNames) {
      for (const tool of mcpWrapper.getToolsForServer(serverName) ?? []) executor.addTool(tool);
    }
  }
}
