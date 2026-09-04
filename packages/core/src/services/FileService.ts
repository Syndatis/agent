import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { ConnectionConfig } from '../types/connection.js';

import {
  ensurePrivateDirectory,
  resolveContainedFilename,
  resolveRegistryFile,
  writePrivateFile,
} from './secure-files.js';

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

  /**
   * Get the file path for a specific connection or speech configuration
   * @param connectionId - The unique identifier for the connection or speech configuration
   * @param extension - Optional file extension (defaults to 'json')
   * @returns The absolute path to the connection or speech configuration file
   */
  static getConnectionFilePath(connectionId: string, extension: string = 'json'): string {
    const connectionsDir = this.getConnectionsDir();
    return resolveRegistryFile(connectionsDir, connectionId, extension);
  }

  /**
   * List all connection files in the connections directory
   * This includes both general connection configurations and speech processing configurations
   * @returns Promise resolving to an array of connection filenames (without extensions)
   */
  static async listConnectionFiles(): Promise<string[]> {
    try {
      const connectionsDir = this.getConnectionsDir();
      const files = await fsPromises.readdir(connectionsDir);

      // Filter for JSON files and remove the extension to get connection IDs
      return files
        .filter(file => file.endsWith('.json'))
        .map(file => file.replace(/\.json$/, ''));
    } catch (error) {
      console.error('Error listing connection files:', error);
      return [];
    }
  }

  /**
   * Save a connection or speech configuration to file
   * @param connectionId - The unique identifier for the connection or speech configuration
   * @param config - The connection or speech configuration to save
   * @throws Error if saving fails
   */
  static async saveConnectionConfig(connectionId: string, config: ConnectionConfig): Promise<void> {
    try {
      const filePath = this.getConnectionFilePath(connectionId);

      // Ensure the connections directory exists
      const connectionsDir = this.getConnectionsDir();
      ensurePrivateDirectory(connectionsDir);

      // Write the configuration with proper formatting
      await writePrivateFile(filePath, JSON.stringify(config, null, 2));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to save connection config for '${connectionId}': ${message}`);
    }
  }

  /**
   * Load a connection or speech configuration from file
   * @param connectionId - The unique identifier for the connection or speech configuration
   * @returns Promise resolving to the connection or speech config or null if not found
   */
  static async loadConnectionConfig(connectionId: string): Promise<ConnectionConfig | null> {
    try {
      const filePath = this.getConnectionFilePath(connectionId);

      // Check if file exists
      if (!fs.existsSync(filePath)) {
        return null;
      }

      // Read and parse the configuration
      const content = await fsPromises.readFile(filePath, 'utf-8');
      const config = JSON.parse(content);

      return config;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to load connection config for '${connectionId}': ${message}`);
    }
  }

  /**
   * Delete a connection or speech configuration file
   * @param connectionId - The unique identifier for the connection or speech configuration
   * @returns Promise resolving to true if deleted, false if not found
   */
  static async deleteConnectionConfig(connectionId: string): Promise<boolean> {
    try {
      const filePath = this.getConnectionFilePath(connectionId);

      // Check if file exists
      if (!fs.existsSync(filePath)) {
        return false;
      }

      // Delete the file
      await fsPromises.unlink(filePath);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to delete connection config for '${connectionId}': ${message}`);
    }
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
