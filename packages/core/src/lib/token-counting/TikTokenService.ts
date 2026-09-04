/**
 * TikTokenService - Implementation using js-tiktoken package
 */

import type { Message } from "../../classes/LLMExecutor.js";

import type { TokenService } from "./TokenService.js";
import type { CondensingPlan } from "./types.js";

export class TikTokenService implements TokenService {
  private encodings = new Map<string, any>();
  private jsTiktokenAvailable = false;
  private initializationPromise: Promise<void> | null = null;
  
  constructor() {
    // Initialize js-tiktoken availability check
    this.initializationPromise = import('js-tiktoken')
        .then((module) => {
          if (module && (module as any).getEncoding) {
            this.jsTiktokenAvailable = true;
          }
        })
      .catch(() => {
        console.warn('js-tiktoken not available, using fallback token counting');
      });
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initializationPromise) {
      await this.initializationPromise;
      this.initializationPromise = null; // Only wait once
    }
  }
  
  // Model context size mappings
  private readonly MODEL_CONTEXT_SIZES: Record<string, number> = {
    'gpt-3.5-turbo': 4096,
    'gpt-3.5-turbo-16k': 16384,
    'gpt-4': 8192,
    'gpt-4-32k': 32768,
    'gpt-4-turbo': 128000,
    'gpt-4o': 128000,
    'gpt-4o-mini': 128000,
    'claude-3-5-sonnet-20241022': 200000,
    'claude-3-5-haiku-20241022': 200000,
    'claude-3-opus-20240229': 200000,
    'claude-3-sonnet-20240229': 200000,
    'claude-3-haiku-20240307': 200000,
    'gemini-2.0-flash-001': 1000000,
    'gemini-1.5-pro': 1000000,
    'gemini-1.5-flash': 1000000,
    'mistral-large-latest': 32000,
    'mistral-medium-latest': 32000,
    'mistral-small-latest': 32000,
    'llama-3.1-70b-versatile': 131072,
    'llama-3.1-8b-instant': 131072,
    'llama-3-70b-8192': 8192,
    'llama-3-8b-8192': 8192
  };
  
  // Token overhead for different message roles (based on OpenAI ChatCompletions API)
  private readonly ROLE_TOKEN_OVERHEAD: Record<string, number> = {
    'system': 3,
    'user': 3,
    'assistant': 4,
    'tool': 3,
    'function': 3,
    'agentrequest': 3,
    'agentresult': 3
  };

  /**
   * Get encoding for a specific model
   */
  private async getEncodingForModel(model: string): Promise<any> {
    await this.ensureInitialized();
    
    if (!this.encodings.has(model)) {
      if (this.jsTiktokenAvailable) {
        try {
          const module = await import('js-tiktoken');
          const getEncoding = (module as any).getEncoding;
          
          let encoding: any;
          try {
            encoding = await getEncoding(model);
          } catch {
            // Fall back to cl100k_base for newer models
            if (model.includes('gpt-4') || model.includes('gpt-3.5') || model.includes('claude')) {
              encoding = await getEncoding('cl100k_base');
            } else {
              // Default fallback
              encoding = await getEncoding('gpt2');
            }
          }
          this.encodings.set(model, encoding);
        } catch (error) {
          console.warn(`Failed to load encoding for model ${model}:`, error);
          this.encodings.set(model, null);
        }
      } else {
        this.encodings.set(model, null);
      }
    }
    return this.encodings.get(model);
  }

  /**
   * Count tokens for a given text and model
   */
  async countTokens(text: string, model: string): Promise<number> {
    if (!text) return 0;

    try {
      const encoder = await this.getEncodingForModel(model);

      if (encoder === null || !this.jsTiktokenAvailable) {
        // Fallback to approximate counting when encoding is unavailable
        return Math.ceil(text.length / 4);
      }

      return this.encodeLengthSafely(encoder, text);
    } catch (error) {
      console.warn(`Token counting failed for model ${model}:`, error);
      // Fallback to character-based estimation
      return Math.ceil(text.length / 4);
    }
  }

  /**
   * BPE-encode with bounded CPU. js-tiktoken's bytePairMerge is QUADRATIC
   * in the length of a single regex piece — one giant delimiter-free run
   * (a data URI or minified JS inside fetched web content) turns encode()
   * into an hours-long synchronous loop that blocks the entire event loop.
   * (Observed in production: the server pegged one core inside
   * bytePairMerge for 79 minutes and stopped accepting connections.)
   *
   * Every caller of countTokens is an ESTIMATOR (context-limit checks,
   * truncation planning, usage badges), so slight inaccuracy is fine but
   * unbounded CPU is not:
   *  - encode in fixed-size chunks, bounding the worst-case cost of any
   *    single pathological piece (chunk-boundary splits overcount by a
   *    token or two per chunk — noise at estimation scale);
   *  - for very large texts, encode a leading sample and extrapolate
   *    linearly by length.
   */
  private encodeLengthSafely(
    encoder: { encode(t: string): unknown[] },
    text: string,
  ): number {
    // 1k chunks: even a fully delimiter-free chunk (one BPE piece,
    // quadratic merge) encodes in ~milliseconds; prose is unaffected.
    const CHUNK_CHARS = 1_000;
    const SAMPLE_CAP_CHARS = 64_000;
    const countChunked = (t: string): number => {
      let total = 0;
      for (let i = 0; i < t.length; i += CHUNK_CHARS) {
        total += encoder.encode(t.slice(i, i + CHUNK_CHARS)).length;
      }
      return total;
    };
    if (text.length <= SAMPLE_CAP_CHARS) return countChunked(text);
    const sampleTokens = countChunked(text.slice(0, SAMPLE_CAP_CHARS));
    return Math.ceil((sampleTokens * text.length) / SAMPLE_CAP_CHARS);
  }

  /**
   * Count tokens for an array of messages (including overhead)
   */
  async countTokensForMessages(messages: Message[], model: string): Promise<number> {
    let totalTokens = 0;
    
    for (const message of messages) {
      if ('content' in message && message.content) {
        // Add overhead for role formatting
        const roleOverhead = this.getRoleTokenOverhead(message.role);
        const contentTokens = await this.countTokens(message.content, model);
        totalTokens += roleOverhead + contentTokens;
      }
    }
    
    return totalTokens;
  }

  /**
   * Check if the tokenizer supports a specific model
   */
  supportsModel(model: string): boolean {
    return Object.keys(this.MODEL_CONTEXT_SIZES).some(pattern => 
      model.toLowerCase().includes(pattern.toLowerCase())
    );
  }

  /**
   * Get the maximum context size for a model
   */
  getMaxContextSize(model: string): number | null {
    // Find exact match or closest match
    for (const [modelPattern, contextSize] of Object.entries(this.MODEL_CONTEXT_SIZES)) {
      if (model.toLowerCase().includes(modelPattern.toLowerCase())) {
        return contextSize;
      }
    }
    return null; // Unknown model
  }

  /**
   * Get the overhead tokens for a specific message role
   */
  getRoleTokenOverhead(role: string): number {
    return this.ROLE_TOKEN_OVERHEAD[role] ?? 3; // Default to 3 tokens
  }

  /**
   * Estimate tokens for a conversation with context condensing
   */
  async estimateWithCondensing(
    messages: Message[], 
    newPrompt: string, 
    model: string, 
    maxContextSize: number
  ): Promise<{
    estimatedTokens: number;
    needsCondensing: boolean;
    condensingPlan?: CondensingPlan;
  }> {
    // Create full conversation including new prompt
    const fullMessages = [
      ...messages,
      { role: 'user', content: newPrompt }
    ] as Message[];
    
    const estimatedTokens = await this.countTokensForMessages(fullMessages, model);
    
    if (estimatedTokens <= maxContextSize) {
      return {
        estimatedTokens,
        needsCondensing: false
      };
    }
    
    // Need condensing - create a plan
    const condensingPlan = this.createCondensingPlan(fullMessages, model, maxContextSize);
    
    return {
      estimatedTokens,
      needsCondensing: true,
      condensingPlan
    };
  }

  /**
   * Create a condensing plan for messages that exceed context size
   */
  private createCondensingPlan(
    messages: Message[], 
    model: string, 
    maxContextSize: number
  ): CondensingPlan {
    // Prioritize keeping recent messages and system prompts
    const systemMessages = messages.filter(m => m.role === 'system');
    const recentMessages = messages.slice(-5); // Keep last 5 messages
    const middleMessages = messages.slice(5, -5); // Messages in the middle
    
    // Try different strategies
    const preserveMessages = [...systemMessages, ...recentMessages];
    let strategy: 'truncate' | 'summarize' | 'smart-truncate' = 'smart-truncate';
    
    // Estimate tokens with preserved messages
    let preservedTokens = 0;
    if (preserveMessages.length > 0) {
      // This would normally be async, but we'll estimate synchronously for the planning phase
      preservedTokens = this.estimateMessageTokensSync(preserveMessages, model);
    }
    
    const availableTokensForMiddle = Math.max(0, maxContextSize - preservedTokens);
    
    // If we have significant middle messages, use summarize strategy
    if (middleMessages.length > 3 && availableTokensForMiddle > 1000) {
      strategy = 'summarize';
    } else if (middleMessages.length > 0) {
      strategy = 'truncate';
    }
    
    return {
      preserveMessages,
      summarizeMessages: middleMessages,
      strategy,
    };
  }

  /**
   * Synchronous estimation for planning purposes (approximation)
   */
  private estimateMessageTokensSync(messages: Message[], _model: string): number {
    let totalTokens = 0;
    
    for (const message of messages) {
      if ('content' in message && message.content) {
        const roleOverhead = this.getRoleTokenOverhead(message.role);
        // Use rough estimation for planning
        const contentTokens = Math.ceil(message.content.length / 4);
        totalTokens += roleOverhead + contentTokens;
      }
    }
    
    return totalTokens;
  }
}
