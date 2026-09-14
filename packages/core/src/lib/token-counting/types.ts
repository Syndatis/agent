/**
 * TypeScript types for token counting functionality
 */

import type { Message } from "../../classes/LLMExecutor.js";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  percentageOfMax?: number;
  timestamp: Date;
  model?: string;
}

export interface ContextLimitCheck {
  willExceedLimit: boolean;
  estimatedTokens: number;
  maxContextSize: number;
  availableTokens: number;
  condensingRequired: boolean;
  condensingPlan?: CondensingPlan;
}

export interface ContextCondensationResult {
  originalTokens: number;
  condensedTokens: number;
  condensingApplied: boolean;
  /**
   * How the history was shrunk. `none` when it already fit and nothing was
   * touched; otherwise the middle was summarised, which is the only
   * transformation the planner produces.
   */
  strategy: 'summarize' | 'none';
  preservedMessageCount: number;
  condensedMessageCount: number;
}

/**
 * How to shrink a conversation. The three lists are consecutive slices of the
 * history and are reassembled in this order — anchor, then whatever replaces
 * the middle, then the tail — so the condensed result still reads oldest to
 * newest.
 */
export interface CondensingPlan {
  /**
   * Kept verbatim at the HEAD. The opening request: what the agent is
   * actually working on. Pinned rather than trusted to survive a summary,
   * because losing it is indistinguishable from being given a new task.
   */
  anchorMessages: Message[];
  /** The middle, replaced in place by a single summary. */
  summarizeMessages: Message[];
  /** Kept verbatim at the TAIL: the most recent turns. */
  preserveMessages: Message[];
  /**
   * Always `summarize`. Kept as a field so the applied strategy still reaches
   * instrumentation and {@link ContextCondensationResult}, and so a second
   * strategy can be reintroduced without changing every call site. Truncating
   * the middle instead of summarising it was removed deliberately: it silently
   * discarded the conversation whenever the tail had already eaten the budget.
   */
  strategy: 'summarize';
}

export interface TokenTrackingStatus {
  enabled: boolean;
  currentUsage: TokenUsage | null;
  maxContextSize: number | null;
  trackingSince: Date | null;
}
