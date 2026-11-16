import * as fsPromises from 'fs/promises';
import * as path from 'path';
import { fileURLToPath } from 'url';

import AnthropicLLMExecutor from '../classes/AnthropicLLMExecutor.js';
import BaseLLMExecutor from '../classes/BaseLLMExecutor.js';
import GeminiLLMExecutor from '../classes/GeminiLLMExecutor.js';
import { LLMExecutor } from '../classes/LLMExecutor.js';
import { MCPClientWrapper } from '../classes/MCPClientWrapper.js';
import MistralLLMExecutor from '../classes/MistralLLMExecutor.js';
import OpenAILLMExecutor from '../classes/OpenAILLMExecutor.js';
import { createToolHandler } from '../lib/createToolHandler.js';
import {
  applyConnectionAdapters,
  collectAdapterHeaders,
  createAdapterContext,
} from '../services/ConnectionAdapters.js';
import { AgentConnectionError, ConnectionService } from '../services/ConnectionService.js';
import { FileService } from '../services/FileService.js';
import { AgentConfig } from '../types/agent.js'
import { isAgentProvider, type ConnectionConfig, type LLMProvider, type SpeechProvider } from '../types/connection.js';

let __filename, __dirname;
try {
  __filename = fileURLToPath(import.meta.url);
  __dirname = path.dirname(__filename);
} catch {
  // fallback to CJS globals
  __filename = global.__filename;
  __dirname = global.__dirname;
}

export type PersonaConfig = {
  systemPrompt?: string,
  promptFile?: string,
  // NEW: Reference to connection by ID for connection reference support
  connectionId?: string,
  // EXISTING: Keep for backward compatibility with legacy inline config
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
   * Creates an LLMExecutor configured for a specific persona
    * @param personaConfig The persona configuration (either AgentConfig or raw persona JSON)
    * @param mcpWrapper Initialized MCP client wrapper
    * @param personaFilePath (optional) Path to the persona JSON file for resolving relative paths
    * @returns Configured LLMExecutor instance
    */
   static async createExecutor(
   personaConfig: AgentConfig | Record<string, unknown>,
     mcpWrapper: MCPClientWrapper,
     personaFilePath: string = path.join(__dirname, '../personas/')
   ): Promise<LLMExecutor> {
     console.log("[PersonaExecutorFactory] Creating executor from persona configuration");

     let config: AgentConfig;
     let connectionConfig: ConnectionConfig | null = null;

     // Handle different input types
     if (this.isAgentConfig(personaConfig)) {
       // Already an AgentConfig, use it directly
       config = personaConfig;
       console.log("[PersonaExecutorFactory] Using existing AgentConfig:");
       console.log(JSON.stringify({
         ...config,
         apiKey: config.apiKey ? "***" + config.apiKey.slice(-4) : undefined
       }, null, 2));
     } else {
       // Raw persona JSON - resolve connection and convert to AgentConfig
       const persona = personaConfig as PersonaConfig;

       // Validate persona configuration first
       const isValid = await this.validatePersonaConfig(persona);
       if (!isValid) {
         throw new Error('Invalid persona configuration. Must have either connectionId or legacy config.');
       }

       console.log("[PersonaExecutorFactory] Resolving connection for persona");

       // Resolve connection using the new connection resolution system
       connectionConfig = await this.resolveConnectionForPersona(persona);
       if (!connectionConfig) {
         throw new Error('Failed to resolve connection configuration for persona. No valid connectionId or legacy config found.');
       }

       console.log(`[PersonaExecutorFactory] Resolved connection: ${connectionConfig.id} (${connectionConfig.provider})`);

       // Convert persona to AgentConfig using resolved connection
       config = await this.convertPersonaToAgentConfigFromConnection(persona, connectionConfig, personaFilePath);

       console.log("[PersonaExecutorFactory] Converted AgentConfig from connection:");
       console.log(JSON.stringify({
         ...config,
         apiKey: config.apiKey ? "***" + config.apiKey.slice(-4) : undefined
       }, null, 2));
     }

     // Create the appropriate executor based on provider
     let executor: BaseLLMExecutor;
     const provider = config.provider || 'openai';

     // A CLI connection (Claude Code, Codex) has no executor. Refused here,
     // before any client is built: the switch below would turn it into an
     // OpenAI executor pointed at api.openai.com.
     if (isAgentProvider(provider)) {
       throw new AgentConnectionError({ ...(connectionConfig ?? {}), name: connectionConfig?.name ?? provider, provider } as ConnectionConfig);
     }

     // Provider quirks must apply on THIS path too. Workflows and personas
     // build their executor here rather than through
     // ConnectionService.createExecutor, so without this an endpoint whose
     // adapter supplies a required header (OpenCode's x-opencode-session)
     // gets a client without it and every request fails.
     const adapterConfig = (connectionConfig ?? config) as unknown as ConnectionConfig;
     const adapterContext = createAdapterContext(adapterConfig);
     const adapterHeaders = collectAdapterHeaders(adapterConfig, adapterContext);
     const clientOptions =
       Object.keys(adapterHeaders).length > 0 ? { headers: adapterHeaders } : undefined;

     try {
       switch (provider) {
         case 'lmstudio':
           // LMStudio exposes an OpenAI-compatible endpoint. apiKey is
           // ignored by the server but the SDK requires a non-empty value.
           executor = new OpenAILLMExecutor(
             config.baseUrl || 'http://127.0.0.1:1234/v1',
             config.apiKey || 'lm-studio',
             clientOptions,
           );
           break;
         case 'ollama':
           // Ollama exposes an OpenAI-compatible endpoint at /v1.
           executor = new OpenAILLMExecutor(
             config.baseUrl || 'http://127.0.0.1:11434/v1',
             config.apiKey || 'ollama',
             clientOptions,
           );
           break;
         case 'mistral':
           executor = new MistralLLMExecutor(config.apiKey);
           break;
         case 'anthropic':
           // MUST be a real Anthropic executor (passing baseUrl for custom
           // endpoints). Previously 'anthropic' fell through to `default`
           // and was built as an OpenAILLMExecutor — which sends OpenAI-shaped
           // requests to `<baseUrl>/chat/completions` instead of Anthropic's
           // `<baseUrl>/v1/messages`, so a custom Anthropic endpoint 404'd.
           executor = new AnthropicLLMExecutor(config.apiKey, config.baseUrl, clientOptions);
           break;
         case 'gemini':
           // Same class of bug as anthropic: Gemini needs its own executor,
           // not the OpenAI default.
           executor = new GeminiLLMExecutor(config.apiKey);
           break;
         case 'openai':
         case 'openai-compatible':
         case 'openrouter':
         case 'chutes':
         default:
           // OpenAI and all OpenAI-compatible providers share the OpenAI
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

      // Apply the connection's context window on the workflow path too
      // (previously only ConnectionService.createExecutor did this, so
      // workflow runs never tripped proactive compaction for unknown
      // model ids). Unset → model-name lookup decides.
      if (
        typeof config.contextWindow === 'number' &&
        Number.isFinite(config.contextWindow) &&
        config.contextWindow > 0
      ) {
        executor.setMaxContextSize(config.contextWindow);
      }

      // Enforce tool response size limit to prevent context overflow
      // Default: 15000 tokens (~45K chars). Override via executor.setToolResponseLimit(n)
      executor.setToolResponseLimit(15000);

     // Add tools from selected MCP servers
     this.addToolsFromMCP(executor, config, mcpWrapper);
     if (config.toolHandler) {
       const toolHandler = createToolHandler(config.toolHandler);
       if (toolHandler) {
         executor.setAlternateToolProvider(toolHandler);
       }
     }

     console.log(`[PersonaExecutorFactory] Successfully created ${provider} executor with connection resolution`);
     return executor;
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
  static async resolveConnectionForPersona(personaConfig: PersonaConfig, saveConvertedLegacyConfig : boolean = false): Promise<ConnectionConfig | null> {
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

        const connectionConfig = await this.migrateLegacyPersonaConfig(personaConfig.config);

        // Optionally save the migrated connection to ConnectionService
        if (saveConvertedLegacyConfig) {
          try {
            const connectionService = ConnectionService;
            await connectionService.createConnection(connectionConfig);
            console.log(`[PersonaExecutorFactory] Migrated connection saved as: ${connectionConfig.id}`);
          } catch (saveError) {
            console.warn(`[PersonaExecutorFactory] Could not save migrated connection:`, saveError);
            // Continue anyway since we have the connection config
          }
        }

        return connectionConfig;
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

      const connectionConfig: ConnectionConfig = {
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
      };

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
      systemPrompt
    };
  }

  /**
   * Converts raw persona JSON to AgentConfig
   * @param persona The raw persona object from JSON
   * @param personaFilePath Path to the persona JSON file for resolving relative paths
   * @deprecated Use convertPersonaToAgentConfigFromConnection for new connection-based approach
   */
  static async convertPersonaToAgentConfig(
    persona: PersonaConfig,
    personaFilePath?: string
  ): Promise<AgentConfig> {
    // Resolve connection configuration using the new connection resolution logic
    const connectionConfig = await this.resolveConnectionForPersona(persona);

    if (!connectionConfig) {
      console.error(`[PersonaExecutorFactory] Connection resolution failed for persona:`, persona);
      throw new Error('Unable to resolve connection configuration for persona. No valid connectionId or legacy config found.');
    }

    return this.convertPersonaToAgentConfigFromConnection(persona, connectionConfig, personaFilePath);
  }

  private static async resolveSystemPrompt(
    persona: PersonaConfig,
    personaFilePath?: string,
  ): Promise<string> {
    let systemPrompt = persona.systemPrompt || '';
    if (!persona.promptFile || typeof persona.promptFile !== 'string') return systemPrompt;

    try {
      const centralizedPath = path.join(FileService.getPersonasDir(), persona.promptFile);
      if (await this.fileExists(centralizedPath)) {
        return await fsPromises.readFile(centralizedPath, 'utf-8');
      }
      if (personaFilePath) {
        const dir = personaFilePath.endsWith('/') ? personaFilePath : path.dirname(personaFilePath);
        const localPath = path.join(dir, persona.promptFile);
        if (await this.fileExists(localPath)) {
          systemPrompt = await fsPromises.readFile(localPath, 'utf-8');
        }
      }
    } catch (error) {
      console.error(`Error reading prompt file: ${persona.promptFile}`, error);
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
      console.log(`[PersonaExecutorFactory] Adding tools for server: ${serverName}`);
      const tools = mcpWrapper.getToolsForServer(serverName);
      if (tools) {
        for (const tool of tools) {
          executor.addTool(tool);
          console.log("[PersonaExecutorFactory] Added tool: " + tool.name);
        }
      }
    }
  }
}
