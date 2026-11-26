/**
 * TokenService interface - Provider-agnostic token counting interface
 */

import type { Message } from "../../classes/LLMExecutor.js";

import type { CondensingPlan } from "./types.js";

export interface TokenService {
  /**
   * Count tokens for a given text and model
   * @param text The text to count tokens for
   * @param model The model to use for tokenization
   * @returns Promise that resolves to the number of tokens
   */
  countTokens(text: string, model: string): Promise<number>;
  
  /**
   * Count tokens for an array of messages (including overhead)
   * @param messages Array of messages to count tokens for
   * @param model The model to use for tokenization
   * @returns Promise that resolves to the number of tokens
   */
  countTokensForMessages(messages: Message[], model: string): Promise<number>;
  
  /**
   * Get the overhead tokens for a specific message role
   * @param role The message role
   * @returns Number of overhead tokens
   */
  getRoleTokenOverhead(role: string): number;
  
  /**
   * Estimate tokens for a conversation with context condensing
   * @param messages Current messages
   * @param newPrompt New prompt to add
   * @param model Model to use
   * @param maxContextSize Maximum allowed context size
   * @returns Object with estimated tokens and condensing plan
   */
  estimateWithCondensing(
    messages: Message[], 
    newPrompt: string, 
    model: string, 
    maxContextSize: number
  ): Promise<{
    estimatedTokens: number;
    needsCondensing: boolean;
    condensingPlan?: CondensingPlan;
  }>;
}