import type { Instrumentation } from '../lib/instrumentation.js';
import { ContextCondensationResult, ContextLimitCheck } from '../lib/token-counting/types.js';
import type { ConnectionModalities, RetryPolicy } from '../types/connection.js';
import { TokenUsage } from '../types/tokenUsage.js';

export type ToolParameter = {
    name: string;
    type: string; // e.g., "string", "integer", "boolean", "number", "array", "object"
    description?: string;
    required: boolean;
    longForm?: boolean; // For CLI tools, indicates if the param is like --param or -p
    /**
     * An object-valued parameter's own JSON-schema `required` list: the
     * `required` key says whether this parameter is required. Sent back as
     * `required` (lib/tool-schema).
     */
    requiredProperties?: string[];
    [key: string]: any; // Allow additional JSON Schema properties (items, properties, additionalProperties, etc.)
};

/**
 * An image a tool surfaced to the model (e.g. a Playwright screenshot
 * returned by browser_take_screenshot). Carried as base64 bytes + a MIME
 * type so each provider can render it in its own vision format
 * (OpenAI `image_url` data URI, Anthropic `image` block, Gemini
 * `inlineData`). NOT a `data:` URL — just the raw base64 payload.
 */
export type MessageImage = {
    /** base64-encoded image bytes (no `data:<mime>;base64,` prefix). */
    data: string;
    /** e.g. "image/png", "image/jpeg". */
    mimeType: string;
}

/**
 * An audio clip attached to a user message (the audio-input counterpart of
 * {@link MessageImage}). Carried the same way — raw base64 plus a MIME type
 * — so each provider can render it in its own format (OpenAI `input_audio`,
 * Gemini `inlineData`). Providers without audio input simply drop it.
 */
export type MessageAudio = {
    /** base64-encoded audio bytes (no `data:<mime>;base64,` prefix). */
    data: string;
    /** e.g. "audio/wav", "audio/mpeg". */
    mimeType: string;
}

/**
 * Multimodal input for one user turn. Everything is optional so a plain
 * text call passes nothing and behaves exactly as before.
 */
export type MessageAttachments = {
    images?: MessageImage[];
    audio?: MessageAudio[];
}

/**
 * Structured tool result. A tool executor may return a plain string
 * (the overwhelmingly common case) or this richer shape when it also
 * produced image(s) the model should actually SEE. The executor splits
 * the two: `content` flows into the normal tool-result message (and is
 * subject to truncation); `images` are threaded to the provider as
 * vision content. Tools that don't deal in images keep returning a
 * string and nothing changes for them.
 */
export type ToolExecutionResult = {
    content: string;
    images?: MessageImage[];
    /** Client-only result details; providers receive content and images. */
    metadata?: Record<string, unknown>;
    /**
     * When true, the executor finishes the current turn as soon as the tool
     * batch this call belongs to has been answered, instead of asking the
     * model for a follow-up completion. Set by tools whose success means
     * "the caller must take over now" — a workflow transition (the next
     * state has its own prompt and tool set) or a terminator. Overrides
     * {@link Tool.endsTurn} for this one call, so a transition that was
     * refused can return a plain string and keep the turn going.
     */
    endsTurn?: boolean;
}

export type Tool = {
    name: string;
    /** Safe to overlap with other reads; never set this on a mutating tool. */
    readOnly?: boolean;
    description?: string;
    parameters: ToolParameter[];
    /** A call that can stop early reads its abort signal with `getToolAbortSignal()` (lib/tool-abort). */
    executor: (params: Record<string, unknown>) => Promise<string | ToolExecutionResult>;
    cleanup?: () => Promise<void>;
    /**
     * Every successful call of this tool ends the model's turn (see
     * {@link ToolExecutionResult.endsTurn}). A result that sets `endsTurn`
     * explicitly wins over this default.
     */
    endsTurn?: boolean;
    /**
     * Top-level fields of this tool's JSON-object result that change between
     * identical runs, such as a measured duration. The loop guard leaves them
     * out when it compares two results; the result itself, the transcript and
     * what the model sees keep them.
     */
    volatileResultFields?: readonly string[];
    /**
     * True when this call reaches nothing the run does not have already, so
     * the permission gate is not asked: `fs_cwd` back into a directory the
     * session was given or granted.
     */
    permissionExempt?: (args: Record<string, unknown>) => boolean;
}

export type NormalMessage = {
    role: string,
    content: string,
    /**
     * Images attached to this message (only meaningful on a `user`
     * message). Set when a tool returned image content and the provider
     * renders tool-result images as a follow-up user turn (OpenAI /
     * Mistral), or when the alternate-tool-provider path injects a tool
     * result as a user message. Rendered into the provider's vision
     * content blocks at conversion time.
     */
    images?: MessageImage[],
    /**
     * Audio clips attached to this message (only meaningful on a `user`
     * message). Rendered into the provider's audio content blocks at
     * conversion time; providers without audio input drop them.
     */
    audio?: MessageAudio[],
    /**
     * Reasoning text that accompanied this message. Round-tripped to
     * providers that support interleaved thinking (e.g. Kimi K2.5,
     * DeepSeek R1) as `reasoning_content` so the next turn can build
     * on the prior reasoning trace.
     */
    thinking?: string,
    /**
     * Provider-specific cryptographic signature for the thinking block.
     * Currently only Anthropic uses this — extended-thinking responses
     * include a signature that must be echoed back verbatim or the
     * API rejects the round-trip. Empty for other providers.
     */
    thinkingSignature?: string,
    /** See {@link ProviderReasoning}. */
    providerReasoning?: ProviderReasoning
}

/**
 * Reasoning the provider returned sealed, to be sent back unchanged on the
 * next request of the same turn: OpenAI Responses' encrypted reasoning items,
 * without which a reasoning model starts every tool round from nothing.
 * Tagged with the API that produced it; any other executor ignores it.
 */
export type ProviderReasoning = {
    api: 'openai-responses',
    items: unknown[]
}

export type ToolCallMessage = {
    role: "assistant",
    tool_calls: ToolCall[],
    /** Text emitted alongside the tool call, when the provider supplied it. */
    content?: string,
    /** See NormalMessage.thinking. */
    thinking?: string,
    /** See NormalMessage.thinkingSignature. */
    thinkingSignature?: string,
    /** See {@link ProviderReasoning}. */
    providerReasoning?: ProviderReasoning
}

export type ToolMessage = {
    role: "tool",
    tool_call_id: string,
    content: string,
    /**
     * Images returned by the tool call. Providers whose tool-result
     * format supports images (Anthropic `tool_result`, Gemini
     * `functionResponse`) embed them inline; providers whose tool role
     * is text-only (OpenAI, Mistral) emit a follow-up `user` message
     * carrying them right after the tool-result run.
     */
    images?: MessageImage[]
}

export type Message = NormalMessage | ToolCallMessage | ToolMessage;

export type LLMParams = {
    model?: string,
    reasoning_effort?: string,
    parallel_tool_calls?: boolean,
    temperature?: number,
    max_completion_tokens?: number,
    top_p?: number,
    top_k?: number,
    min_p?: number,
    frequency_penalty?: number,
    presence_penalty?: number,
    repeat_penalty?: number
}

export type ToolCall = {
    id?: string;
    name: string;
    arguments: Record<string, unknown>;
    /**
     * An opaque signature the provider attached to the call, to be sent back
     * with it (Gemini's `thoughtSignature`: a thinking model's tool loop is
     * refused without it). Other providers ignore it.
     */
    signature?: string;
}

export type ToolFilterResponse = {
    allowUse: boolean;
    response?: string;
};

/** Why the loop guard ended a turn; see {@link Response.loopGuardReason}. */
export type LoopGuardReason = 'repeat' | 'no_progress' | 'failures';

export type Response = {
    thinking?: string,
    /** See NormalMessage.thinkingSignature. */
    thinkingSignature?: string,
    /** See {@link ProviderReasoning}. */
    providerReasoning?: ProviderReasoning,
    content: string;
    tool_calls?: ToolCall[];
    /**
     * The provider's raw chat-completion payload, used by
     * `BaseLLMExecutor.updateUsageFromHistory` to recover the real
     * `usage.prompt_tokens` and feed the token-calibration store.
     * Carried as `unknown` because each provider shapes this object
     * differently; consumers use `extractSegmentTokenHint` to read
     * it. Optional so providers that don't surface usage simply
     * default to `undefined`.
     */
    rawApiResponse?: unknown;
    /**
     * Set when automatic tool execution stopped before dispatching the next
     * tool round because the caller-configured round budget was exhausted.
     * Callers such as the persona-subagent runner use this to terminate the
     * outer loop instead of immediately starting a fresh, unbounded execute.
     */
    autoToolRoundLimitReached?: boolean;
    /**
     * Name of the tool that ended this turn early (see
     * {@link ToolExecutionResult.endsTurn}). The tool batch it belonged to
     * was fully answered in the history; no follow-up completion was made.
     */
    turnEndedBy?: string;
    /**
     * Set when the loop guard ended the turn: the tool that kept being called
     * with the same arguments after it had been refused and let through again.
     */
    loopGuardStopped?: string;
    /**
     * Why it ended the turn: the call repeated after refusals (`repeat`), the
     * turn kept making calls it had already made with the same result
     * (`no_progress`), or its calls kept failing (`failures`).
     */
    loopGuardReason?: LoopGuardReason;
}

export type StreamingChunk = {
    delta: string;
    reasoning_delta?: string;
    finishReason?: string | null;
    /**
     * The request streaming into this handler failed after part of its reply
     * had been passed on, and is being sent again (a stalled or broken stream,
     * or an empty reply retried): drop the deltas received since the last
     * tool round began, or since the turn began. Carries no text.
     */
    reset?: boolean;
};

export type AutoToolRoundState = {
    limit: number | null;
    count: number;
};

export interface AlternateToolProvider {
    /**
     * Converts the tool definitions to instructions to be appended to the system prompt.
     * @param tools Array of Tool definitions
     * @returns String to append to the system prompt
     */
    toolsToPromptInstructions(tools: Tool[]): string;

    /**
     * Extracts tool calls from a normal chat message.
     * @param message The chat message content
     * @param tools Array of Tool definitions
     * @returns [messageWithoutToolCalls, toolCalls]
     */
    extractToolCalls(message: string, tools: Tool[]): Promise<[string, ToolCall[]]>;
}

/** A message sent into a running turn (steer): it rides the next tool result. */
export type SteeredMessage = {
    id: string;
    text: string;
    /** Who sent it: the user, a reflection chat acting for them, or another session. */
    from?: 'user' | 'reflection' | 'session';
    /** The sending session, when `from` is `'session'`: it is the id to answer. */
    fromSessionId?: string;
};

/** How a steered message reaches the model, appended to a tool's result. */
export function steeredMessageText(messages: readonly SteeredMessage[]): string {
    return messages.map((m) => {
        const who = m.from === 'reflection'
            ? 'A reflection chat the user opened on this conversation sent this note'
            : m.from === 'session'
                ? `Another session (id ${m.fromSessionId ?? 'unknown'}) sent this message; answer it with ${'`'}session_send_message${'`'} to "${m.fromSessionId ?? ''}" if it needs a reply`
                : 'The user sent this message';
        return `\n\n<urgent-user-message>\n${who} while you were working. It is urgent: read it now and take it into account before your next step.\n\n${m.text}\n</urgent-user-message>`;
    }).join('');
}

export interface LLMExecutor {
    getName(): string;
    setName(name: string): void; 
    canUseTools(): boolean;
    addTool(tool: Tool): void;
    /** Take a tool away (it is offered from the next request on). True when there was one. */
    removeTool?(name: string): boolean;
    getTool(name: string): Tool | undefined;
    listTools(): Tool[];
    clearTools(): void;
    setAutoPerformTool(perform: boolean): void;
    getAutoPerformTool?(): boolean;
    setAutoToolRoundLimit?(limit: number | null): void;
    getAutoToolRoundState?(): AutoToolRoundState;
    restoreAutoToolRoundState?(state: AutoToolRoundState): void;
    setToolUseFilter(filter: (toolCall: ToolCall) => ToolFilterResponse): void;
    setModel(model: string): void;
    getModel(): string | null;
    setParams(params: LLMParams): void;
    getParams(): LLMParams | null;
    getSystemPrompt(): string | null;
    setSystemPrompt(prompt: string): void;
    setStructuredOutput(schema: Record<string, unknown>): void;
    addMessage(message: Message): void;
    getMessages(): Message[];
    clearMessages(): void;
    execute(prompt: string, attachments?: MessageAttachments): Promise<Response>;
    setAlternateToolProvider(provider: AlternateToolProvider): void;
    setInstrumentation(instrumentation: Instrumentation | null): void;
    getInstrumentation?(): Instrumentation | null;
    setRetryPolicy?(policy: RetryPolicy): void;
    /**
     * Record which input modalities this executor's model accepts, probed
     * from the connection. When a modality is explicitly `false`, the
     * executor strips that content from a user turn and appends a note
     * saying it was not sent — a model that cannot see should be told,
     * not silently blinded, and a provider 400 is the worst way to find
     * out. Unset means "assume yes" (the pre-probe behaviour).
     */
    setModalities?(modalities: ConnectionModalities | undefined): void;
    /**
     * Executes the prompt with streaming, calling chunkHandler for each chunk.
     * Reconstructs the full response and returns it as a Promise<Response>.
     * @param prompt The prompt to send to the LLM.
     * @param chunkHandler Callback for each streaming chunk.
     * @param attachments Optional image/audio input for this turn.
     */
    executeStreaming(
        prompt: string,
        chunkHandler: (chunk: StreamingChunk) => void,
        attachments?: MessageAttachments,
    ): Promise<Response>;

    /**
     * Interrupt the current execution
     * @param reason Optional reason for the interruption
     */
    interrupt(reason?: string): void;
    /**
     * Clear the interrupt flag
     */
    clearInterrupt(): void;
    /**
     * A message for the running turn: it goes out appended to the next tool
     * result, so the model reads it before its next step.
     */
    steer?(message: SteeredMessage): void;
    /** Steered messages no tool result has carried yet, taken back (the turn ended first). */
    takePendingSteers?(): SteeredMessage[];
    /** Told which steered messages went out, and with which tool's result. */
    onSteerDelivered?: (ids: string[], toolName: string) => void;
    /**
     * Check if execution has been interrupted
     */
    isExecutionInterrupted(): boolean;
    /**
     * Get the reason for interruption
     */
    getInterruptReason(): string | null;
    /**
     * Check if execution should be interrupted and throw if so
     * This can be called periodically during long operations
     */
    checkForInterruption(): void;

    // File operations
    addFile(fileName: string, content: string | Buffer): Promise<void>;
    removeFile(fileName: string): void;
    listFiles(): string[];
    setFiles(files: Record<string, string>): void;
    clearFiles(): void;
    // Real-time token monitoring methods
    getCurrentTokenUsage(): TokenUsage | null;
    estimateTokensForMessages(messages: Message[]): Promise<number>;
    
    // Context management methods
    setMaxContextSize(size: number | null): void;
    /** One isolated request to this executor's model (system + one user message), outside the conversation. */
    requestOneShot?(system: string, user: string, maxTokens?: number, signal?: AbortSignal): Promise<string | undefined>;
    /** The file compactions record the messages they move out of context in (null: the executor's own default). */
    setHistoryArchivePath?(file: string | null): void;
    getMaxContextSize(): number | null;
    checkContextLimit(prompt?: string): Promise<ContextLimitCheck>;
    /**
     * Condense the message history so the next dispatch fits within
     * the budget. Without options, fires only when the projected token
     * count would exceed `maxContextSize` (reactive mode). Pass
     * `targetTokenLimit` to force condensation against a smaller
     * effective budget — used by `StateMachineAgent.maybeCompactBeforeSend`
     * to compact pre-emptively at 75% of the real window with a target
     * around 50% so there's headroom for the LLM's reply.
     */
    condenseContextIfNeeded(
        prompt: string,
        options?: { targetTokenLimit?: number },
    ): Promise<ContextCondensationResult>;
    /**
     * Aggressive, template-safe history compaction: replaces the
     * executor's `messages` with a single `user`-role message that
     * renders the entire prior conversation as plaintext. The genuine
     * system prompt (held outside `messages`) stays at the beginning
     * on the next dispatch. See implementation in BaseLLMExecutor
     * for the rationale (avoids tripping the "System message must be
     * at the beginning" template guards in llama.cpp-server etc.).
     */
    collapseHistoryToSingleUserMessage(
        label?: string,
        options?: { maxChars?: number },
    ): Promise<{
        originalCount: number;
        collapsedCount: number;
        originalChars: number;
        collapsedChars: number;
        persistedTo?: string;
    }>;
    
    // Configuration methods
    setTokenTrackingEnabled(enabled: boolean): void;

    // Tool response control
    setToolResponseLimit(tokens: number): void;
}
