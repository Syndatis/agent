/**
 * TikTokenService - Implementation using js-tiktoken package
 */

import type { Message } from "../../classes/LLMExecutor.js";

import type { TokenService } from "./TokenService.js";
import type { CondensingPlan } from "./types.js";

/**
 * Headroom set aside for the summary that replaces the middle. The compaction
 * prompt asks the summariser to stay under 1500 tokens; this leaves slack for
 * the wrapper text and a model that runs over.
 */
const SUMMARY_TOKEN_RESERVE = 1800;

/**
 * The tail never shrinks below this, even when the turns are enormous. Below
 * two messages the agent loses the exchange it is in the middle of, and a
 * single oversized turn is a job for truncation, not for windowing.
 */
const MIN_RECENT_MESSAGES = 2;

/**
 * May this message be pinned at the head on its own?
 *
 * Only if it carries no half of a tool exchange. An assistant `tool_calls`
 * anchored away from its results — or a `tool` result anchored away from its
 * call — is rejected outright by providers that pair them strictly
 * (Anthropic), so such a message is better summarised than pinned.
 */
function canAnchor(message: Message | undefined): message is Message {
  if (!message) return false;
  if (message.role === 'tool') return false;
  if ('tool_calls' in message && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    return false;
  }
  return true;
}

/**
 * Move a cut point so the tail does not begin on a tool result.
 *
 * A tail starting on one has been severed from the `tool_calls` that
 * requested it, which strict providers reject. There are two ways to avoid
 * that, and the direction matters enormously:
 *
 * - Backwards, pulling the assistant turn into the tail. Correct, but a
 *   single assistant turn can issue dozens of calls, so the tail swallows the
 *   whole run. Observed in the wild at 150 consecutive tool results: the cut
 *   rewound past all of them, the tail became the entire history, and
 *   compaction shrank a 214k-token conversation by nothing at all.
 * - Forwards, pushing the whole assistant+results group into the summarised
 *   middle. Also never orphans anything, and it makes the tail SMALLER, which
 *   is the safe direction when the point of the exercise is to fit a budget.
 *
 * Forwards it is. The tail can end up empty when the conversation ends inside
 * a tool run; that is fine — the anchor and the summary still carry the
 * thread, and the caller appends the pending prompt after them.
 */
/**
 * What a message puts on the wire: its text and, for an assistant turn, each
 * tool call's name and arguments. Counting the text alone missed the bulk of
 * a coding turn — a file written through a tool call is all arguments — so a
 * history could read as fitting while its calls carried a third of it.
 */
function wireText(message: Message): string {
  let text = 'content' in message && typeof message.content === 'string' ? message.content : '';
  const calls = 'tool_calls' in message && Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (const call of calls) {
    const args = typeof call?.arguments === 'string' ? call.arguments : JSON.stringify(call?.arguments ?? {});
    text += `\n${call?.name ?? ''}(${args})`;
  }
  return text;
}

function snapPastToolResults(messages: Message[], index: number): number {
  let cut = index;
  while (cut < messages.length && messages[cut]?.role === 'tool') cut++;
  return cut;
}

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
    for (const message of messages) totalTokens += await this.countMessageTokens(message, model);
    return totalTokens;
  }

  /** One message: role overhead plus its wire text (content and tool calls). */
  private async countMessageTokens(message: Message, model: string): Promise<number> {
    const text = wireText(message);
    if (!text) return 0;
    return this.getRoleTokenOverhead(message.role) + await this.countTokens(text, model);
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
    // Each message is counted once, with the counter the caller's trigger
    // uses, and the plan is cut from those same costs. The plan used to cost
    // messages at content-length / 4 — no tool calls, no calibration — while
    // the trigger used the real counter: a 1.3M-token history planned as
    // fitting a 524K budget, and five compactions each removed ~60 tokens.
    const costs: number[] = [];
    for (const message of messages) costs.push(await this.countMessageTokens(message, model));
    // Plan over the REAL history only. The prompt has not been sent yet;
    // including it in the plan puts it into `this.messages`, and the
    // executor then appends the same prompt again at dispatch — the model
    // sees it twice. Reserve its tokens instead.
    const promptTokens = newPrompt ? await this.countMessageTokens({ role: 'user', content: newPrompt } as Message, model) : 0;
    const estimatedTokens = costs.reduce((a, b) => a + b, 0) + promptTokens;

    if (estimatedTokens <= maxContextSize) {
      return {
        estimatedTokens,
        needsCondensing: false
      };
    }

    const condensingPlan = this.createCondensingPlan(
      messages,
      costs,
      Math.max(0, maxContextSize - promptTokens),
    );

    return {
      estimatedTokens,
      needsCondensing: true,
      condensingPlan
    };
  }

  /**
   * Split a too-large conversation into anchor / middle / tail.
   *
   * Every message lands in exactly one of the three, so nothing is discarded
   * without at least passing through the summariser. The tail is sized by
   * TOKENS rather than a fixed message count: a fixed count lets a handful of
   * large recent turns consume the whole window, which then leaves no budget
   * for the summary and silently drops the middle instead.
   */
  private createCondensingPlan(
    messages: Message[],
    costs: number[],
    maxContextSize: number
  ): CondensingPlan {
    const anchorMessages = canAnchor(messages[0]) ? [messages[0]] : [];
    const anchorTokens = anchorMessages.length ? costs[0] : 0;

    // Leave room for the summary that will replace the middle, or the tail
    // grows until there is nowhere to put it.
    const tailBudget = Math.max(
      0,
      maxContextSize - anchorTokens - SUMMARY_TOKEN_RESERVE,
    );

    // Walk backwards from the newest message, taking turns while they fit.
    let cut = messages.length;
    let tailTokens = 0;
    while (cut > anchorMessages.length) {
      const cost = costs[cut - 1];
      const taken = messages.length - cut;
      if (taken >= MIN_RECENT_MESSAGES && tailTokens + cost > tailBudget) break;
      tailTokens += cost;
      cut--;
    }

    cut = snapPastToolResults(messages, cut);
    // The anchor is already kept; the tail must not reach back past it.
    cut = Math.max(cut, anchorMessages.length);

    return {
      anchorMessages,
      summarizeMessages: messages.slice(anchorMessages.length, cut),
      preserveMessages: messages.slice(cut),
      // Always summarise what is displaced. Dropping it outright is what made
      // compaction look to the agent like a brand-new task.
      strategy: 'summarize',
    };
  }
}
