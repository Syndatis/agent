/**
 * Subagent Manager
 *
 * Manages spawned subagents for running nested workflows.
 * Provides async execution with event-based communication.
 */

import { EventEmitter } from 'events';

import type { Instrumentation, InstrumentationEvent } from '../lib/instrumentation.js';
import type {
  SubagentStatus,
  SubagentStartedData,
  SubagentStateChangedData,
  SubagentProgressData,
  SubagentCompletedData,
  SubagentFailedData,
  SubagentHumanInputRequiredData,
  HumanInputResponse,
} from '../types/subagent.js';

/**
 * Subagent event data union.
 */
export type SubagentEventData =
  | SubagentStartedData
  | SubagentStateChangedData
  | SubagentProgressData
  | SubagentCompletedData
  | SubagentFailedData
  | SubagentHumanInputRequiredData;

/**
 * Subagent configuration.
 */
export interface SubagentConfig {
  /** Unique subagent ID */
  id: string;
  /** Workflow name or path */
  workflowName: string;
  /** Initial parameters */
  params?: Record<string, unknown>;
  /** Parameters to inherit from parent */
  inheritParams?: string[];
  /** Parameters to return to parent */
  returnParams?: string[];
  /** Parent parameter map for inheritance */
  parentParams?: Map<string, unknown>;
  /** Instrumentation handler */
  instrumentation?: Instrumentation;
  /** Owning tool/session scope; prevents cross-session status/output access. */
  ownerId?: string;
}

/**
 * Internal subagent state.
 */
interface SubagentState {
  config: SubagentConfig;
  status: SubagentStatus;
  currentState?: string;
  params: Map<string, unknown>;
  output?: Record<string, unknown>;
  error?: string;
  emitter: EventEmitter;
  abortController: AbortController;
  humanInputResolver?: (response: HumanInputResponse) => void;
}

/**
 * Simple subagent handle interface.
 * A lightweight version used internally.
 */
export interface SimpleSubagentHandle {
  id: string;
  status: SubagentStatus;
  currentState?: string;
  output?: Record<string, unknown>;
  error?: string;
  on(event: string, callback: (data: SubagentEventData) => void): void;
  off(event: string, callback: (data: SubagentEventData) => void): void;
  waitForCompletion(): Promise<SubagentCompletedData | SubagentFailedData>;
  respondToHumanInput(response: HumanInputResponse): void;
  abort(): Promise<void>;
}

/**
 * Subagent handle implementation.
 */
class SubagentHandleImpl implements SimpleSubagentHandle {
  private state: SubagentState;

  constructor(state: SubagentState) {
    this.state = state;
  }

  get id(): string {
    return this.state.config.id;
  }

  get status(): SubagentStatus {
    return this.state.status;
  }

  get currentState(): string | undefined {
    return this.state.currentState;
  }

  get output(): Record<string, unknown> | undefined {
    return this.state.output;
  }

  get error(): string | undefined {
    return this.state.error;
  }

  on(event: string, callback: (data: SubagentEventData) => void): void {
    this.state.emitter.on(event, callback);
  }

  off(event: string, callback: (data: SubagentEventData) => void): void {
    this.state.emitter.off(event, callback);
  }

  async waitForCompletion(): Promise<SubagentCompletedData | SubagentFailedData> {
    if (this.state.status === 'completed') {
      return {
        subagentId: this.id,
        output: this.state.output || {},
        returnParams: this.state.config.returnParams || [],
      };
    }

    if (this.state.status === 'failed') {
      return {
        subagentId: this.id,
        error: this.state.error || 'Unknown error',
        lastState: this.state.currentState,
      };
    }

    return new Promise((resolve) => {
      const onCompleted = (data: SubagentCompletedData) => {
        this.state.emitter.off('Completed', onCompleted);
        this.state.emitter.off('Failed', onFailed);
        resolve(data);
      };

      const onFailed = (data: SubagentFailedData) => {
        this.state.emitter.off('Completed', onCompleted);
        this.state.emitter.off('Failed', onFailed);
        resolve(data);
      };

      this.state.emitter.on('Completed', onCompleted);
      this.state.emitter.on('Failed', onFailed);
    });
  }

  respondToHumanInput(response: HumanInputResponse): void {
    if (this.state.humanInputResolver) {
      this.state.humanInputResolver(response);
      this.state.humanInputResolver = undefined;
    }
  }

  async abort(): Promise<void> {
    this.state.abortController.abort();
    this.state.status = 'failed';
    this.state.error = 'Aborted by user';

    const event: SubagentFailedData = {
      subagentId: this.id,
      error: 'Aborted by user',
      lastState: this.state.currentState,
    };

    this.state.emitter.emit('Failed', event);
  }
}

/**
 * Singleton instance.
 */
let subagentManagerInstance: SubagentManager | null = null;

/**
 * Subagent Manager class.
 */
export class SubagentManager {
  private subagents: Map<string, SubagentState> = new Map();
  private idCounter = 0;

  /**
   * Generate a unique subagent ID.
   */
  generateId(): string {
    return `subagent_${Date.now()}_${++this.idCounter}`;
  }

  /**
   * Create a new subagent.
   */
  create(config: SubagentConfig): SimpleSubagentHandle {
    // Initialize params
    const params = new Map<string, unknown>();

    // Copy inherited params from parent
    if (config.inheritParams && config.parentParams) {
      for (const paramName of config.inheritParams) {
        if (config.parentParams.has(paramName)) {
          params.set(paramName, config.parentParams.get(paramName));
        }
      }
    }

    // Copy initial params
    if (config.params) {
      for (const [key, value] of Object.entries(config.params)) {
        params.set(key, value);
      }
    }

    const state: SubagentState = {
      config,
      status: 'pending',
      params,
      emitter: new EventEmitter(),
      abortController: new AbortController(),
    };

    this.subagents.set(config.id, state);

    return new SubagentHandleImpl(state);
  }

  /**
   * Get a subagent by ID.
   */
  get(id: string, ownerId?: string): SimpleSubagentHandle | undefined {
    const state = this.subagents.get(id);
    if (!state || (ownerId !== undefined && state.config.ownerId !== ownerId)) return undefined;
    return new SubagentHandleImpl(state);
  }

  /**
   * Get all active subagents.
   */
  getActive(ownerId?: string): SimpleSubagentHandle[] {
    const handles: SimpleSubagentHandle[] = [];
    for (const state of this.subagents.values()) {
      if (
        (ownerId === undefined || state.config.ownerId === ownerId) &&
        (state.status === 'running' || state.status === 'paused')
      ) {
        handles.push(new SubagentHandleImpl(state));
      }
    }
    return handles;
  }

  /**
   * Mark a subagent as started.
   */
  markStarted(id: string, initialState: string): void {
    const state = this.subagents.get(id);
    if (!state) return;

    state.status = 'running';
    state.currentState = initialState;

    const event: SubagentStartedData = {
      subagentId: id,
      workflowName: state.config.workflowName,
      initialState,
    };

    state.emitter.emit('Started', event);
    this.emitInstrumentation(state, 'SubagentStarted', event);
  }

  /**
   * Mark state change.
   */
  markStateChanged(id: string, fromState: string, toState: string): void {
    const state = this.subagents.get(id);
    if (!state) return;

    state.currentState = toState;

    const event: SubagentStateChangedData = {
      subagentId: id,
      fromState,
      toState,
    };

    state.emitter.emit('StateChanged', event);
    this.emitInstrumentation(state, 'SubagentStateChanged', event);
  }

  /**
   * Emit progress event.
   */
  emitProgress(id: string, message: string, data?: Record<string, unknown>): void {
    const state = this.subagents.get(id);
    if (!state) return;

    const event: SubagentProgressData = {
      subagentId: id,
      message,
      data,
    };

    state.emitter.emit('Progress', event);
    this.emitInstrumentation(state, 'SubagentProgress', event);
  }

  /**
   * Mark subagent as completed.
   */
  markCompleted(id: string, output: Record<string, unknown>): void {
    const state = this.subagents.get(id);
    if (!state || state.abortController.signal.aborted) return;

    state.status = 'completed';
    state.output = output;

    const event: SubagentCompletedData = {
      subagentId: id,
      output,
      returnParams: state.config.returnParams || [],
    };

    state.emitter.emit('Completed', event);
    this.emitInstrumentation(state, 'SubagentCompleted', event);
  }

  /**
   * Mark subagent as failed.
   */
  markFailed(id: string, error: string): void {
    const state = this.subagents.get(id);
    if (!state) return;

    state.status = 'failed';
    state.error = error;

    const event: SubagentFailedData = {
      subagentId: id,
      error,
      lastState: state.currentState,
    };

    state.emitter.emit('Failed', event);
    this.emitInstrumentation(state, 'SubagentFailed', event);
  }

  /**
   * Request human input.
   */
  async requestHumanInput(
    id: string,
    prompt: string,
    options: Array<{ name: string; label: string }>,
    requiredParams?: string[]
  ): Promise<HumanInputResponse> {
    const state = this.subagents.get(id);
    if (!state) {
      throw new Error(`Subagent ${id} not found`);
    }

    state.status = 'paused';

    const event: SubagentHumanInputRequiredData = {
      subagentId: id,
      prompt,
      options,
      requiredParams,
    };

    state.emitter.emit('HumanInputRequired', event);
    this.emitInstrumentation(state, 'SubagentHumanInputRequired', event);

    return new Promise((resolve) => {
      state.humanInputResolver = (response) => {
        state.status = 'running';
        resolve(response);
      };
    });
  }

  /**
   * Get the abort signal for a subagent.
   */
  getAbortSignal(id: string): AbortSignal | undefined {
    const state = this.subagents.get(id);
    return state?.abortController.signal;
  }

  /**
   * Get subagent params.
   */
  getParams(id: string): Map<string, unknown> | undefined {
    const state = this.subagents.get(id);
    return state?.params;
  }

  /**
   * Clean up completed/failed subagents.
   */
  cleanup(maxAge?: number): void {
    const now = Date.now();
    for (const [id, state] of this.subagents.entries()) {
      if (state.status === 'completed' || state.status === 'failed') {
        // Extract timestamp from ID
        const match = id.match(/subagent_(\d+)_/);
        if (match) {
          const timestamp = parseInt(match[1], 10);
          if (!maxAge || now - timestamp > maxAge) {
            this.subagents.delete(id);
          }
        }
      }
    }
  }

  /**
   * Emit instrumentation event.
   */
  private emitInstrumentation(
    state: SubagentState,
    type: string,
    data: SubagentEventData
  ): void {
    if (state.config.instrumentation) {
      const event: InstrumentationEvent = {
        type: type as any,
        data,
        emitter: `subagent:${state.config.id}`,
      };
      state.config.instrumentation.emit(event);
    }
  }
}

/**
 * Get the singleton SubagentManager instance.
 */
export function getSubagentManager(): SubagentManager {
  if (!subagentManagerInstance) {
    subagentManagerInstance = new SubagentManager();
  }
  return subagentManagerInstance;
}

/**
 * Reset the SubagentManager (for testing).
 */
export function resetSubagentManager(): void {
  subagentManagerInstance = null;
}
