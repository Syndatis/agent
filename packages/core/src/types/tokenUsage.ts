/**
 * Enhanced token usage types for history-based token counting algorithm
 */

import type { Message, Tool } from "../classes/LLMExecutor.js";

/**
 * Enhanced TokenUsage interface with detailed breakdown and source information
 */
export interface TokenUsage {
  /**
   * Number of input tokens (prompt/messages)
   */
  inputTokens: number;
  
  /**
   * Number of output tokens (completion/response)
   */
  outputTokens: number;
  
  /**
   * Total number of tokens used
   */
  totalTokens: number;
  
  /**
   * Percentage of maximum context size (optional)
   */
  percentageOfMax?: number;
  
  /**
   * Timestamp when usage was recorded
   */
  timestamp: Date;
  
  /**
   * The model used for this usage
   */
  model?: string;
  
  /**
   * Detailed breakdown by segment
   */
  details?: {
    systemTokens: number;
    toolsDefinitionTokens: number;
    userMessagesTokens: number;
    toolRepliesTokens: number;
    assistantMessagesTokens: number;
  };
  
  /**
   * Token usage by segment for granular tracking
   */
  bySegment?: {
    system: number;
    tools: number;
    userMessages: number;
    toolReplies: number;
    assistantMessages: number;
  };
  
  /**
   * Provider-specific usage information
   */
  fromProvider?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    source: string;
  };
  
  /**
   * Estimator-based usage information (TikToken fallback)
   */
  fromEstimator?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    confidence: 'high' | 'medium' | 'low';
  };
}

/**
 * Token hint from provider API response
 */
export interface SegmentTokenHint {
  /**
   * Input tokens from provider
   */
  inputTokens: number;
  
  /**
   * Output tokens from provider
   */
  outputTokens: number;
  
  /**
   * Total tokens from provider
   */
  totalTokens: number;
  
  /**
   * Source of the hint (e.g., 'openai', 'anthropic')
   */
  source: string;
  
  /**
   * Confidence level in the provider data
   */
  confidence: 'high' | 'medium' | 'low';
  
  /**
   * Optional metadata from provider
   */
  metadata?: Record<string, unknown>;
}

/**
 * Input for history-based token computation
 */
export interface HistoryTokenComputationInput {
  /**
   * System prompt (if any)
   */
  systemPrompt: string | undefined;
  
  /**
   * Tools available for the conversation
   */
  tools: Tool[];
  
  /**
   * Complete message history
   */
  messages: Message[];
  
  /**
   * Model being used
   */
  model: string;
  
  /**
   * Optional provider usage hint to merge with estimation
   */
  providerUsageHint?: SegmentTokenHint;
  
  /**
   * Whether to include detailed breakdown
   */
  includeDetails?: boolean;
  
  /**
   * Tolerance for merging provider hints with estimates (default: 0.25 = 25%)
   */
  mergeTolerance?: number;
}

/**
 * Result of token computation with merging information
 */
export interface TokenComputationResult {
  /**
   * Final token usage after merging
   */
  usage: TokenUsage;
  
  /**
   * Whether provider hint was used
   */
  usedProviderHint: boolean;
  
  /**
   * Whether estimation was used as fallback
   */
  usedEstimation: boolean;
  
  /**
   * Merging strategy applied
   */
  mergeStrategy: 'provider-only' | 'estimation-only' | 'merged' | 'weighted-average';
  
  /**
   * Confidence in the final result
   */
  confidence: 'high' | 'medium' | 'low';
}

/**
 * Role-based token counting configuration
 */
export interface RoleBasedTokenConfig {
  /**
   * Whether to count system prompt tokens
   */
  countSystemTokens: boolean;
  
  /**
   * Whether to count tool definition tokens
   */
  countToolDefinitions: boolean;
  
  /**
   * Whether to count tool reply tokens (role: "tool")
   */
  countToolReplies: boolean;
  
  /**
   * Whether to count user message tokens
   */
  countUserMessages: boolean;
  
  /**
   * Whether to count assistant message tokens
   */
  countAssistantMessages: boolean;
  
  /**
   * Custom role mappings for non-standard roles
   */
  customRoleMappings?: Record<string, 'input' | 'output'>;
}

/**
 * Token merging strategy configuration
 */
export interface TokenMergeConfig {
  /**
   * Tolerance percentage for considering provider hints reliable (0-1)
   */
  tolerance: number;
  
  /**
   * Whether to prefer provider hints when available
   */
  preferProvider: boolean;
  
  /**
   * Weight for provider hints when averaging (0-1)
   */
  providerWeight: number;
  
  /**
   * Weight for estimation when averaging (0-1)
   */
  estimationWeight: number;
  
  /**
   * Minimum confidence threshold for using provider hints
   */
  minProviderConfidence: 'high' | 'medium' | 'low';
}

/**
 * Default configurations
 */
export const DEFAULT_ROLE_CONFIG: RoleBasedTokenConfig = {
  countSystemTokens: true,
  countToolDefinitions: true,
  countToolReplies: true,
  countUserMessages: true,
  countAssistantMessages: true,
};

export const DEFAULT_MERGE_CONFIG: TokenMergeConfig = {
  tolerance: 0.25, // 25% tolerance
  preferProvider: true,
  providerWeight: 0.7, // 70% weight to provider
  estimationWeight: 0.3, // 30% weight to estimation
  minProviderConfidence: 'medium',
};