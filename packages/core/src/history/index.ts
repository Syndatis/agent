/**
 * History Management System
 *
 * Exports for managing conversation history in workflows.
 */

// History Manager
export {
  HistoryManager,
  extractConversationSummary,
  type HistorySnapshot,
  type ContextPreservationOptions,
} from './HistoryManager.js';

// Spawn Manager
export {
  SpawnManager,
  getSpawnManager,
  resetSpawnManager,
  mergeSpawnResults,
  validateSpawnConfig,
  type SpawnResult,
  type SpawnContext,
  type SpawnExecutorConfig,
} from './SpawnManager.js';
