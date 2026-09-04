import * as crypto from 'crypto';
import * as fs from 'fs';

import { ConnectionService } from './ConnectionService.js';
import { FileService } from './FileService.js';
import {
  resolveContainedFilename,
  resolveRegistryFile,
  writePrivateFile,
} from './secure-files.js';

/**
 * Persona configuration interface
 * Supports both new connection reference format and legacy inline config
 */
export interface PersonaConfig {
  /** Unique identifier for this persona */
  id: string;
  /** Human-readable name for the persona */
  name: string;
  /** Optional description of what this persona does */
  description?: string;
  /** Array of MCP server names this persona has access to */
  mcpServers?: string[];
  /** Names of in-process native plugins whose tools this persona loads. */
  nativePlugins?: string[];
  /** Optional allowlist applied to tools supplied by nativePlugins. */
  allowedNativeTools?: string[];
  /** Persona ids this persona may delegate to through the subagents plugin. */
  allowedSubagents?: string[];
  /**
   * Workflows this persona exposes to the chat as inline `run_<id>` tools,
   * each with optional pinned default params (same shape the chat launcher
   * uses). Applied when a chat is started from this persona.
   */
  workflows?: Array<{ workflowId: string; pinnedParams?: Record<string, unknown> }>;
  /** System prompt for the persona */
  systemPrompt?: string;
  /** Optional prompt file path (alternative to systemPrompt) */
  promptFile?: string;
  /** Optional tool handler for custom tool execution */
  toolHandler?: string;
  /** File size limit for attachments in bytes */
  fileSizeLimit?: number;
  /** Allowed file extensions for attachments */
  allowedFileTypes?: string[];

  // Connection configuration - NEW FORMAT (preferred)
  /** Reference to a connection configuration ID */
  connectionId?: string;

  // Legacy inline configuration - DEPRECATED but supported
  /** Provider name (legacy format) */
  provider?: string;
  /** Base URL for the API endpoint (legacy format) */
  baseUrl?: string;
  /** API key for authentication (legacy format) */
  apiKey?: string;
  /** Model name to use (legacy format) */
  model?: string;

  /** Additional metadata for the persona */
  metadata?: Record<string, unknown>;
}

/**
 * Service for managing persona configurations
 * Provides high-level operations for persona CRUD operations and validation
 */
export class PersonaService {
  /**
   * Default file size limit for persona attachments (10MB)
   */
  private static readonly DEFAULT_FILE_SIZE_LIMIT = 10 * 1024 * 1024;

  // ===============================================================================================
  // CRUD OPERATIONS
  // ===============================================================================================

  /**
   * Create a new persona with validation
   * @param config - The persona configuration to create
   * @returns Promise resolving to the created persona configuration
   * @throws Error if validation fails or persona already exists
   */
  static async createPersona(config: PersonaConfig): Promise<PersonaConfig> {
    try {
      // Validate the persona configuration
      const validation = await this.validatePersona(config);
      if (!validation.isValid) {
        throw new Error(`Persona validation failed: ${validation.errors.join(', ')}`);
      }

      // Check if persona ID already exists
      const existingConfig = await this.getPersona(config.id);
      if (existingConfig) {
        throw new Error(`Persona with ID '${config.id}' already exists`);
      }

      // Validate connection reference if provided
      if (config.connectionId) {
        const connectionExists = await this.validateConnectionReference(config.connectionId);
        if (!connectionExists) {
          throw new Error(`Referenced connection '${config.connectionId}' does not exist`);
        }
      }

      // Set default values if not provided
      const completeConfig = this.ensureDefaults(config);

      // Save the persona configuration
      await this.savePersonaConfig(config.id, completeConfig);

      return completeConfig;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to create persona '${config.id}': ${message}`);
    }
  }

  /**
   * Retrieve a persona by ID
   * @param personaId - The unique identifier of the persona
   * @returns Promise resolving to the persona configuration or null if not found
   */
  static async getPersona(personaId: string): Promise<PersonaConfig | null> {
    try {
      if (!personaId || personaId.trim() === '') {
        throw new Error('Persona ID cannot be empty');
      }

      return await this.loadPersonaConfig(personaId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to get persona '${personaId}': ${message}`);
    }
  }

  /**
   * List all available personas
   * @returns Promise resolving to an array of all persona configurations
   */
  static async listPersonas(): Promise<PersonaConfig[]> {
    try {
      const personaIds = await this.listPersonaFiles();
      const personas: PersonaConfig[] = [];

      for (const personaId of personaIds) {
        try {
          const config = await this.loadPersonaConfig(personaId);
          if (config) {
            personas.push(config);
          }
        } catch (error) {
          console.warn(`Failed to load persona '${personaId}':`, error);
          // Continue with other personas even if one fails
        }
      }

      return personas;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to list personas: ${message}`);
    }
  }

  /**
   * Update an existing persona
   * @param personaId - The unique identifier of the persona to update
   * @param updates - Partial persona configuration with the fields to update
   * @returns Promise resolving to the updated persona configuration or null if not found
   */
  static async updatePersona(
    personaId: string,
    updates: Partial<PersonaConfig>
  ): Promise<PersonaConfig | null> {
    try {
      if (!personaId || personaId.trim() === '') {
        throw new Error('Persona ID cannot be empty');
      }

      // Get the existing persona
      const existingConfig = await this.getPersona(personaId);
      if (!existingConfig) {
        return null;
      }

      // Merge updates with existing configuration
      const updatedConfig = { ...existingConfig, ...updates };

      // Validate the updated configuration
      const validation = await this.validatePersona(updatedConfig);
      if (!validation.isValid) {
        throw new Error(`Persona validation failed: ${validation.errors.join(', ')}`);
      }

      // Validate connection reference if provided
      if (updatedConfig.connectionId) {
        const connectionExists = await this.validateConnectionReference(updatedConfig.connectionId);
        if (!connectionExists) {
          throw new Error(`Referenced connection '${updatedConfig.connectionId}' does not exist`);
        }
      }

      // Save the updated configuration
      await this.savePersonaConfig(personaId, updatedConfig);

      return updatedConfig;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to update persona '${personaId}': ${message}`);
    }
  }

  /**
   * Delete a persona by ID
   * @param personaId - The unique identifier of the persona to delete
   * @returns Promise resolving to true if deleted, false if not found
   */
  static async deletePersona(personaId: string): Promise<boolean> {
    try {
      if (!personaId || personaId.trim() === '') {
        throw new Error('Persona ID cannot be empty');
      }

      return await this.deletePersonaConfig(personaId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to delete persona '${personaId}': ${message}`);
    }
  }

  // ===============================================================================================
  // VALIDATION METHODS
  // ===============================================================================================

  /**
   * Comprehensive validation of persona configuration
   * @param config - The configuration object to validate
   * @returns Promise resolving to validation result with validity status and error messages
   */
  static async validatePersona(config: unknown): Promise<{ isValid: boolean; errors: string[] }> {
    const errors: string[] = [];

    try {
      // Basic type validation
      if (!this.validatePersonaConfig(config)) {
        errors.push('Configuration does not match PersonaConfig schema');
        return { isValid: false, errors };
      }

      const personaConfig = config as PersonaConfig;

      // Validate required fields
      if (!personaConfig.id || personaConfig.id.trim() === '') {
        errors.push('Persona ID is required');
      }

      if (!personaConfig.name || personaConfig.name.trim() === '') {
        errors.push('Persona name is required');
      }

      // Validate persona ID format
      if (personaConfig.id && !/^[a-zA-Z0-9_-]+$/.test(personaConfig.id)) {
        errors.push('Persona ID must contain only alphanumeric characters, hyphens, and underscores');
      }

      // Validate connection configuration
      const connectionErrors = await this.validatePersonaConnection(personaConfig);
      errors.push(...connectionErrors);

      // Validate file size limit if provided
      if (personaConfig.fileSizeLimit !== undefined && personaConfig.fileSizeLimit <= 0) {
        errors.push('File size limit must be a positive number');
      }

      // Validate allowed file types if provided
      if (personaConfig.allowedFileTypes !== undefined) {
        if (!Array.isArray(personaConfig.allowedFileTypes)) {
          errors.push('Allowed file types must be an array');
        } else if (personaConfig.allowedFileTypes.some(type => typeof type !== 'string')) {
          errors.push('All allowed file types must be strings');
        }
      }

      if (
        personaConfig.allowedSubagents !== undefined &&
        personaConfig.allowedSubagents.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id))
      ) {
        errors.push('Allowed subagents must be valid persona IDs');
      }
      if (
        personaConfig.allowedNativeTools !== undefined &&
        (!Array.isArray(personaConfig.allowedNativeTools) ||
          personaConfig.allowedNativeTools.some(name => typeof name !== 'string' || !name.trim()))
      ) {
        errors.push('Allowed native tools must be non-empty strings');
      }

      // Validate that either systemPrompt or promptFile is provided (but not both)
      if (personaConfig.systemPrompt && personaConfig.promptFile) {
        errors.push('Cannot specify both systemPrompt and promptFile - use one or the other');
      }

      return { isValid: errors.length === 0, errors };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`Validation error: ${message}`);
      return { isValid: false, errors };
    }
  }

  /**
   * Generate unique persona IDs
   * @param name - The human-readable name for the persona
   * @returns A unique persona ID based on the name
   */
  static generatePersonaId(name: string): string {
    if (!name || name.trim() === '') {
      throw new Error('Persona name is required for ID generation');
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
   * Check if a persona exists by ID
   * @param personaId - The unique identifier of the persona
   * @returns Promise resolving to true if persona exists, false otherwise
   */
  static async checkPersonaExists(personaId: string): Promise<boolean> {
    try {
      const persona = await this.getPersona(personaId);
      return persona !== null;
    } catch {
      return false;
    }
  }

  // ===============================================================================================
  // UTILITY METHODS
  // ===============================================================================================

  /**
   * Get persona summary information
   * @param personaId - The unique identifier of the persona
   * @returns Promise resolving to persona summary or null if not found
   */
  static async getPersonaSummary(personaId: string): Promise<{ id: string; name: string; description?: string; connectionId?: string } | null> {
    try {
      const config = await this.getPersona(personaId);
      if (!config) {
        return null;
      }

      return {
        id: config.id,
        name: config.name,
        description: config.description,
        connectionId: config.connectionId
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to get persona summary for '${personaId}': ${message}`);
    }
  }

  /**
   * Export persona as JSON string
   * @param personaId - The unique identifier of the persona to export
   * @returns Promise resolving to JSON string representation of the persona
   */
  static async exportPersona(personaId: string): Promise<string> {
    try {
      const config = await this.getPersona(personaId);
      if (!config) {
        throw new Error(`Persona '${personaId}' not found`);
      }

      return JSON.stringify(config, null, 2);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to export persona '${personaId}': ${message}`);
    }
  }

  /**
   * Import persona from JSON string
   * @param personaData - JSON string representation of the persona
   * @returns Promise resolving to the imported persona configuration
   */
  static async importPersona(personaData: string): Promise<PersonaConfig> {
    try {
      if (!personaData || personaData.trim() === '') {
        throw new Error('Persona data cannot be empty');
      }

      let parsedConfig: unknown;
      try {
        parsedConfig = JSON.parse(personaData);
      } catch (_parseError) {
        throw new Error('Invalid JSON format in persona data: ' + JSON.stringify(_parseError));
      }

      // Validate the parsed configuration
      const validation = await this.validatePersona(parsedConfig);
      if (!validation.isValid) {
        throw new Error(`Invalid persona configuration: ${validation.errors.join(', ')}`);
      }

      const config = parsedConfig as PersonaConfig;

      // Check if persona ID already exists and generate new one if needed
      const existingConfig = await this.getPersona(config.id);
      if (existingConfig) {
        config.id = this.generatePersonaId(`${config.name}_imported`);
      }

      return await this.createPersona(config);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to import persona: ${message}`);
    }
  }

  /**
   * Find personas using specific connection
   * @param connectionId - The connection ID to search for
   * @returns Promise resolving to an array of persona IDs using the connection
   */
  static async getPersonasUsingConnection(connectionId: string): Promise<string[]> {
    try {
      const allPersonas = await this.listPersonas();
      return allPersonas
        .filter(persona => persona.connectionId === connectionId)
        .map(persona => persona.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to get personas using connection '${connectionId}': ${message}`);
    }
  }

  // ===============================================================================================
  // PERSONA MANAGEMENT METHODS
  // ===============================================================================================

  /**
   * Duplicate an existing persona
   * @param personaId - The unique identifier of the persona to duplicate
   * @param newName - Optional new name for the duplicated persona
   * @returns Promise resolving to the duplicated persona configuration or null if source not found
   */
  static async duplicatePersona(
    personaId: string,
    newName?: string
  ): Promise<PersonaConfig | null> {
    try {
      const sourceConfig = await this.getPersona(personaId);
      if (!sourceConfig) {
        return null;
      }

      // Create a copy of the configuration
      const duplicatedConfig = {
        ...sourceConfig,
        id: '', // Will be set by createPersona
        name: newName || `${sourceConfig.name} (Copy)`
      };

      // Generate a new unique ID
      duplicatedConfig.id = this.generatePersonaId(duplicatedConfig.name);

      return await this.createPersona(duplicatedConfig);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to duplicate persona '${personaId}': ${message}`);
    }
  }

  /**
   * Update persona's connection
   * @param personaId - The unique identifier of the persona
   * @param connectionId - The new connection ID to assign
   * @returns Promise resolving to the updated persona configuration or null if not found
   */
  static async updatePersonaConnection(
    personaId: string,
    connectionId: string
  ): Promise<PersonaConfig | null> {
    try {
      // Validate that the connection exists
      const connectionExists = await this.validateConnectionReference(connectionId);
      if (!connectionExists) {
        throw new Error(`Connection '${connectionId}' does not exist`);
      }

      return await this.updatePersona(personaId, {
        connectionId,
        // Clear legacy connection fields when using connection reference
        provider: undefined,
        baseUrl: undefined,
        apiKey: undefined,
        model: undefined
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to update persona connection for '${personaId}': ${message}`);
    }
  }

  /**
   * Migrate legacy persona config format
   * @param legacyConfig - The legacy persona configuration object
   * @returns Promise resolving to the migrated persona configuration
   */
  static async migrateLegacyPersonaConfig(legacyConfig: any): Promise<PersonaConfig> {
    try {
      if (!legacyConfig || typeof legacyConfig !== 'object') {
        throw new Error('Legacy configuration must be an object');
      }

      // Generate new persona ID if not provided
      const personaId = legacyConfig.id || this.generatePersonaId(legacyConfig.name || 'migrated-persona');

      // Migrate the configuration
      const migratedConfig: PersonaConfig = {
        id: personaId,
        name: legacyConfig.name || 'Migrated Persona',
        description: legacyConfig.description,
        mcpServers: legacyConfig.mcpServers || [],
        systemPrompt: legacyConfig.systemPrompt,
        promptFile: legacyConfig.promptFile,
        toolHandler: legacyConfig.toolHandler,
        fileSizeLimit: legacyConfig.fileSizeLimit,
        allowedFileTypes: legacyConfig.allowedFileTypes,

        // Migrate legacy connection fields
        provider: legacyConfig.provider || legacyConfig.config?.provider,
        baseUrl: legacyConfig.baseUrl || legacyConfig.config?.baseUrl,
        apiKey: legacyConfig.apiKey || legacyConfig.config?.apiKey,
        model: legacyConfig.model || legacyConfig.config?.model,

        metadata: {
          ...legacyConfig.metadata,
          migrated: true,
          migrationDate: new Date().toISOString(),
          originalConfig: legacyConfig
        }
      };

      // Validate the migrated configuration
      const validation = await this.validatePersona(migratedConfig);
      if (!validation.isValid) {
        throw new Error(`Migration failed validation: ${validation.errors.join(', ')}`);
      }

      return migratedConfig;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to migrate legacy persona configuration: ${message}`);
    }
  }

  // ===============================================================================================
  // PROMPT FILE MANAGEMENT METHODS
  // ===============================================================================================

  /**
   * Generate a unique filename for a persona's prompt file
   * @param personaName - The name of the persona
   * @returns A unique filename for the prompt file
   */
  static generatePromptFileName(personaName: string): string {
    const baseName = personaName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');

    const hash = crypto.createHash('md5')
      .update(personaName + Date.now().toString())
      .digest('hex')
      .substring(0, 6);

    return `${baseName}-prompt-${hash}.txt`;
  }

  /**
   * Save a system prompt to a file for a persona
   * @param personaId - The unique identifier of the persona
   * @param prompt - The system prompt content
   * @returns Promise resolving to the relative path of the saved prompt file
   */
  static async savePromptToFile(personaId: string, prompt: string): Promise<string> {
    try {
      // Get persona to determine name for filename
      const persona = await this.getPersona(personaId);
      if (!persona) {
        throw new Error(`Persona '${personaId}' not found`);
      }

      // Generate unique filename
      const fileName = this.generatePromptFileName(persona.name);
      const promptsDir = FileService.getPromptsDir();
      const filePath = resolveContainedFilename(promptsDir, fileName);

      // Write prompt to file
      await writePrivateFile(filePath, prompt);

      // Return relative path from prompts directory
      return fileName;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to save prompt file for persona '${personaId}': ${message}`);
    }
  }

  /**
   * Load a system prompt from a file
   * @param promptFileName - The filename of the prompt file
   * @returns Promise resolving to the prompt content or null if not found
   */
  static async loadPromptFromFile(promptFileName: string): Promise<string | null> {
    try {
      const promptsDir = FileService.getPromptsDir();
      const filePath = resolveContainedFilename(promptsDir, promptFileName);

      if (!fs.existsSync(filePath)) {
        return null;
      }

      return await fs.promises.readFile(filePath, 'utf-8');
    } catch (error) {
      console.error(`Failed to load prompt file '${promptFileName}':`, error);
      return null;
    }
  }

  /**
   * Delete a prompt file
   * @param promptFileName - The filename of the prompt file to delete
   * @returns Promise resolving to true if deleted, false if not found
   */
  static async deletePromptFile(promptFileName: string): Promise<boolean> {
    try {
      const promptsDir = FileService.getPromptsDir();
      const filePath = resolveContainedFilename(promptsDir, promptFileName);

      if (!fs.existsSync(filePath)) {
        return false;
      }

      await fs.promises.unlink(filePath);
      return true;
    } catch (error) {
      console.error(`Failed to delete prompt file '${promptFileName}':`, error);
      return false;
    }
  }

  /**
   * Create a persona with automatic prompt file management
   * @param config - The persona configuration
   * @returns Promise resolving to the created persona configuration
   */
  static async createPersonaWithPromptFile(config: PersonaConfig): Promise<PersonaConfig> {
    try {
      let processedConfig = { ...config };

      // If systemPrompt is provided but no promptFile, prepare to save it after persona creation
      let systemPromptToSave: string | undefined;
      if (config.systemPrompt && !config.promptFile) {
        systemPromptToSave = config.systemPrompt;
        processedConfig.systemPrompt = undefined; // Clear it for now
      }

      // Create the persona first
      const createdPersona = await this.createPersona(processedConfig);

      // Now save the prompt file if we have a system prompt to save
      if (systemPromptToSave) {
        const promptFileName = await this.savePromptToFile(createdPersona.id, systemPromptToSave);
        // Update the persona with the prompt file reference
        const updatedPersona = await this.updatePersona(createdPersona.id, {
          promptFile: promptFileName
        });
        return updatedPersona || createdPersona;
      }

      return createdPersona;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to create persona with prompt file: ${message}`);
    }
  }

  /**
   * Update a persona with automatic prompt file management
   * @param personaId - The unique identifier of the persona to update
   * @param updates - Partial persona configuration with the fields to update
   * @returns Promise resolving to the updated persona configuration or null if not found
   */
  static async updatePersonaWithPromptFile(
    personaId: string,
    updates: Partial<PersonaConfig>
  ): Promise<PersonaConfig | null> {
    try {
      // Get existing persona to check current state
      const existingPersona = await this.getPersona(personaId);
      if (!existingPersona) {
        return null;
      }

      let processedUpdates = { ...updates };

      // Handle prompt changes
      if (updates.systemPrompt !== undefined) {
        // New system prompt provided
        if (updates.systemPrompt && updates.systemPrompt.trim()) {
          // Save new prompt to file
          const promptFileName = await this.savePromptToFile(personaId, updates.systemPrompt);
          processedUpdates.systemPrompt = undefined;
          processedUpdates.promptFile = promptFileName;

          // Delete old prompt file if it exists
          if (existingPersona.promptFile) {
            await this.deletePromptFile(existingPersona.promptFile);
          }
        } else {
          // Empty prompt - clear both prompt and file
          processedUpdates.systemPrompt = undefined;
          processedUpdates.promptFile = undefined;

          // Delete old prompt file if it exists
          if (existingPersona.promptFile) {
            await this.deletePromptFile(existingPersona.promptFile);
          }
        }
      }

      return await this.updatePersona(personaId, processedUpdates);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to update persona with prompt file: ${message}`);
    }
  }

  /**
   * Get the full system prompt for a persona (from file or direct)
   * @param personaId - The unique identifier of the persona
   * @returns Promise resolving to the system prompt content or null if not found
   */
  static async getPersonaSystemPrompt(personaId: string): Promise<string | null> {
    try {
      const persona = await this.getPersona(personaId);
      if (!persona) {
        return null;
      }

      // If systemPrompt is directly available, return it
      if (persona.systemPrompt) {
        return persona.systemPrompt;
      }

      // If promptFile is specified, load from file
      if (persona.promptFile) {
        return await this.loadPromptFromFile(persona.promptFile);
      }

      return null;
    } catch (error) {
      console.error(`Failed to get system prompt for persona '${personaId}':`, error);
      return null;
    }
  }

  // ===============================================================================================
  // PRIVATE HELPER METHODS
  // ===============================================================================================

  /**
   * Ensure default values are set for optional configuration fields
   * @param config - The persona configuration
   * @returns Persona configuration with default values applied
   */
  private static ensureDefaults(config: PersonaConfig): PersonaConfig {
    return {
      ...config,
      mcpServers: config.mcpServers || [],
      fileSizeLimit: config.fileSizeLimit ?? this.DEFAULT_FILE_SIZE_LIMIT,
      allowedFileTypes: config.allowedFileTypes || [],
      metadata: config.metadata || {}
    };
  }

  /**
   * Validate persona connection configuration
   * @param config - The persona configuration
   * @returns Promise resolving to array of validation errors
   */
  private static async validatePersonaConnection(config: PersonaConfig): Promise<string[]> {
    const errors: string[] = [];

    // Check if connection is configured via connectionId (new format)
    if (config.connectionId) {
      const connectionExists = await this.validateConnectionReference(config.connectionId);
      if (!connectionExists) {
        errors.push(`Referenced connection '${config.connectionId}' does not exist`);
      }

      // Ensure no legacy connection fields are mixed with connectionId
      const legacyFields = [config.provider, config.baseUrl, config.apiKey, config.model];
      if (legacyFields.some(field => field !== undefined)) {
        errors.push('Cannot use both connectionId and legacy connection fields (provider, baseUrl, apiKey, model)');
      }
    }
    // Check if connection is configured via legacy inline config
    else if (config.provider) {
      // Legacy format - require essential fields
      if (!config.model) {
        errors.push('Model is required when using legacy connection configuration');
      }

      // Provider-specific validations
      await this.validateProviderSpecific(config, errors);
    }
    // No connection configuration provided
    else {
      errors.push('Either connectionId or provider must be specified for persona connection');
    }

    return errors;
  }

  /**
   * Provider-specific validation logic for legacy configuration
   * @param config - The persona configuration
   * @param errors - Array to collect validation errors
   */
  private static async validateProviderSpecific(config: PersonaConfig, errors: string[]): Promise<void> {
    if (!config.provider) return;

    const provider = config.provider.toLowerCase();

    switch (provider) {
      case 'openai':
        if (!config.apiKey) {
          errors.push('OpenAI requires an API key');
        }
        if (!config.model) {
          config.model = 'gpt-3.5-turbo'; // Default model
        }
        break;

      case 'anthropic':
        if (!config.apiKey) {
          errors.push('Anthropic requires an API key');
        }
        if (!config.model) {
          config.model = 'claude-3-sonnet-20240229'; // Default model
        }
        break;

      case 'lmstudio':
      case 'ollama':
        if (!config.baseUrl) {
          errors.push(`${config.provider} requires a base URL`);
        }
        if (!config.model) {
          errors.push(`${config.provider} requires a model name`);
        }
        break;

      default:
        // For unknown providers, just ensure basic requirements are met
        console.warn(`Unknown provider '${config.provider}' - skipping provider-specific validation`);
    }
  }

  /**
   * Validate that a connection reference exists
   * @param connectionId - The connection ID to validate
   * @returns Promise resolving to true if connection exists, false otherwise
   */
  private static async validateConnectionReference(connectionId: string): Promise<boolean> {
    try {
      const connection = await ConnectionService.getConnection(connectionId);
      return connection !== null;
    } catch (error) {
      console.warn(`Failed to validate connection '${connectionId}':`, error);
      return false;
    }
  }

  /**
   * Type guard to validate persona configuration
   * @param config - The object to validate
   * @returns True if the object is a valid PersonaConfig
   */
  private static validatePersonaConfig(config: unknown): config is PersonaConfig {
    if (!config || typeof config !== 'object') {
      return false;
    }

    const obj = config as Record<string, unknown>;

    // Check required string fields
    if (typeof obj.id !== 'string' || obj.id.trim() === '') {
      return false;
    }
    if (typeof obj.name !== 'string' || obj.name.trim() === '') {
      return false;
    }

    // Check optional fields have correct types if present
    if (obj.description !== undefined && typeof obj.description !== 'string') {
      return false;
    }
    if (obj.mcpServers !== undefined && !Array.isArray(obj.mcpServers)) {
      return false;
    }
    if (obj.nativePlugins !== undefined && !Array.isArray(obj.nativePlugins)) {
      return false;
    }
    if (obj.allowedSubagents !== undefined && !Array.isArray(obj.allowedSubagents)) {
      return false;
    }
    if (obj.allowedNativeTools !== undefined && !Array.isArray(obj.allowedNativeTools)) {
      return false;
    }
    if (obj.systemPrompt !== undefined && typeof obj.systemPrompt !== 'string') {
      return false;
    }
    if (obj.promptFile !== undefined && typeof obj.promptFile !== 'string') {
      return false;
    }
    if (obj.toolHandler !== undefined && typeof obj.toolHandler !== 'string') {
      return false;
    }
    if (obj.fileSizeLimit !== undefined && typeof obj.fileSizeLimit !== 'number') {
      return false;
    }
    if (obj.allowedFileTypes !== undefined && !Array.isArray(obj.allowedFileTypes)) {
      return false;
    }
    if (obj.connectionId !== undefined && typeof obj.connectionId !== 'string') {
      return false;
    }
    if (obj.provider !== undefined && typeof obj.provider !== 'string') {
      return false;
    }
    if (obj.baseUrl !== undefined && typeof obj.baseUrl !== 'string') {
      return false;
    }
    if (obj.apiKey !== undefined && typeof obj.apiKey !== 'string') {
      return false;
    }
    if (obj.model !== undefined && typeof obj.model !== 'string') {
      return false;
    }
    if (obj.metadata !== undefined && (typeof obj.metadata !== 'object' || obj.metadata === null)) {
      return false;
    }

    return true;
  }

  /**
   * Get the file path for a specific persona
   * @param personaId - The unique identifier for the persona
   * @param extension - Optional file extension (defaults to 'json')
   * @returns The absolute path to the persona file
   */
  private static getPersonaFilePath(personaId: string, extension: string = 'json'): string {
    const personasDir = FileService.getPersonasDir();
    return resolveRegistryFile(personasDir, personaId, extension);
  }

  /**
   * List all persona files in the personas directory
   * @returns Promise resolving to an array of persona filenames
   */
  private static async listPersonaFiles(): Promise<string[]> {
    try {
      const personasDir = FileService.getPersonasDir();
      const files = await fs.promises.readdir(personasDir);

      // Filter for JSON files and remove the extension to get persona IDs
      return files
        .filter(file => file.endsWith('.json'))
        .map(file => file.replace(/\.json$/, ''));
    } catch (error) {
      console.error('Error listing persona files:', error);
      return [];
    }
  }

  /**
   * Save a persona configuration to file
   * @param personaId - The unique identifier for the persona
   * @param config - The persona configuration to save
   * @throws Error if saving fails
   */
  private static async savePersonaConfig(personaId: string, config: PersonaConfig): Promise<void> {
    try {
      const filePath = this.getPersonaFilePath(personaId);

      // Write the configuration with proper formatting
      await writePrivateFile(filePath, JSON.stringify(config, null, 2));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to save persona config for '${personaId}': ${message}`);
    }
  }

  /**
   * Load a persona configuration from file
   * @param personaId - The unique identifier for the persona
   * @returns Promise resolving to the persona config or null if not found
   */
  private static async loadPersonaConfig(personaId: string): Promise<PersonaConfig | null> {
    try {
      const filePath = this.getPersonaFilePath(personaId);

      // Check if file exists
      if (!fs.existsSync(filePath)) {
        return null;
      }

      // Read and parse the configuration
      const content = await fs.promises.readFile(filePath, 'utf-8');
      const config = JSON.parse(content);

      return config;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to load persona config for '${personaId}': ${message}`);
    }
  }

  /**
   * Delete a persona configuration file
   * @param personaId - The unique identifier for the persona
   * @returns Promise resolving to true if deleted, false if not found
   */
  private static async deletePersonaConfig(personaId: string): Promise<boolean> {
    try {
      const filePath = this.getPersonaFilePath(personaId);

      // Check if file exists
      if (!fs.existsSync(filePath)) {
        return false;
      }

      // Delete the file
      await fs.promises.unlink(filePath);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to delete persona config for '${personaId}': ${message}`);
    }
  }
}
