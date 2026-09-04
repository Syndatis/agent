/**
 * History Manager
 *
 * Manages conversation history for workflow states.
 * Supports three modes: clear, retain, and spawn.
 */

import type { LLMExecutor, Message } from '../classes/LLMExecutor.js';
import type { HistoryMode } from '../types/state-machine.js';

/**
 * Snapshot of conversation history.
 */
export interface HistorySnapshot {
  /** Saved messages */
  messages: Message[];
  /** Timestamp when snapshot was taken */
  timestamp: Date;
  /** State name when snapshot was taken */
  stateName: string;
}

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
  private snapshots: Map<string, HistorySnapshot> = new Map();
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

    switch (effectiveMode) {
      case 'clear':
        await this.clearHistory();
        break;

      case 'retain':
        // Keep messages as-is
        break;

      case 'spawn':
        // Spawn mode is handled by SpawnManager, but we save a snapshot
        // in case we need to restore after spawn completes
        this.saveSnapshot(stateName);
        break;
    }
  }

  /**
   * Clear all conversation history.
   */
  async clearHistory(): Promise<void> {
    // Clear messages from executor
    this.resolveExecutor().clearMessages();
  }

  /**
   * Save a snapshot of current history.
   *
   * @param name - Name for the snapshot
   */
  saveSnapshot(name: string): void {
    const messages = this.resolveExecutor().getMessages();

    this.snapshots.set(name, {
      messages: [...messages], // Clone the array
      timestamp: new Date(),
      stateName: name,
    });
  }

  /**
   * Restore history from a snapshot.
   *
   * @param name - Name of the snapshot to restore
   * @returns true if snapshot was found and restored
   */
  restoreSnapshot(name: string): boolean {
    const snapshot = this.snapshots.get(name);
    if (!snapshot) {
      return false;
    }

    // Clear current messages
    this.resolveExecutor().clearMessages();

    // Restore messages from snapshot
    for (const message of snapshot.messages) {
      this.resolveExecutor().addMessage(message);
    }

    return true;
  }

  /**
   * Delete a snapshot.
   *
   * @param name - Name of the snapshot to delete
   * @returns true if snapshot was found and deleted
   */
  deleteSnapshot(name: string): boolean {
    return this.snapshots.delete(name);
  }

  /**
   * Get a snapshot by name.
   *
   * @param name - Name of the snapshot
   * @returns The snapshot if found, undefined otherwise
   */
  getSnapshot(name: string): HistorySnapshot | undefined {
    return this.snapshots.get(name);
  }

  /**
   * Get all snapshot names.
   */
  getSnapshotNames(): string[] {
    return Array.from(this.snapshots.keys());
  }

  /**
   * Clear all snapshots.
   */
  clearSnapshots(): void {
    this.snapshots.clear();
  }

  /**
   * Get the current message count.
   */
  getMessageCount(): number {
    return this.resolveExecutor().getMessages().length;
  }

  /**
   * Add a message to history.
   *
   * @param message - Message to add
   */
  addMessage(message: Message): void {
    this.resolveExecutor().addMessage(message);
  }

  /**
   * Get the last N messages.
   *
   * @param count - Number of messages to get
   * @returns Array of messages
   */
  getLastMessages(count: number): Message[] {
    const messages = this.resolveExecutor().getMessages();
    return messages.slice(-count);
  }

  /**
   * Truncate history to keep only the last N messages.
   *
   * @param keepCount - Number of messages to keep
   */
  truncateHistory(keepCount: number): void {
    const messages = this.resolveExecutor().getMessages();
    if (messages.length <= keepCount) {
      return;
    }

    // Get messages to keep
    const toKeep = messages.slice(-keepCount);

    // Clear and re-add
    this.resolveExecutor().clearMessages();
    for (const message of toKeep) {
      this.resolveExecutor().addMessage(message);
    }
  }

  /**
   * Get a summary of history state.
   */
  getSummary(): { messageCount: number; snapshotCount: number; defaultMode: HistoryMode } {
    return {
      messageCount: this.getMessageCount(),
      snapshotCount: this.snapshots.size,
      defaultMode: this.defaultMode,
    };
  }
}

/**
 * Context preservation options for state transitions.
 */
export interface ContextPreservationOptions {
  /** Whether to include system prompt in preserved context */
  includeSystemPrompt?: boolean;
  /** Maximum messages to preserve */
  maxMessages?: number;
  /** Whether to preserve tool call results */
  includeToolResults?: boolean;
}

/**
 * Extract a summary of the conversation for context preservation.
 *
 * @param messages - Messages to summarize
 * @param options - Preservation options
 * @returns Summary string
 */
export function extractConversationSummary(
  messages: Message[],
  _options: ContextPreservationOptions = {}
): string {
  const lines: string[] = [];

  for (const message of messages) {
    if (message.role === 'user' && 'content' in message) {
      lines.push(`User: ${truncateText(message.content, 200)}`);
    } else if (message.role === 'assistant') {
      // Assistant messages can be regular messages or tool call messages
      if ('content' in message && message.content) {
        lines.push(`Assistant: ${truncateText(message.content, 200)}`);
      } else if ('tool_calls' in message) {
        const toolNames = message.tool_calls.map(tc => tc.name).join(', ');
        lines.push(`Assistant: [Called tools: ${toolNames}]`);
      }
    } else if (message.role === 'tool' && 'content' in message) {
      // Skip tool results in summary for brevity
    }
  }

  return lines.join('\n');
}

/**
 * Truncate text to a maximum length.
 */
function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  return text.slice(0, maxLength - 3) + '...';
}
