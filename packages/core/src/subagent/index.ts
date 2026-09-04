/**
 * Subagent System
 *
 * Exports for managing spawned subagent workflows.
 */

export {
  SubagentManager,
  getSubagentManager,
  resetSubagentManager,
  type SubagentConfig,
  type SubagentEventData,
  type SimpleSubagentHandle,
} from './SubagentManager.js';

// Re-export types from types module
export {
  SubagentEventType,
  type SubagentHandle,
  type SubagentStatus,
  type SubagentStartedData,
  type SubagentStateChangedData,
  type SubagentProgressData,
  type SubagentCompletedData,
  type SubagentFailedData,
  type SubagentHumanInputRequiredData,
  type HumanInputResponse,
} from '../types/subagent.js';
