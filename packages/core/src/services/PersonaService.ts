import * as fs from 'fs';

import { withCurrentProvider } from '../types/connection.js';

import { conflictError, invalidInput, notFoundError, withErrorContext } from './client-error.js';
import { ConnectionService } from './ConnectionService.js';
import { FileService } from './FileService.js';
import { configId } from './ids.js';
import { JsonRegistry } from './json-registry.js';
import { applyRecordUpdates, type RecordUpdates } from './merge-updates.js';
import {
  isConfigId,
  resolveContainedFilename,
  writePrivateFile,
} from './secure-files.js';

/**
 * Prompt files this service names (`<slug>-prompt-<hash>.txt`). Only those
 * are deleted when a persona moves to a new prompt: a shipped prompt
 * (`reviewer.txt`, provisioned by core's install script) or a file the user
 * placed by hand is left where it is.
 */
const GENERATED_PROMPT_FILE = /(^|-)prompt-[0-9a-f]{6}\.txt$/;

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
  /** Reference to a connection configuration ID; empty (or absent) runs the persona on the default connection. */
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

/** An update to a stored persona: a field left out is kept, a field set to null is removed. */
export type PersonaUpdates = RecordUpdates<PersonaConfig>;

/**
 * Service for managing persona configurations
 * Provides high-level operations for persona CRUD operations and validation
 */
export class PersonaService {
  private static readonly personas = new JsonRegistry<PersonaConfig>(
    () => FileService.getPersonasDir(),
    'persona config',
  );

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
    config = withPersonaId(config);
    try {
      // Validate the persona configuration
      const validation = await this.validatePersona(config);
      if (!validation.isValid) {
        throw invalidInput(`Persona validation failed: ${validation.errors.join(', ')}`);
      }

      // Check if persona ID already exists
      const existingConfig = await this.getPersona(config.id);
      if (existingConfig) {
        throw conflictError(`Persona with ID '${config.id}' already exists`);
      }

      // Validate connection reference if provided
      if (config.connectionId) {
        const connectionExists = await this.validateConnectionReference(config.connectionId);
        if (!connectionExists) {
          throw invalidInput(`Referenced connection '${config.connectionId}' does not exist`);
        }
      }

      // Set default values if not provided
      const completeConfig = this.ensureDefaults(config);

      // Save the persona configuration
      await this.savePersonaConfig(config.id, completeConfig);

      return completeConfig;
    } catch (error) {
      throw withErrorContext(`Failed to create persona '${config.id}'`, error);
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
        throw invalidInput('Persona ID cannot be empty');
      }

      return await this.loadPersonaConfig(personaId);
    } catch (error) {
      throw withErrorContext(`Failed to get persona '${personaId}'`, error);
    }
  }

  /**
   * List all available personas
   * @returns Promise resolving to an array of all persona configurations
   */
  static async listPersonas(): Promise<PersonaConfig[]> {
    return (await this.personas.list()).map(withCurrentProvider);
  }

  /**
   * Update an existing persona
   * @param personaId - The unique identifier of the persona to update
   * @param updates - Fields to change; a field left out is kept, a field set to null is removed
   * @returns Promise resolving to the updated persona configuration or null if not found
   */
  static async updatePersona(
    personaId: string,
    updates: PersonaUpdates
  ): Promise<PersonaConfig | null> {
    try {
      const existingConfig = await this.getPersona(personaId);
      if (!existingConfig) {
        return null;
      }
      const updatedConfig = await this.mergeAndValidate(personaId, existingConfig, updates);
      await this.savePersonaConfig(personaId, updatedConfig);
      return updatedConfig;
    } catch (error) {
      throw withErrorContext(`Failed to update persona '${personaId}'`, error);
    }
  }

  /**
   * `existing` with `updates` over it, validated. A null removes a field, and
   * the id is the one the file is saved under, whatever the body says.
   */
  private static async mergeAndValidate(
    personaId: string,
    existing: PersonaConfig,
    updates: PersonaUpdates,
  ): Promise<PersonaConfig> {
    if (!personaId || personaId.trim() === '') {
      throw invalidInput('Persona ID cannot be empty');
    }
    const updated: PersonaConfig = withCurrentProvider({ ...applyRecordUpdates(existing, updates), id: personaId });
    const validation = await this.validatePersona(updated);
    if (!validation.isValid) {
      throw invalidInput(`Persona validation failed: ${validation.errors.join(', ')}`);
    }
    return updated;
  }

  /**
   * Delete a persona by ID
   * @param personaId - The unique identifier of the persona to delete
   * @returns Promise resolving to true if deleted, false if not found
   */
  static async deletePersona(personaId: string): Promise<boolean> {
    try {
      if (!personaId || personaId.trim() === '') {
        throw invalidInput('Persona ID cannot be empty');
      }

      return await this.deletePersonaConfig(personaId);
    } catch (error) {
      throw withErrorContext(`Failed to delete persona '${personaId}'`, error);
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
      if (personaConfig.id && !isConfigId(personaConfig.id)) {
        errors.push('Persona ID must start with a letter or digit and contain only letters, digits, hyphens and underscores');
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
        personaConfig.allowedSubagents.some(id => typeof id !== 'string' || !isConfigId(id))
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
    return configId(name, 'persona');
  }

  // ===============================================================================================
  // UTILITY METHODS
  // ===============================================================================================

  /**
   * Export persona as JSON string
   * @param personaId - The unique identifier of the persona to export
   * @returns Promise resolving to JSON string representation of the persona
   */
  static async exportPersona(personaId: string): Promise<string> {
    try {
      const config = await this.getPersona(personaId);
      if (!config) {
        throw notFoundError(`Persona '${personaId}' not found`);
      }

      return JSON.stringify(config, null, 2);
    } catch (error) {
      throw withErrorContext(`Failed to export persona '${personaId}'`, error);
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
        throw invalidInput('Persona data cannot be empty');
      }

      let parsedConfig: unknown;
      try {
        parsedConfig = JSON.parse(personaData);
      } catch (parseError) {
        throw invalidInput(`Invalid JSON format in persona data: ${parseError instanceof Error ? parseError.message : String(parseError)}`);
      }
      if (parsedConfig && typeof parsedConfig === 'object') parsedConfig = withCurrentProvider(parsedConfig as PersonaConfig);

      // Validate the parsed configuration
      const validation = await this.validatePersona(parsedConfig);
      if (!validation.isValid) {
        throw invalidInput(`Invalid persona configuration: ${validation.errors.join(', ')}`);
      }

      const config = parsedConfig as PersonaConfig;

      // Check if persona ID already exists and generate new one if needed
      const existingConfig = await this.getPersona(config.id);
      if (existingConfig) {
        config.id = this.generatePersonaId(`${config.name}_imported`);
      }

      return await this.createPersona(config);
    } catch (error) {
      throw withErrorContext(`Failed to import persona`, error);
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
      throw withErrorContext(`Failed to get personas using connection '${connectionId}'`, error);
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

      const name = newName || `${sourceConfig.name} (Copy)`;
      const duplicatedConfig: PersonaConfig = { ...sourceConfig, id: this.generatePersonaId(name), name };

      // The copy gets a prompt file of its own: sharing the original's meant
      // that saving either one deleted the prompt the other runs on.
      if (sourceConfig.promptFile) {
        const prompt = await this.loadPromptFromFile(sourceConfig.promptFile);
        if (prompt?.trim()) {
          const { promptFile: _shared, ...rest } = duplicatedConfig;
          return await this.createPersonaWithPromptFile({ ...rest, systemPrompt: prompt });
        }
      }

      return await this.createPersona(duplicatedConfig);
    } catch (error) {
      throw withErrorContext(`Failed to duplicate persona '${personaId}'`, error);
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
    return `${configId(`${personaName} prompt`, 'prompt')}.txt`;
  }

  private static promptFilePath(promptFileName: string): string {
    return resolveContainedFilename(FileService.getPromptsDir(), promptFileName);
  }

  /**
   * Load a system prompt from a file
   * @param promptFileName - The filename of the prompt file
   * @returns Promise resolving to the prompt content or null if not found
   */
  static async loadPromptFromFile(promptFileName: string): Promise<string | null> {
    try {
      const filePath = this.promptFilePath(promptFileName);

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
      const filePath = this.promptFilePath(promptFileName);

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
   * Create a persona with automatic prompt file management: a `systemPrompt`
   * is saved to a prompt file of its own and the persona points at it.
   * Nothing is written unless the persona is valid.
   * @param config - The persona configuration
   * @returns Promise resolving to the created persona configuration
   */
  static async createPersonaWithPromptFile(config: PersonaConfig): Promise<PersonaConfig> {
    config = withPersonaId(config);
    try {
      if (!config.systemPrompt || config.promptFile) {
        return await this.createPersona(config);
      }
      const { systemPrompt, ...rest } = config;
      const validation = await this.validatePersona(rest);
      if (!validation.isValid) {
        throw invalidInput(`Persona validation failed: ${validation.errors.join(', ')}`);
      }
      const promptFile = this.generatePromptFileName(config.name);
      await writePrivateFile(this.promptFilePath(promptFile), systemPrompt);
      try {
        return await this.createPersona({ ...rest, promptFile });
      } catch (error) {
        await this.deletePromptFile(promptFile);
        throw error;
      }
    } catch (error) {
      throw withErrorContext(`Failed to create persona with prompt file`, error);
    }
  }

  /**
   * Update a persona with automatic prompt file management. A `systemPrompt`
   * goes to a new prompt file (an unchanged one keeps the file it is in); an
   * empty or null one removes the prompt. The update is validated before
   * anything is written, and the old prompt file is deleted only once the
   * persona is saved, only when this service created it, and only when no
   * other persona uses it.
   * @param personaId - The unique identifier of the persona to update
   * @param updates - Fields to change; a field set to null is removed
   * @returns Promise resolving to the updated persona configuration or null if not found
   */
  static async updatePersonaWithPromptFile(
    personaId: string,
    updates: PersonaUpdates
  ): Promise<PersonaConfig | null> {
    try {
      const existingPersona = await this.getPersona(personaId);
      if (!existingPersona) {
        return null;
      }

      const processedUpdates: PersonaUpdates = { ...updates };
      let newPrompt: { file: string; content: string } | undefined;
      if (updates.systemPrompt !== undefined) {
        const text = updates.systemPrompt;
        processedUpdates.systemPrompt = null;
        if (text && text.trim()) {
          const unchanged = existingPersona.promptFile
            && (await this.loadPromptFromFile(existingPersona.promptFile)) === text;
          if (!unchanged) {
            const file = this.generatePromptFileName(updates.name || existingPersona.name);
            newPrompt = { file, content: text };
            processedUpdates.promptFile = file;
          }
        } else {
          processedUpdates.promptFile = null;
        }
      }

      const updatedPersona = await this.mergeAndValidate(personaId, existingPersona, processedUpdates);

      if (newPrompt) {
        await writePrivateFile(this.promptFilePath(newPrompt.file), newPrompt.content);
      }
      try {
        await this.savePersonaConfig(personaId, updatedPersona);
      } catch (error) {
        if (newPrompt) await this.deletePromptFile(newPrompt.file);
        throw error;
      }

      if (existingPersona.promptFile && existingPersona.promptFile !== updatedPersona.promptFile) {
        await this.releasePromptFile(existingPersona.promptFile, personaId);
      }
      return updatedPersona;
    } catch (error) {
      throw withErrorContext(`Failed to update persona with prompt file`, error);
    }
  }

  /** Delete a prompt file a persona no longer uses, when this service created it and no other persona uses it. */
  private static async releasePromptFile(promptFileName: string, personaId: string): Promise<void> {
    if (!GENERATED_PROMPT_FILE.test(promptFileName)) return;
    const personas = await this.listPersonas();
    if (personas.some((persona) => persona.id !== personaId && persona.promptFile === promptFileName)) return;
    await this.deletePromptFile(promptFileName);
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
    // Neither: the persona runs on the default connection (the shipped
    // personas have "connectionId": ""). Inline connection fields without a
    // provider would be ignored, so they are refused.
    else if ([config.baseUrl, config.apiKey, config.model].some(field => field !== undefined)) {
      errors.push('baseUrl, apiKey and model need a provider (legacy connection configuration), or set a connectionId');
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
        break;

      case 'anthropic':
        if (!config.apiKey) {
          errors.push('Anthropic requires an API key');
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

  private static async savePersonaConfig(personaId: string, config: PersonaConfig): Promise<void> {
    await this.personas.save(personaId, withCurrentProvider(config));
  }

  /** A persona whose inline connection names a retired provider type (`lmstudio`, …) reads as `openai-compatible`. */
  private static async loadPersonaConfig(personaId: string): Promise<PersonaConfig | null> {
    const config = await this.personas.load(personaId);
    return config && withCurrentProvider(config);
  }

  private static async deletePersonaConfig(personaId: string): Promise<boolean> {
    return this.personas.delete(personaId);
  }
}

/**
 * `config` with an id made from its name when the client sent a name but no
 * id, and a retired provider type in its inline connection read as `openai-compatible`.
 */
function withPersonaId(config: PersonaConfig): PersonaConfig {
  config = withCurrentProvider(config);
  return !config.id?.trim() && config.name?.trim() ? { ...config, id: PersonaService.generatePersonaId(config.name) } : config;
}
