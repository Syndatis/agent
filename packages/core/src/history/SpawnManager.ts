/**
 * Spawn Manager
 *
 * Manages spawned subagents with isolated history and parameter inheritance.
 * Used when a state has historyMode: 'spawn'.
 */

import type { LLMExecutor } from '../classes/LLMExecutor.js';
import type { SpawnConfig } from '../types/state-machine.js';

/**
 * Result of a spawned agent execution.
 */
export interface SpawnResult {
  /** Whether the spawn completed successfully */
  success: boolean;
  /** Output parameters from the spawned agent */
  outputParams: Map<string, unknown>;
  /** Error message if failed */
  error?: string;
  /** Number of iterations executed */
  iterations: number;
  /** Duration in milliseconds */
  duration: number;
}

/**
 * Context for a spawned agent.
 */
export interface SpawnContext {
  /** Spawned agent's parameter map */
  params: Map<string, unknown>;
  /** Parent agent's parameter map */
  parentParams: Map<string, unknown>;
  /** Spawn configuration */
  config: SpawnConfig;
  /** Start time */
  startTime: Date;
  /** Spawn ID */
  id: string;
}

/**
 * Spawn Manager - handles isolated subagent execution.
 */
export class SpawnManager {
  private activeSpawns: Map<string, SpawnContext> = new Map();
  private spawnCounter = 0;

  /**
   * Create parameters for a spawned agent based on spawn config.
   *
   * @param parentParams - Parent agent's parameters
   * @param config - Spawn configuration
   * @returns New parameter map for the spawned agent
   */
  createSpawnParams(
    parentParams: Map<string, unknown>,
    config: SpawnConfig
  ): Map<string, unknown> {
    const spawnParams = new Map<string, unknown>();

    // Copy only inherited parameters
    if (config.inheritParams) {
      for (const paramName of config.inheritParams) {
        if (parentParams.has(paramName)) {
          spawnParams.set(paramName, parentParams.get(paramName));
        }
      }
    }

    return spawnParams;
  }

  /**
   * Start tracking a spawned agent.
   *
   * @param parentParams - Parent agent's parameters
   * @param config - Spawn configuration
   * @returns Spawn context with unique ID
   */
  startSpawn(
    parentParams: Map<string, unknown>,
    config: SpawnConfig
  ): SpawnContext {
    const id = `spawn_${++this.spawnCounter}_${Date.now()}`;

    const context: SpawnContext = {
      id,
      params: this.createSpawnParams(parentParams, config),
      parentParams,
      config,
      startTime: new Date(),
    };

    this.activeSpawns.set(id, context);
    return context;
  }

  /**
   * Complete a spawned agent and return parameters to parent.
   *
   * @param spawnId - Spawn ID
   * @param spawnParams - Final parameters from spawned agent
   * @returns Parameters to merge back into parent
   */
  completeSpawn(
    spawnId: string,
    spawnParams: Map<string, unknown>
  ): Map<string, unknown> {
    const context = this.activeSpawns.get(spawnId);
    if (!context) {
      throw new Error(`Unknown spawn ID: ${spawnId}`);
    }

    const returnParams = new Map<string, unknown>();

    // Copy only return parameters
    if (context.config.returnParams) {
      for (const paramName of context.config.returnParams) {
        if (spawnParams.has(paramName)) {
          returnParams.set(paramName, spawnParams.get(paramName));
        }
      }
    }

    // Clean up
    this.activeSpawns.delete(spawnId);

    return returnParams;
  }

  /**
   * Abort a spawned agent.
   *
   * @param spawnId - Spawn ID to abort
   */
  abortSpawn(spawnId: string): void {
    this.activeSpawns.delete(spawnId);
  }

  /**
   * Get a spawn context by ID.
   *
   * @param spawnId - Spawn ID
   * @returns Spawn context if found
   */
  getSpawnContext(spawnId: string): SpawnContext | undefined {
    return this.activeSpawns.get(spawnId);
  }

  /**
   * Get all active spawn IDs.
   */
  getActiveSpawnIds(): string[] {
    return Array.from(this.activeSpawns.keys());
  }

  /**
   * Check if a spawn is active.
   *
   * @param spawnId - Spawn ID to check
   * @returns true if spawn is active
   */
  isSpawnActive(spawnId: string): boolean {
    return this.activeSpawns.has(spawnId);
  }

  /**
   * Get the number of active spawns.
   */
  getActiveSpawnCount(): number {
    return this.activeSpawns.size;
  }

  /**
   * Clear all active spawns.
   */
  clearAllSpawns(): void {
    this.activeSpawns.clear();
  }

  /**
   * Create an executor configuration for a spawned agent.
   * This prepares the executor settings without the actual messages.
   *
   * @param parentExecutor - Parent agent's executor
   * @returns Configuration object for creating a new executor
   */
  createSpawnExecutorConfig(parentExecutor: LLMExecutor): SpawnExecutorConfig {
    return {
      // Copy model settings from parent
      model: parentExecutor.getModel?.() ?? undefined,
      systemPrompt: parentExecutor.getSystemPrompt() ?? undefined,
      // Spawned agents start with clean message history
      clearHistory: true,
    };
  }
}

/**
 * Configuration for creating a spawned executor.
 */
export interface SpawnExecutorConfig {
  /** Model to use */
  model?: string;
  /** System prompt */
  systemPrompt?: string;
  /** Whether to clear history */
  clearHistory: boolean;
}

/**
 * Merge returned parameters from a spawn back into parent parameters.
 *
 * @param parentParams - Parent's parameter map
 * @param returnedParams - Parameters returned from spawn
 */
export function mergeSpawnResults(
  parentParams: Map<string, unknown>,
  returnedParams: Map<string, unknown>
): void {
  for (const [key, value] of returnedParams) {
    parentParams.set(key, value);
  }
}

/**
 * Validate a spawn configuration.
 *
 * @param config - Spawn configuration to validate
 * @returns Error message if invalid, null if valid
 */
export function validateSpawnConfig(config: SpawnConfig): string | null {
  // inheritParams must be strings if provided
  if (config.inheritParams) {
    if (!Array.isArray(config.inheritParams)) {
      return 'inheritParams must be an array';
    }
    for (const param of config.inheritParams) {
      if (typeof param !== 'string') {
        return 'inheritParams must contain only strings';
      }
    }
  }

  // returnParams must be strings if provided
  if (config.returnParams) {
    if (!Array.isArray(config.returnParams)) {
      return 'returnParams must be an array';
    }
    for (const param of config.returnParams) {
      if (typeof param !== 'string') {
        return 'returnParams must contain only strings';
      }
    }
  }

  // maxIterations must be positive if provided
  if (config.maxIterations !== undefined && config.maxIterations <= 0) {
    return 'maxIterations must be positive';
  }

  return null;
}

/**
 * Global spawn manager instance.
 */
let globalSpawnManager: SpawnManager | null = null;

/**
 * Get the global spawn manager.
 */
export function getSpawnManager(): SpawnManager {
  if (!globalSpawnManager) {
    globalSpawnManager = new SpawnManager();
  }
  return globalSpawnManager;
}

/**
 * Reset the global spawn manager (for testing).
 */
export function resetSpawnManager(): void {
  if (globalSpawnManager) {
    globalSpawnManager.clearAllSpawns();
  }
  globalSpawnManager = null;
}
