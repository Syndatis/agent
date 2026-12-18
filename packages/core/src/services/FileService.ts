import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { ConnectionConfig, withCurrentProvider } from '../types/connection.js';

import { JsonRegistry } from './json-registry.js';
import { ensurePrivateDirectory, resolveContainedFilename } from './secure-files.js';

/**
 * Service for managing file operations including connection and speech configuration storage
 * Provides low-level operations for storing and retrieving configurations in ~/.synagent/connections/
 * Works with both general connection configurations and speech processing configurations (STT/TTS)
 */
export class FileService {
  static getSynagentDir(): string {
    const homeDir = os.homedir();
    const synagentDir = path.join(homeDir, '.synagent');
    
    return ensurePrivateDirectory(synagentDir);
  }

  static ensureFile(sourcePath: string, targetFileName: string): string {
    const targetPath = resolveContainedFilename(this.getSynagentDir(), targetFileName);
    
    // Copy file if it doesn't exist in target location
    if (!fs.existsSync(targetPath) && fs.existsSync(sourcePath)) {
      fs.copyFileSync(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
      if (process.platform !== 'win32') fs.chmodSync(targetPath, 0o600);
    }
    
    return targetPath;
  }

  static getPersonasDir(): string {
    const personasDir = path.join(this.getSynagentDir(), 'personas');

    return ensurePrivateDirectory(personasDir);
  }

  static getPromptsDir(): string {
    return ensurePrivateDirectory(path.join(this.getSynagentDir(), 'prompts'));
  }

  /**
   * Get the connections directory path
   * Creates the directory if it doesn't exist
   * This directory stores both general connection configurations and speech processing configurations
   * @returns The absolute path to the connections directory
   */
  static getConnectionsDir(): string {
    const connectionsDir = path.join(this.getSynagentDir(), 'connections');

    return ensurePrivateDirectory(connectionsDir);
  }

  private static readonly connections = new JsonRegistry<ConnectionConfig>(
    () => FileService.getConnectionsDir(),
    'connection config',
  );

  /**
   * Get the file path for a specific connection or speech configuration
   * @param connectionId - The unique identifier for the connection or speech configuration
   * @param extension - Optional file extension (defaults to 'json')
   * @returns The absolute path to the connection or speech configuration file
   */
  static getConnectionFilePath(connectionId: string, extension: string = 'json'): string {
    return this.connections.filePath(connectionId, extension);
  }

  /** The ids of the connection files in the connections directory (speech configurations included). */
  static async listConnectionFiles(): Promise<string[]> {
    return this.connections.ids();
  }

  /** Save a connection or speech configuration, privately and atomically. A retired provider type is saved as what it is now. */
  static async saveConnectionConfig(connectionId: string, config: ConnectionConfig): Promise<void> {
    await this.connections.save(connectionId, withCurrentProvider(config));
  }

  /**
   * Load a connection or speech configuration, or null when it has no file.
   * A file naming a retired provider type (`lmstudio`, `ollama`, …) reads as
   * the `openai-compatible` connection it ran as.
   */
  static async loadConnectionConfig(connectionId: string): Promise<ConnectionConfig | null> {
    const config = await this.connections.load(connectionId);
    return config && withCurrentProvider(config);
  }

  /** Delete a connection or speech configuration file: true if deleted, false if not found. */
  static async deleteConnectionConfig(connectionId: string): Promise<boolean> {
    return this.connections.delete(connectionId);
  }

  /**
   * Type guard to validate connection or speech configuration
   * @param config - The object to validate
   * @returns True if the object is a valid ConnectionConfig
   */
  static validateConnectionConfig(config: unknown): config is ConnectionConfig {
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
    if (typeof obj.provider !== 'string' || obj.provider.trim() === '') {
      return false;
    }

    // Check optional fields have correct types if present
    if (obj.baseUrl !== undefined && typeof obj.baseUrl !== 'string') {
      return false;
    }
    if (obj.apiKey !== undefined && typeof obj.apiKey !== 'string') {
      return false;
    }
    if (obj.model !== undefined && typeof obj.model !== 'string') {
      return false;
    }
    if (obj.timeout !== undefined && typeof obj.timeout !== 'number') {
      return false;
    }
    if (obj.stallTimeout !== undefined && typeof obj.stallTimeout !== 'number') {
      return false;
    }
    if (obj.metadata !== undefined && (typeof obj.metadata !== 'object' || obj.metadata === null)) {
      return false;
    }

    // Check retryPolicy structure if present
    if (obj.retryPolicy !== undefined) {
      if (typeof obj.retryPolicy !== 'object' || obj.retryPolicy === null) {
        return false;
      }
      const retryPolicy = obj.retryPolicy as Record<string, unknown>;
      if (typeof retryPolicy.maxRetries !== 'number' || retryPolicy.maxRetries < 0) {
        return false;
      }
      if (typeof retryPolicy.initialDelay !== 'number' || retryPolicy.initialDelay < 0) {
        return false;
      }
      if (typeof retryPolicy.maxDelay !== 'number' || retryPolicy.maxDelay < 0) {
        return false;
      }
      if (typeof retryPolicy.backoffMultiplier !== 'number' || retryPolicy.backoffMultiplier <= 0) {
        return false;
      }
      if (retryPolicy.useJitter !== undefined && typeof retryPolicy.useJitter !== 'boolean') {
        return false;
      }
    }

    return true;
  }
}
