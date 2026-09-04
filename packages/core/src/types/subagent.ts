/**
 * Subagent System Types
 *
 * Defines types for running workflows as subagents with async event-based
 * communication between parent and child agents.
 */

import type { WorkflowResult } from './state-machine.js';

/**
 * Subagent event types for event-based communication.
 */
export enum SubagentEventType {
  /** Subagent has started execution */
  Started = 'subagent:started',
  /** Subagent transitioned to a new state */
  StateChanged = 'subagent:state_changed',
  /** Subagent reports progress */
  Progress = 'subagent:progress',
  /** Subagent completed successfully */
  Completed = 'subagent:completed',
  /** Subagent failed with an error */
  Failed = 'subagent:failed',
  /** Subagent paused (e.g., waiting for human input) */
  Paused = 'subagent:paused',
  /** Subagent resumed after pause */
  Resumed = 'subagent:resumed',
  /** Subagent requires human input */
  HumanInputRequired = 'subagent:human_input_required',
  /** Subagent was aborted */
  Aborted = 'subagent:aborted',
}

/**
 * Base interface for all subagent events.
 */
export interface BaseSubagentEvent {
  /** Event type */
  type: SubagentEventType;
  /** Unique subagent ID */
  subagentId: string;
  /** Parent agent ID (if this is a nested subagent) */
  parentAgentId?: string;
  /** Event timestamp */
  timestamp: Date;
  /** Workflow name */
  workflowName: string;
}

/**
 * Event data for SubagentEventType.Started
 */
export interface SubagentStartedEvent extends BaseSubagentEvent {
  type: SubagentEventType.Started;
  data: {
    /** Initial state name */
    initialState: string;
    /** Initial parameters passed to subagent */
    initialParams: Record<string, unknown>;
  };
}

/**
 * Event data for SubagentEventType.StateChanged
 */
export interface SubagentStateChangedEvent extends BaseSubagentEvent {
  type: SubagentEventType.StateChanged;
  data: {
    /** Previous state name */
    previousState: string;
    /** Current state name */
    currentState: string;
    /** Current state type */
    stateType: string;
    /** Current iteration count */
    iteration: number;
  };
}

/**
 * Event data for SubagentEventType.Progress
 */
export interface SubagentProgressEvent extends BaseSubagentEvent {
  type: SubagentEventType.Progress;
  data: {
    /** Current state name */
    currentState: string;
    /** Progress message */
    message: string;
    /** Progress percentage (0-100) if available */
    percentage?: number;
    /** Additional details */
    details?: Record<string, unknown>;
  };
}

/**
 * Event data for SubagentEventType.Completed
 */
export interface SubagentCompletedEvent extends BaseSubagentEvent {
  type: SubagentEventType.Completed;
  data: {
    /** Final state name */
    finalState: string;
    /** Output parameters */
    outputParams: Record<string, unknown>;
    /** Total iterations executed */
    iterations: number;
    /** Execution duration in milliseconds */
    duration: number;
  };
}

/**
 * Event data for SubagentEventType.Failed
 */
export interface SubagentFailedEvent extends BaseSubagentEvent {
  type: SubagentEventType.Failed;
  data: {
    /** Error message */
    error: string;
    /** Error code */
    errorCode?: string;
    /** State where error occurred */
    state: string;
    /** Whether the error might be recoverable */
    recoverable: boolean;
    /** Stack trace if available */
    stack?: string;
  };
}

/**
 * Event data for SubagentEventType.Paused
 */
export interface SubagentPausedEvent extends BaseSubagentEvent {
  type: SubagentEventType.Paused;
  data: {
    /** Current state name */
    state: string;
    /** Reason for pause */
    reason: 'human_input' | 'timeout' | 'manual' | 'error';
    /** When the pause will timeout (if applicable) */
    timeoutAt?: Date;
  };
}

/**
 * Event data for SubagentEventType.Resumed
 */
export interface SubagentResumedEvent extends BaseSubagentEvent {
  type: SubagentEventType.Resumed;
  data: {
    /** State being resumed */
    state: string;
    /** What triggered the resume */
    trigger: 'human_input' | 'timeout' | 'manual';
  };
}

/**
 * Event data for SubagentEventType.HumanInputRequired
 */
export interface SubagentHumanInputRequiredEvent extends BaseSubagentEvent {
  type: SubagentEventType.HumanInputRequired;
  data: {
    /** Current state name */
    state: string;
    /** Prompt to display to human */
    prompt: string;
    /** Available options */
    options: Array<{
      name: string;
      label: string;
      description?: string;
      requiredParams?: Array<{
        name: string;
        type: string;
        label: string;
        required: boolean;
      }>;
    }>;
    /** Timeout in milliseconds */
    timeout?: number;
    /** Default option if timeout */
    defaultOption?: string;
  };
}

/**
 * Event data for SubagentEventType.Aborted
 */
export interface SubagentAbortedEvent extends BaseSubagentEvent {
  type: SubagentEventType.Aborted;
  data: {
    /** State where abort occurred */
    state: string;
    /** Reason for abort */
    reason: string;
    /** Who initiated the abort */
    initiator: 'parent' | 'user' | 'system';
  };
}

/**
 * Union type of all subagent events.
 */
export type SubagentEvent =
  | SubagentStartedEvent
  | SubagentStateChangedEvent
  | SubagentProgressEvent
  | SubagentCompletedEvent
  | SubagentFailedEvent
  | SubagentPausedEvent
  | SubagentResumedEvent
  | SubagentHumanInputRequiredEvent
  | SubagentAbortedEvent;

/**
 * Extract event data type for a specific event type.
 */
export type SubagentEventData<T extends SubagentEventType> =
  T extends SubagentEventType.Started ? SubagentStartedEvent['data'] :
  T extends SubagentEventType.StateChanged ? SubagentStateChangedEvent['data'] :
  T extends SubagentEventType.Progress ? SubagentProgressEvent['data'] :
  T extends SubagentEventType.Completed ? SubagentCompletedEvent['data'] :
  T extends SubagentEventType.Failed ? SubagentFailedEvent['data'] :
  T extends SubagentEventType.Paused ? SubagentPausedEvent['data'] :
  T extends SubagentEventType.Resumed ? SubagentResumedEvent['data'] :
  T extends SubagentEventType.HumanInputRequired ? SubagentHumanInputRequiredEvent['data'] :
  T extends SubagentEventType.Aborted ? SubagentAbortedEvent['data'] :
  never;

/**
 * Subagent status.
 */
export type SubagentStatus = 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'aborted';

/**
 * Response for human input.
 */
export interface HumanInputResponse {
  /** Selected option name */
  option: string;
  /** Additional parameters provided by human */
  params?: Record<string, unknown>;
}

/**
 * Event callback type.
 */
export type SubagentEventCallback<T extends SubagentEventType = SubagentEventType> =
  (event: Extract<SubagentEvent, { type: T }>) => void;

/**
 * Subagent handle returned from state_machine:run.
 *
 * This handle allows the parent to:
 * - Subscribe to events
 * - Wait for completion
 * - Respond to human input requests
 * - Abort the subagent
 */
export interface SubagentHandle {
  /** Unique subagent ID */
  id: string;
  /** Workflow name being executed */
  workflowName: string;
  /** Current status */
  status: SubagentStatus;
  /** Current state name */
  currentState: string;
  /** Parent agent ID if this is nested */
  parentAgentId?: string;

  /**
   * Subscribe to a specific event type.
   */
  on<T extends SubagentEventType>(
    event: T,
    callback: SubagentEventCallback<T>
  ): () => void;

  /**
   * Subscribe to all events.
   */
  onAny(callback: (event: SubagentEvent) => void): () => void;

  /**
   * Wait for the subagent to complete (successfully or with error).
   * Returns the workflow result.
   */
  waitForCompletion(): Promise<WorkflowResult>;

  /**
   * Respond to a human input request.
   * Only valid when status is 'paused' due to HumanInputRequired.
   */
  respondToHumanInput(response: HumanInputResponse): void;

  /**
   * Abort the subagent execution.
   * @param reason - Reason for aborting
   */
  abort(reason?: string): Promise<void>;

  /**
   * Get the current state parameters.
   * Returns a snapshot of the current params.
   */
  getParams(): Record<string, unknown>;
}

/**
 * Options for spawning a subagent.
 */
export interface SpawnSubagentOptions {
  /** Workflow name or configuration */
  workflow: string;
  /** Initial parameters */
  params?: Record<string, unknown>;
  /** Parent agent ID for nesting */
  parentAgentId?: string;
  /** Whether to wait for completion */
  waitForCompletion?: boolean;
  /** Timeout for the subagent */
  timeout?: number;
}

/**
 * Subagent registry entry.
 */
export interface SubagentRegistryEntry {
  /** Unique ID */
  id: string;
  /** Workflow name */
  workflowName: string;
  /** Current status */
  status: SubagentStatus;
  /** Start time */
  startedAt: Date;
  /** End time (if completed/failed/aborted) */
  endedAt?: Date;
  /** Parent agent ID */
  parentAgentId?: string;
  /** Current state */
  currentState: string;
  /** Iteration count */
  iterations: number;
}

/**
 * Type guard for checking if an event is of a specific type.
 */
export function isSubagentEvent<T extends SubagentEventType>(
  event: SubagentEvent,
  type: T
): event is Extract<SubagentEvent, { type: T }> {
  return event.type === type;
}

/**
 * Create a base event object.
 */
export function createSubagentEvent<T extends SubagentEventType>(
  type: T,
  subagentId: string,
  workflowName: string,
  data: SubagentEventData<T>,
  parentAgentId?: string
): Extract<SubagentEvent, { type: T }> {
  return {
    type,
    subagentId,
    workflowName,
    parentAgentId,
    timestamp: new Date(),
    data,
  } as Extract<SubagentEvent, { type: T }>;
}

/**
 * Simplified data types for internal use in SubagentManager.
 * These are lighter-weight versions used for emitting events.
 */
export interface SubagentStartedData {
  subagentId: string;
  workflowName: string;
  initialState: string;
}

export interface SubagentStateChangedData {
  subagentId: string;
  fromState: string;
  toState: string;
}

export interface SubagentProgressData {
  subagentId: string;
  message: string;
  data?: Record<string, unknown>;
}

export interface SubagentCompletedData {
  subagentId: string;
  output: Record<string, unknown>;
  returnParams: string[];
}

export interface SubagentFailedData {
  subagentId: string;
  error: string;
  lastState?: string;
}

export interface SubagentHumanInputRequiredData {
  subagentId: string;
  prompt: string;
  options: Array<{ name: string; label: string }>;
  requiredParams?: string[];
}
