/**
 * History Manager
 *
 * Manages conversation history for workflow states: `clear` empties it on
 * entering a state, `retain` keeps it. `spawn` is accepted for older
 * definitions and behaves as `retain`; nothing isolates a state's history.
 */

import type { LLMExecutor } from '../classes/LLMExecutor.js';
import type { HistoryMode } from '../types/state-machine.js';

/**
 * History Manager - manages conversation history for states.
 */
export class HistoryManager {
  /**
   * Resolves the executor to operate on at call time. Workflows with
   * per-state connection overrides swap the agent's active executor before
   * each state's entry actions run, so history operations must target
   * whichever executor the current state will actually use — NOT a single
   * executor captured at construction. A fixed base executor would leave the
   * per-connection executors' histories untouched, silently turning
   * `history: "clear"` into a no-op for multi-model states.
   */
  private resolveExecutor: () => LLMExecutor;
  private defaultMode: HistoryMode;
  private lastPreparedState: string | null = null;

  /**
   * Create a new HistoryManager.
   *
   * @param executor - LLM executor to manage history for, or a provider that
   *   returns the executor to operate on at call time (used so per-state
   *   connection overrides clear the right executor).
   * @param defaultMode - Default history mode (default: 'retain')
   */
  constructor(executor: LLMExecutor | (() => LLMExecutor), defaultMode: HistoryMode = 'retain') {
    // An executor instance is an object; a provider is a function. No real
    // executor is itself callable, so this discriminates cleanly.
    this.resolveExecutor =
      typeof executor === 'function' ? (executor as () => LLMExecutor) : () => executor;
    this.defaultMode = defaultMode;
  }

  /**
   * Prepare history for entering a state.
   * Only clears history if this is a genuine state transition (not re-entering the same state).
   *
   * @param stateName - Name of the state being entered
   * @param mode - History mode for this state (uses default if not specified)
   * @returns Promise that resolves when history is prepared
   */
  async prepareForState(stateName: string, mode?: HistoryMode): Promise<void> {
    const effectiveMode = mode ?? this.defaultMode;

    // Check if this is a state transition (different from last prepared state)
    const isStateTransition = this.lastPreparedState !== stateName;
    this.lastPreparedState = stateName;

    // Only clear history on ACTUAL state transitions
    // This prevents clearing messages between tool iterations within the same state
    if (!isStateTransition) {
      // Same state - don't clear, even if mode is 'clear'
      return;
    }

    if (effectiveMode === 'clear') await this.clearHistory();
  }

  /**
   * Clear all conversation history.
   */
  async clearHistory(): Promise<void> {
    this.resolveExecutor().clearMessages();
  }
}
