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
  strategy: 'truncate' | 'summarize' | 'smart-truncate' | 'none';
  preservedMessageCount: number;
  condensedMessageCount: number;
}

export interface CondensingPlan {
  /** Messages to keep as-is */
  preserveMessages: Message[];
  /** Messages to summarize */
  summarizeMessages: Message[];
  /** Strategy to apply */
  strategy: 'truncate' | 'summarize' | 'smart-truncate';
}

export interface TokenTrackingStatus {
  enabled: boolean;
  currentUsage: TokenUsage | null;
  maxContextSize: number | null;
  trackingSince: Date | null;
}
