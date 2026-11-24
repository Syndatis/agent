import { Ajv } from "ajv";
import type { AnySchema } from "ajv";
import OpenAI, { RateLimitError } from "openai";
import { ChatCompletionChunk, ChatCompletionContentPart, ChatCompletionCreateParamsNonStreaming, ChatCompletionCreateParamsStreaming, ChatCompletionMessageParam, ResponseFormatJSONSchema } from "openai/resources";

import { isLocalEndpoint } from "../lib/endpoint-locality.js";
import { getToolUse } from "../lib/extract.js"
import { InstrumentationEventType } from "../lib/instrumentation.js";
import { isProviderServerError } from "../lib/provider-errors.js";
import { reasoningToSend } from "../lib/reasoning-loops.js";
import type { TokenUsage } from "../lib/token-counting/types.js";
import { mapToolCalls } from '../lib/tool-batch.js';
import type { RetryPolicy } from "../types/connection.js";
import type { SegmentTokenHint } from "../types/tokenUsage.js";

import BaseLLMExecutor from "./BaseLLMExecutor.js";
import type { Message, MessageAttachments, MessageAudio, MessageImage, NormalMessage, ProviderReasoning, Response, Tool, ToolCall, ToolCallMessage, ToolExecutionResult, ToolMessage, StreamingChunk } from "./LLMExecutor.js";

/**
 * One completion as it streams in, whichever OpenAI wire API carries it:
 * the hooks below fill it, the shared loop (watchdog, retries, compaction,
 * tool rounds) reads it.
 */
export interface StreamedTurn {
    content: string;
    thinking: string;
    finishReason: string | null;
    /** Tool calls by their position in the reply; the arguments arrive in pieces. */
    toolCalls: Record<number, { name: string; arguments: string; id?: string }>;
    /** The finished reply as the provider reported it (usage, ids), when the stream carries it. */
    raw?: unknown;
    providerReasoning?: ProviderReasoning;
}

export default class OpenAILLMExecutor extends BaseLLMExecutor {
    protected baseUrl: string;
    protected openai: OpenAI;
    protected disallowEmptyContent: boolean = false;
    // Retry configuration. ConnectionService replaces these defaults with the
    // selected connection's retryPolicy.
    private MAX_RETRIES = 3;
    private INITIAL_RETRY_DELAY = 2000;
    private MAX_RETRY_DELAY = 10000;
    private RETRY_BACKOFF_MULTIPLIER = 2;
    private RETRY_USE_JITTER = true;

    /**
     * Streaming stall watchdog. Nothing in the HTTP stack times out an
     * in-flight SSE body: once response headers arrive, a stream that goes
     * quiet (remote stall, or a proxy that stops forwarding — see the
     * Lemonade StreamingProxy wedge) blocks `for await` forever and the
     * whole workflow silently hangs. The watchdog aborts the request when
     * no chunk arrives within the stall window. The FIRST chunk gets a much
     * more generous allowance: local-model prefill on a large context
     * legitimately takes minutes before the first token is emitted.
     */
    /**
     * Floors for the first-chunk allowance. A local model may legitimately
     * prefill for minutes; a hosted gateway that has sent nothing for two
     * minutes is down, and every minute waited on it is a minute the user
     * stares at a blank turn (a dead gateway once held a chat for half an
     * hour this way — three empty attempts at ten minutes each).
     */
    static readonly LOCAL_FIRST_CHUNK_FLOOR_MS = 600_000;
    static readonly REMOTE_FIRST_CHUNK_FLOOR_MS = 120_000;
    private streamStallTimeoutMs = 120_000;
    /** Recomputed in the constructor once the base URL is known. */
    private streamFirstChunkTimeoutMs = OpenAILLMExecutor.LOCAL_FIRST_CHUNK_FLOOR_MS;
    /** Cadence of `streaming_progress` liveness heartbeats mid-stream. */
    private readonly STREAM_HEARTBEAT_MS = 30_000;

    /**
     * Derive the stall watchdog from a connection's `timeout` (ms). Floored
     * at 60s so an aggressive connect-timeout doesn't kill slow-but-alive
     * generations; the first-chunk allowance scales with it but never drops
     * below the floor for the endpoint's locality (10 minutes of prefill for
     * a local model, 2 minutes for a hosted one).
     */
    setStreamStallTimeout(timeoutMs: number | undefined): void {
        if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
            this.streamStallTimeoutMs = Math.max(timeoutMs, 60_000);
            this.streamFirstChunkTimeoutMs = this.firstChunkAllowance(this.streamStallTimeoutMs);
        }
    }

    private firstChunkAllowance(stallMs: number): number {
        return isLocalEndpoint(this.baseUrl)
            ? Math.max(stallMs * 5, OpenAILLMExecutor.LOCAL_FIRST_CHUNK_FLOOR_MS)
            : Math.max(stallMs * 2, OpenAILLMExecutor.REMOTE_FIRST_CHUNK_FLOOR_MS);
    }

    /** Current watchdog windows (ms), for callers that want to explain a stall. */
    getStreamStallWindows(): { stallMs: number; firstChunkMs: number } {
        return { stallMs: this.streamStallTimeoutMs, firstChunkMs: this.streamFirstChunkTimeoutMs };
    }

    /**
     * @param options.headers Default headers for every request on this client.
     *   Supplied by connection adapters (see ConnectionAdapters.ts) for
     *   endpoints with non-standard requirements. The SDK takes these at
     *   construction and offers no way to add them later, which is why they
     *   are a constructor argument rather than a setter.
     */
    constructor(baseUrl?: string, apiKey?: string, options?: { headers?: Record<string, string> }) {
        super();
        this.baseUrl = baseUrl || "https://api.openai.com/v1";
        this.streamFirstChunkTimeoutMs = this.firstChunkAllowance(this.streamStallTimeoutMs);
        const headers = options?.headers;
        this.openai = new OpenAI({
            baseURL: this.baseUrl,
            apiKey: apiKey ?? process.env.OPENAI_API_KEY ?? "no-key-provided",
            // Keep retries in this executor so they use the connection policy
            // and emit instrumentation instead of disappearing inside the SDK.
            maxRetries: 0,
            ...(headers && Object.keys(headers).length > 0 ? { defaultHeaders: headers } : {}),
        });
    }

    /** The error the SDK would have thrown for an abort, had it not swallowed it. */
    private static abortedError(): Error {
        const err = new Error('Request was aborted.');
        err.name = 'AbortError';
        return err;
    }

    setRetryPolicy(policy: RetryPolicy): void {
        this.MAX_RETRIES = Math.max(0, Math.floor(policy.maxRetries));
        this.INITIAL_RETRY_DELAY = Math.max(0, policy.initialDelay);
        this.MAX_RETRY_DELAY = Math.max(this.INITIAL_RETRY_DELAY, policy.maxDelay);
        this.RETRY_BACKOFF_MULTIPLIER = Math.max(1, policy.backoffMultiplier);
        this.RETRY_USE_JITTER = policy.useJitter !== false;
    }

    private retryDelay(attempt: number): number {
        const base = Math.min(
            this.INITIAL_RETRY_DELAY * Math.pow(this.RETRY_BACKOFF_MULTIPLIER, Math.max(0, attempt - 1)),
            this.MAX_RETRY_DELAY,
        );
        return this.RETRY_USE_JITTER ? base * (0.5 + Math.random()) : base;
    }

    /**
     * Determine if an error is retryable (transient)
     */
    private isRetryableError(error: any): boolean {
        // RateLimitError is always retryable
        if (error instanceof RateLimitError) {
            return true;
        }

        const status = error?.status ?? error?.statusCode;
        if (status === 408 || status === 409 || status === 429 || status >= 500) {
            return true;
        }

        // Connection/network errors often have specific codes
        const retryableCodes = [
            'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
            'ECONNABORTED', 'EPIPE'
        ];
        if (error.code && retryableCodes.includes(error.code)) {
            return true;
        }

        // Check message for common network/connection error strings
        const message = String(error?.message ?? '');
        if (/timeout|timed\s*out|network|connection|unable to connect/i.test(message)) {
            return true;
        }

        // A server error reported inside the stream has no status to go by.
        return isProviderServerError(error);
    }

    setDisallowEmptyContent(disallow: boolean) {
        this.disallowEmptyContent = disallow;
    }

    isDisallowEmptyContent(): boolean {
        return this.disallowEmptyContent;
    }

    listTools(): Tool[] {
        return [...this.tools];
    }

    protected async performExecute(prompt: string, attachments?: MessageAttachments): Promise<Response> {
        // Check for interruption before starting
        this.checkInterruptionAtStart();
        
        // Ensure emitInstrumentationEvent is called before the try block
        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { prompt, streaming: false }, emitter: this.getName() });
        try {
            const messagesToSend: Message[] = [];
            if (this.getSystemPrompt()) {
                messagesToSend.push({ role: "system", content: this.getSystemPrompt()! });
            }
            messagesToSend.push(...this.getDispatchableMessages());

            const userTurn = (): NormalMessage => ({
                role: "user",
                content: prompt,
                ...(attachments?.images?.length ? { images: attachments.images } : {}),
                ...(attachments?.audio?.length ? { audio: attachments.audio } : {}),
            });
            this.messages.push(userTurn());
            messagesToSend.push(userTurn());

            const parsedResponse = await this.doExecPrompt(this.buildInput(messagesToSend));

            // New history-based token usage tracking
            const providerUsageHint = this.extractSegmentTokenHint((parsedResponse as any).rawApiResponse ?? (parsedResponse as any));
            await this.updateUsageFromHistory(providerUsageHint || undefined);

            // Reset abort controller on successful completion
            this.resetAbortController();

            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response: parsedResponse, streaming: false }, emitter: this.getName() });
            return parsedResponse;
        } catch (error) {
            // Handle abort errors specifically
            if (error instanceof Error && error.name === 'AbortError') {
                this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error: this.interruptReason || "Execution aborted", streaming: false }, emitter: this.getName() });
                throw new Error(this.interruptReason || "Execution aborted");
            }
            
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error, streaming: false }, emitter: this.getName() });
            throw error; // Re-throw the error after emitting the event
        }
    }

    /** The request body's message list for the wire API this executor speaks. */
    protected buildInput(messages: Message[]): unknown {
        return this.convertMessagesToOpenAIFormat(messages);
    }

    private chatParams(input: unknown) {
        const toolsToUse = this.getTools();
        const useStandardTools = toolsToUse.length > 0 && !this.getAlternateToolProvider();
        return {
            model: this.params?.model ?? "gpt-5-mini",
            messages: input as ChatCompletionMessageParam[],
            ...(useStandardTools ? { tools: toolsToUse.map(t => this.toOpenAITool(t)) } : {}),
            ...(this.getStructuredOutput() ? { response_format: { type: "json_schema" as const, "json_schema": (this.getStructuredOutput()! as unknown) as ResponseFormatJSONSchema.JSONSchema} } : {}),
            ...this.params,
            reasoning_effort: this.params?.reasoning_effort as ChatCompletionCreateParamsNonStreaming['reasoning_effort'],
        };
    }

    /** Start one streamed request; the signal aborts it. */
    protected async openStream(input: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>> {
        const params: ChatCompletionCreateParamsStreaming = { ...this.chatParams(input), stream: true };
        return await this.openai.chat.completions.create(params, { signal });
    }

    /**
     * Fold one streamed chunk into the turn. Returns what the chunk handler
     * is told, or null for a chunk with nothing to tell.
     */
    protected readStreamChunk(raw: unknown, turn: StreamedTurn): StreamingChunk | null {
        const chunk = raw as ChatCompletionChunk;
        const delta = chunk.choices?.[0]?.delta?.content ?? "";
        if (delta) turn.content += delta;
        turn.finishReason = chunk.choices?.[0]?.finish_reason ?? null;

        // Extract reasoning_delta
        const reasoning_delta = (chunk.choices?.[0]?.delta as any)?.reasoning_content ?? "";
        if (reasoning_delta) {
            turn.thinking += reasoning_delta;
        }

        // Tool calls (if any) - OpenAI may stream tool_calls as well
        if (chunk.choices?.[0]?.delta?.tool_calls) {
            for (const toolCall of chunk.choices[0].delta.tool_calls) {
                // Always use index for buffering
                const idx = typeof toolCall.index === "number" ? toolCall.index : 0;
                if (!turn.toolCalls[idx]) {
                    turn.toolCalls[idx] = {
                        name: typeof (toolCall as any).function?.name === "string" ? (toolCall as any).function.name : "",
                        arguments: "",
                        id: typeof toolCall.id === "string" ? toolCall.id : undefined
                    };
                }
                // If id appears later, update it
                if (typeof toolCall.id === "string") {
                    turn.toolCalls[idx].id = toolCall.id;
                }
                // Append the streamed arguments chunk (may be partial)
                if (typeof (toolCall as any).function?.arguments === "string") {
                    turn.toolCalls[idx].arguments += (toolCall as any).function.arguments;
                }
            }
        }
        return { delta, reasoning_delta, finishReason: turn.finishReason };
    }

    /** One complete, unstreamed request, read into a Response. */
    protected async completeOnce(input: unknown, signal: AbortSignal): Promise<Response> {
        const params: ChatCompletionCreateParamsNonStreaming = { ...this.chatParams(input), stream: false };
        const response = await this.openai.chat.completions.create(params, { signal });
        if (!response) {
            throw new Error("No response received from LLM after retries");
        }
        return await this.toResponse(response);
    }

    /**
     * A failed request this executor can fix at once by asking differently
     * (dropping an optional setting the endpoint refused): true sends it again
     * straight away, without spending a retry.
     */
    protected recoverFromRequestError(_error: unknown): boolean {
        return false;
    }

    async doExecPromptStreaming(
        convertedMessages: unknown,
        chunkHandler: (chunk: StreamingChunk) => void
    ): Promise<Response> {
        this.validateStructuredOutputIfNeeded();
        let input = convertedMessages;
        let tool_calls: ToolCall[] | undefined = undefined;
        let turn: StreamedTurn = { content: "", thinking: "", finishReason: null, toolCalls: {} };

        // Streamed request with a stall watchdog and retry-with-backoff.
        // Nothing else in the stack bounds an in-flight SSE body: once
        // headers arrive, a stream that goes quiet (remote stall, wedged
        // proxy) blocks `for await` forever with the socket still open —
        // exactly the two observed silent workflow hangs. Nothing is
        // committed to `this.messages` until the stream completes, so a
        // retried attempt restarts the turn cleanly.
        let retryCount = 0;
        let overflowCompactions = 0;
        for (;;) {
            // Fresh accumulators per attempt.
            turn = { content: "", thinking: "", finishReason: null, toolCalls: {} };

            // The watchdog wraps the executor's own abort signal so a user
            // interrupt still cancels the request immediately, while a
            // quiet stream trips `stalled` and aborts on its own.
            const upstream = this.getAbortSignal();
            const watchdog = new AbortController();
            const onUpstreamAbort = () => watchdog.abort();
            if (upstream.aborted) watchdog.abort();
            else upstream.addEventListener('abort', onUpstreamAbort, { once: true });

            let stalled = false;
            let sawChunk = false;
            let stallTimer: ReturnType<typeof setTimeout> | undefined;
            const armWatchdog = () => {
                if (stallTimer) clearTimeout(stallTimer);
                const ms = sawChunk ? this.streamStallTimeoutMs : this.streamFirstChunkTimeoutMs;
                stallTimer = setTimeout(() => { stalled = true; watchdog.abort(); }, ms);
            };
            const disarmWatchdog = () => {
                if (stallTimer) clearTimeout(stallTimer);
                stallTimer = undefined;
                upstream.removeEventListener('abort', onUpstreamAbort);
            };

            const startedAt = Date.now();
            let lastHeartbeat = startedAt;

            try {
                // Covers connect + prefill: the first-chunk allowance is
                // generous (minutes) because local models legitimately take
                // a long time before the first token on large contexts.
                armWatchdog();
                const stream = await this.openStream(input, watchdog.signal);

                for await (const chunk of stream) {
                    sawChunk = true;
                    armWatchdog();

                    const told = this.readStreamChunk(chunk, turn);
                    if (told) chunkHandler(told);

                    // Liveness heartbeat: without it, a long generation is
                    // indistinguishable from a hang in the transcript.
                    const now = Date.now();
                    if (now - lastHeartbeat >= this.STREAM_HEARTBEAT_MS) {
                        lastHeartbeat = now;
                        this.instrumentation?.emit({
                            type: InstrumentationEventType.StreamingProgress,
                            data: {
                                elapsedMs: now - startedAt,
                                contentChars: turn.content.length,
                                thinkingChars: turn.thinking.length,
                                toolCallCount: Object.keys(turn.toolCalls).length,
                            },
                            emitter: this.getName(),
                        });
                    }
                }
                // The SDK treats an abort on the signal we passed it as the
                // caller's own decision and ENDS THE ITERATOR WITHOUT THROWING
                // ("If the user calls `stream.controller.abort()`, we should
                // exit without throwing" — openai/core/streaming). So both of
                // our aborts fall out of the loop looking like a completed
                // stream: the watchdog's, which then read as an *empty
                // completion* and was retried three times at ten minutes each
                // with nothing on screen; and the user's interrupt, which
                // ended as a blank assistant turn with status idle. Neither is
                // a completion. Raise them here so the catch below classifies
                // them the same way it does an abort thrown from `create`.
                if (stalled || upstream.aborted) throw OpenAILLMExecutor.abortedError();
                disarmWatchdog();
                break; // Stream completed normally.
            } catch (error) {
                disarmWatchdog();
                // A user/parent interrupt aborts through the upstream
                // signal — keep the existing abort semantics.
                if (upstream.aborted) throw error;

                let effective: any = error;
                if (stalled) {
                    const window = sawChunk ? this.streamStallTimeoutMs : this.streamFirstChunkTimeoutMs;
                    effective = new Error(
                        `[STREAM_STALL] No data received from provider for ${Math.round(window / 1000)}s ` +
                        `(${turn.content.length + turn.thinking.length} chars received before the stall, ` +
                        `${Math.round((Date.now() - startedAt) / 1000)}s into the request) — ` +
                        `stalled stream / connection timeout`,
                    );
                } else if (this.recoverFromRequestError(effective)) {
                    continue;
                }
                // Context overflow: the provider rejected the payload as too
                // large. Auto-compact the history and rebuild the request —
                // separate counter from transient retries, since each pass
                // strictly shrinks the input. If compaction can't shrink any
                // further, surface the original error.
                if (overflowCompactions < 2 && await this.looksLikeContextOverflow(effective)) {
                    overflowCompactions++;
                    if (await this.compactAfterOverflow(effective)) {
                        input = this.buildInput(this.prepareMessageHistory());
                        continue;
                    }
                    throw effective;
                }
                if (retryCount < this.MAX_RETRIES && this.isRetryableError(effective)) {
                    retryCount++;
                    const delay = this.retryDelay(retryCount);
                    this.instrumentation?.emit({
                        type: InstrumentationEventType.PromptExecutionError,
                        data: `Streaming request failed (${effective?.message ?? effective}), retrying in ${Math.round(delay)}ms... (attempt ${retryCount}/${this.MAX_RETRIES})`,
                        emitter: this.getName(),
                    });
                    await new Promise(resolve => setTimeout(resolve, delay));
                    continue;
                }
                throw effective;
            }
        }

        let { content, thinking } = turn;
        // After streaming is done, attempt to parse tool call arguments if any
        if (Object.keys(turn.toolCalls).length > 0) {
            tool_calls = [];
            for (const [idx, { id, name, arguments: argsStr }] of Object.entries(turn.toolCalls)) {
                let parsedArgs: any = undefined;
                if (argsStr && argsStr.trim()) {
                    try {
                        parsedArgs = JSON.parse(argsStr);
                    } catch (e) {
                        // If still not valid JSON, skip or set undefined
                        this.instrumentation?.emit({
                            type: InstrumentationEventType.PromptExecutionError,
                            data: {
                                error: `Failed to parse tool call arguments for ${name} with id ${id ?? idx}: ${e instanceof Error ? e.message : String(e)}`,
                                toolCall: { id, name, arguments: argsStr }
                            },
                            emitter: this.getName()
                        });
                        parsedArgs = undefined;
                    }
                }
                tool_calls.push({
                    // NOT `id ?? idx`: the buffer index resets every turn, so
                    // a missing id collides across turns and clobbers the
                    // Execution Log + message pairing. Synthesise a unique one.
                    id: this.ensureToolCallId(id),
                    name,
                    arguments: parsedArgs
                });
            }
        }

        // Extract thinking if present
        if (content) {
            const extracted = this.potentiallyExtractThinking(content);
            content = extracted.content;
            thinking = extracted.thinking ?? thinking; // Use extracted thinking if available
        }

        if (this.getAlternateToolProvider()) {
            let _c;
            [_c, tool_calls] = await this.getAlternateToolProvider()!.extractToolCalls(content, this.getTools());
        }

        const response: Response = {
            content,
            thinking,
            tool_calls,
            ...(turn.raw !== undefined ? { rawApiResponse: turn.raw } : {}),
            ...(turn.providerReasoning ? { providerReasoning: turn.providerReasoning } : {}),
        };
        const sealed = turn.providerReasoning ? { providerReasoning: turn.providerReasoning } : {};

        if (tool_calls && tool_calls.length > 0 && !this.getAlternateToolProvider()) {
            if (this.disallowEmptyContent) {
                this.messages.push({ role: "assistant", tool_calls, content, thinking: thinking ?? undefined, ...sealed });
            } else {
                this.messages.push({ role: "assistant", tool_calls, content: content || undefined, thinking: thinking ?? undefined, ...sealed });
            }
        } else {
            this.messages.push({ role: "assistant", content, thinking: thinking ?? undefined, ...sealed });
        }

        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response, streaming: true }, emitter: this.getName() });

        if (this.autoPerformTool && tool_calls) {
            return await this.handleToolCalls(response, chunkHandler);
        }
        return response;
    }

    protected async performExecuteStreaming(
        prompt: string,
        chunkHandler: (chunk: StreamingChunk) => void,
        attachments?: MessageAttachments,
    ): Promise<Response> {
        // Check for interruption before starting
        this.checkInterruptionAtStart();
        
        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { prompt, streaming: true }, emitter: this.getName() });
        try {
            const messagesToSend: Message[] = [];
            if (this.getSystemPrompt()) {
                messagesToSend.push({ role: "system", content: this.getSystemPrompt()! });
            }
            messagesToSend.push(...this.getDispatchableMessages());

            const userTurn = (): NormalMessage => ({
                role: "user",
                content: prompt,
                ...(attachments?.images?.length ? { images: attachments.images } : {}),
                ...(attachments?.audio?.length ? { audio: attachments.audio } : {}),
            });
            this.messages.push(userTurn());
            messagesToSend.push(userTurn());

            const response = await this.doExecPromptStreaming(this.buildInput(messagesToSend), chunkHandler);

            // New history-based token usage tracking for streaming
            const providerUsageHint = this.extractSegmentTokenHint((response as any).rawApiResponse ?? (response as any));
            await this.updateUsageFromHistory(providerUsageHint || undefined);

            // Reset abort controller on successful completion
            this.resetAbortController();

            return response;
        } catch (error) {
            // Handle abort errors specifically
            if (error instanceof Error && error.name === 'AbortError') {
                this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error: this.interruptReason || "Execution aborted", streaming: true }, emitter: this.getName() });
                throw new Error(this.interruptReason || "Execution aborted");
            }
            
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error, streaming: true }, emitter: this.getName() });
            throw error;
        }
    }

    private async doExecPrompt(convertedMessages: unknown) {
        this.validateStructuredOutputIfNeeded();
        let input = convertedMessages;

        let retryCount = 0;
        let overflowCompactions = 0;
        let lastError: any = null;

        while (retryCount <= this.MAX_RETRIES) {
            try {
                const parsedResponse = await this.completeOnce(input, this.getAbortSignal());
                const sealed = parsedResponse.providerReasoning ? { providerReasoning: parsedResponse.providerReasoning } : {};

                if (parsedResponse.tool_calls && parsedResponse.tool_calls.length > 0 && !this.getAlternateToolProvider()) {
                    if (this.disallowEmptyContent) {
                        this.messages.push({ role: "assistant", tool_calls: parsedResponse.tool_calls, content: parsedResponse.content, thinking: parsedResponse.thinking, ...sealed });
                    } else {
                        this.messages.push({ role: "assistant", tool_calls: parsedResponse.tool_calls, content: parsedResponse.content || undefined, thinking: parsedResponse.thinking, ...sealed });
                    }
                } else {
                    this.messages.push({ role: "assistant", content: parsedResponse.content, thinking: parsedResponse.thinking, ...sealed });
                }
                if (this.autoPerformTool && parsedResponse.tool_calls) {
                    return await this.handleToolCalls(parsedResponse, null);
                }
                return parsedResponse;

            } catch (error) {
                lastError = error;
                if (this.recoverFromRequestError(error)) continue;
                // Context overflow: auto-compact and rebuild the payload
                // (see the streaming path for rationale).
                if (overflowCompactions < 2 && await this.looksLikeContextOverflow(error)) {
                    overflowCompactions++;
                    if (await this.compactAfterOverflow(error)) {
                        input = this.buildInput(this.prepareMessageHistory());
                        continue;
                    }
                    throw error;
                }
                const isRetryable = this.isRetryableError(error as any);

                if (retryCount < this.MAX_RETRIES && isRetryable) {
                    retryCount++;
                    // Exponential backoff with jitter
                    const delay = this.retryDelay(retryCount);
                    const err = error as any;
                    this.instrumentation?.emit({ 
                        type: InstrumentationEventType.PromptExecutionError, 
                        data: `Error from provider (${err.constructor?.name || 'Error'}: ${err.message || error}), retrying in ${Math.round(delay)}ms... (attempt ${retryCount}/${this.MAX_RETRIES})`, 
                        emitter: this.getName() 
                    });
                    await new Promise(resolve => setTimeout(resolve, delay));
                    continue;
                } else {
                    // Max retries exceeded or non-retryable error
                    throw error;
                }
            }
        }

        // Should not reach here, but if we do, throw the last error
        throw lastError ?? new Error("Unknown error in doExecPrompt");
    }

    private async handleToolCalls(parsedResponse: Response, chunkHandler: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        if (!parsedResponse.tool_calls || parsedResponse.tool_calls.length === 0) return parsedResponse;
        const limited = this.beginAutoToolRound(parsedResponse.tool_calls);
        if (limited) return limited;

        // OpenAI's chat-completions API requires that an assistant
        // message containing N `tool_calls` be followed by exactly N
        // matching `tool` messages (one per `tool_call_id`) BEFORE any
        // further assistant turn. The previous implementation handled
        // tool calls one at a time and re-prompted after the first,
        // which made the API reject the next request whenever the
        // model emitted multiple parallel tool calls (DeepSeek and
        // friends do this often). Drain *every* tool_call into a tool
        // message first, then issue exactly one follow-up completion.
        const useAlternate = !!this.getAlternateToolProvider();
        const recordToolMessage = (toolCallId: string | undefined, result: string | ToolExecutionResult) => {
            const content = this.toolResultText(result);
            const images = this.toolResultImages(result);
            if (useAlternate) {
                const wrapped = "Here is the return data from the operation: \n\n" + content;
                this.messages.push(images ? { role: "user", content: wrapped, images } : { role: "user", content: wrapped });
            } else {
                this.messages.push(
                    images
                        ? { role: "tool", content, tool_call_id: toolCallId ?? '', images }
                        : { role: "tool", content, tool_call_id: toolCallId ?? '' },
                );
            }
        };

        // First pass: respond to interruption-before-loop by appending
        // a synthetic error tool message for each pending call so the
        // assistant's `tool_calls` array is fully answered, then bail
        // out without re-prompting. Same shape as the regular path
        // keeps the conversation valid for any retry the caller does.
        if (this.isInterrupted) {
            for (const toolCall of parsedResponse.tool_calls) {
                this.instrumentation?.emit({
                    type: InstrumentationEventType.ToolUseFiltered,
                    data: { toolCall, agentName: this.getName(), reason: this.interruptReason },
                });
                recordToolMessage(toolCall.id, `[INTERRUPTED] ${this.interruptReason ?? 'Execution interrupted by user'}`);
            }
            return {
                content: this.interruptReason || "Execution interrupted by user",
                thinking: undefined,
                tool_calls: undefined,
            };
        }

        // Track whether any filter explicitly returned `response: undefined`
        // (the documented "interrupted" sentinel). Continue draining the
        // remaining tool_calls but skip the follow-up completion at the end.
        let filterInterrupted = false;
        let interruptionReason: string | null = null;

        const runCall = async (toolCall: ToolCall): Promise<string | ToolExecutionResult> => {
            try {
                if (!toolCall.name || toolCall.name.trim().length === 0) {
                    // Malformed tool call — answer the slot with an
                    // error message so the constraint stays satisfied.
                    return '[TOOL_ERROR] No tool name provided. Re-emit the tool call with a name field, or call a different tool.';
                }

                const allowToolUse = this.toolUseFilter(toolCall);
                if (allowToolUse.allowUse !== true) {
                    this.instrumentation?.emit({
                        type: InstrumentationEventType.ToolUseFiltered,
                        data: { toolCall, agentName: this.getName(), reason: allowToolUse.response || 'Tool use filtered' },
                        emitter: this.getName(),
                    });
                    if (allowToolUse.response === undefined) {
                        // Filter signalled interruption. Still finish
                        // the conversation shape so the next API call
                        // doesn't violate the tool_calls invariant.
                        filterInterrupted = true;
                        interruptionReason = this.interruptReason ?? interruptionReason;
                        return `[INTERRUPTED] ${this.interruptReason ?? 'Execution interrupted by user'}`;
                    } else {
                        return `[FILTERED] ${allowToolUse.response}`;
                    }
                }

                this.instrumentation?.emit({
                    type: InstrumentationEventType.ToolUseAllowed,
                    data: { toolCall },
                    emitter: this.getName(),
                });

                let toolResp: string | ToolExecutionResult;
                try {
                    toolResp = await this.executeTool(toolCall);
                } catch (error) {
                    const errorMsg = error instanceof Error ? error.message : String(error);
                    toolResp = `[TOOL_ERROR] ${toolCall.name} failed: ${errorMsg}`;
                }
                return toolResp;
            } catch (error) {
                this.instrumentation?.emit({
                    type: InstrumentationEventType.PromptExecutionError,
                    data: { toolCall, agentName: this.getName(), error: error instanceof Error ? error.message : String(error) },
                    emitter: this.getName(),
                });
                // Even on unexpected error, satisfy the slot so the
                // history stays valid for the caller's recovery path.
                const errorMsg = error instanceof Error ? error.message : String(error);
                return `[TOOL_ERROR] ${toolCall.name}: ${errorMsg}`;
            }
        };
        const calls = parsedResponse.tool_calls;
        const completed = new Map<ToolCall, string | ToolExecutionResult>();
        let nextResult = 0;
        await mapToolCalls(calls, (call) => {
            const tool = this.getTool(call.name);
            return tool?.readOnly === true && tool.endsTurn !== true;
        }, async (call) => {
            const result = await runCall(call);
            completed.set(call, result);
            while (nextResult < calls.length && completed.has(calls[nextResult])) {
                const ready = calls[nextResult++];
                recordToolMessage(ready.id, completed.get(ready)!);
                completed.delete(ready);
            }
            return result;
        });

        if (filterInterrupted) {
            return {
                content: interruptionReason || this.interruptReason || 'Execution interrupted by user',
                thinking: undefined,
                tool_calls: undefined,
            };
        }

        // A tool that ends the turn (a workflow transition, a terminator)
        // hands control back to the caller now: every slot above is
        // answered, and the next prompt belongs to whoever owns the turn.
        const endedBy = this.consumeTurnEnd();
        if (endedBy) return this.turnEndedResponse(parsedResponse, endedBy);

        // All tool_call_ids are now answered. Issue a single follow-up
        // completion so the LLM can act on the combined tool results.
        // Emit a start event: this leg used to be invisible (only
        // executeStreaming emitted PromptExecutionStarted), so a request
        // that hung here left no trace after the last tool_call_finished.
        this.instrumentation?.emit({
            type: InstrumentationEventType.PromptExecutionStarted,
            data: { followUp: true, streaming: !!chunkHandler, toolResults: parsedResponse.tool_calls.length },
            emitter: this.getName(),
        });
        await this.compactBeforeFollowUp();
        const convertedMessages = this.buildInput(this.prepareMessageHistory());
        return chunkHandler
            ? await this.doExecPromptStreaming(convertedMessages, chunkHandler)
            : await this.doExecPrompt(convertedMessages);
    }

    toOpenAITool(t: Tool): OpenAI.ChatCompletionTool {
        return {
            type: "function",
            function: {
                name: t.name,
                description: t.description,
                parameters: {
                    type: "object",
                    properties: t.parameters.reduce((acc, param) => {
                        // Exclude non-schema properties (name, required, longForm)
                        const { name: _name, required: _required, longForm: _longForm, ...schema } = param;
                        acc[param.name] = schema;
                        return acc;
                    }, {} as any),
                    required: t.parameters.filter(p => p.required).map(p => p.name)
                }
            },
        };
    }

    toOpenAIToolCall(t: ToolCall): OpenAI.ChatCompletionMessageToolCall {
        // OpenAI's contract says `function.arguments` is a *string* of
        // JSON. JSON.stringify(undefined) returns the value `undefined`
        // (not the string "undefined"), which the SDK then drops from
        // the request body — strict validators (llama.cpp-server) bail
        // with "key 'arguments' not found" when they encounter the
        // resulting bare function object. JSON.stringify(null) returns
        // the literal "null", also invalid. Coalesce both to "{}" so a
        // historical tool call with no args round-trips as the
        // canonical empty-object payload.
        const args = t.arguments;
        const argsStr =
            args === undefined || args === null ? '{}' : JSON.stringify(args);
        return {
            id: t.id!,
            type: "function",
            function: {
                name: t.name,
                arguments: argsStr,
            },
        };
    }

    async registerToolResponse(tool_call_id: string, toolResponse: string): Promise<Response> {
        // Check for interruption before starting
        this.checkInterruptionAtStart();
        
        // Ensure emitInstrumentationEvent is called before the try block
        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { tool_call_id, toolResponse }, emitter: this.getName() });
        try {
            if (this.getAlternateToolProvider()) {
                this.messages.push({ role: "user", content: "Here is the return data from the operation: \n\n" + toolResponse });
            } else {
                this.messages.push({ role: "tool", content: toolResponse, tool_call_id });
            }
            const parsedResponse = await this.completeOnce(this.buildInput(this.prepareMessageHistory()), this.getAbortSignal());
            this.messages.push({
                role: "assistant", content: parsedResponse.content, thinking: parsedResponse.thinking,
                ...(parsedResponse.providerReasoning ? { providerReasoning: parsedResponse.providerReasoning } : {}),
            });
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response: parsedResponse }, emitter: this.getName() });
            return parsedResponse;
        } catch (error) {
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error }, emitter: this.getName() });
            throw error; // Re-throw the error after emitting the event
        }
    }

    protected prepareMessageHistory() {
        const messagesToSend: Message[] = [];
        if (this.getSystemPrompt()) {
            messagesToSend.push({ role: "system", content: this.getSystemPrompt()! });
        }
        messagesToSend.push(...this.getDispatchableMessages());
        return messagesToSend;
    }

    /** Build OpenAI `image_url` content parts (data URIs) from message images. */
    private toOpenAIImageParts(images: MessageImage[]): ChatCompletionContentPart[] {
        return images.map(img => ({
            type: "image_url",
            image_url: { url: `data:${img.mimeType};base64,${img.data}` },
        }));
    }

    /**
     * Build OpenAI `input_audio` content parts from message audio. The API
     * names formats (`wav`, `mp3`), not MIME types, so the subtype is
     * normalised; anything unrecognised is sent as `wav`, which every
     * OpenAI-compatible server accepts.
     */
    private toOpenAIAudioParts(clips: MessageAudio[]): ChatCompletionContentPart[] {
        return clips.map(clip => {
            const subtype = clip.mimeType.split("/")[1]?.toLowerCase() ?? "";
            const format = subtype === "mp3" || subtype === "mpeg" ? "mp3" : "wav";
            return {
                type: "input_audio",
                input_audio: { data: clip.data, format },
            } as unknown as ChatCompletionContentPart;
        });
    }

    private convertMessagesToOpenAIFormat(messages: Message[]): ChatCompletionMessageParam[] {
        const retVal: ChatCompletionMessageParam[] = [];
        // OpenAI tool-role messages are text-only, so a tool that returned
        // an image can't carry it inline. The API also requires every
        // tool message to immediately follow its assistant tool_calls
        // turn before any other role. So we buffer images from a run of
        // tool messages and flush them as a single `user` turn the
        // moment the run ends (a non-tool message, or end of list).
        let pendingToolImages: MessageImage[] = [];
        const flushToolImages = () => {
            if (pendingToolImages.length === 0) return;
            // Lead with a text part: some OpenAI-compatible servers (notably
            // llama.cpp's multimodal path) reject — or crash on — a user
            // message whose content array is image-only with no text.
            const parts: ChatCompletionContentPart[] = [
                { type: "text", text: pendingToolImages.length > 1
                    ? `Here are ${pendingToolImages.length} images returned by the previous tool call. Analyse them.`
                    : 'Here is the image returned by the previous tool call. Analyse it.' },
                ...this.toOpenAIImageParts(pendingToolImages),
            ];
            retVal.push({ role: "user", content: parts });
            pendingToolImages = [];
        };
        for (const message of messages) {
            if (message.role !== "tool") flushToolImages();
            switch (message.role) {
                case "system":
                    retVal.push({
                        role: "system",
                        content: message.content,
                    });
                    break;
                case "developer":
                    retVal.push({
                        role: "developer",
                        content: message.content,
                    });
                    break;
                case "user": {
                    const imgs = (message as NormalMessage).images;
                    const clips = (message as NormalMessage).audio;
                    if ((imgs && imgs.length > 0) || (clips && clips.length > 0)) {
                        const parts: ChatCompletionContentPart[] = [];
                        if (message.content) parts.push({ type: "text", text: message.content });
                        parts.push(...this.toOpenAIImageParts(imgs ?? []));
                        parts.push(...this.toOpenAIAudioParts(clips ?? []));
                        retVal.push({ role: "user", content: parts });
                    } else {
                        retVal.push({ role: "user", content: message.content });
                    }
                    break;
                }
                case "assistant": {
                    const thinking = (message as NormalMessage | ToolCallMessage).thinking;
                    // `reasoning_content` is not in the OpenAI Chat schema but is the
                    // de-facto field used by Kimi K2.5, DeepSeek R1, vLLM and
                    // llama.cpp for round-tripping interleaved thinking. Cast to
                    // any so the SDK type doesn't strip it.
                    const entry: any = {
                        role: "assistant",
                        content: (message as NormalMessage).content ?? undefined,
                        tool_calls: (message as ToolCallMessage).tool_calls?.map(t => this.toOpenAIToolCall(t)) ?? undefined,
                    };
                    // Minus sentences repeated within the step: looping reasoning
                    // sent back makes the next steps loop (lib/reasoning-loops).
                    if (thinking) entry.reasoning_content = reasoningToSend(message, thinking);
                    retVal.push(entry);
                    break;
                }
                case "tool":
                    if ((message as ToolMessage).tool_call_id !== undefined) {
                        retVal.push({
                            role: "tool",
                            tool_call_id: (message as ToolMessage).tool_call_id,
                            content: message.content,
                        });
                        const toolImgs = (message as ToolMessage).images;
                        if (toolImgs && toolImgs.length > 0) pendingToolImages.push(...toolImgs);
                    }
                    break;
                default:
                    throw new Error(`Unknown role: ${message.role}`);
            }
        }
        flushToolImages();
        return retVal;
    }

    validateStructuredOutputIfNeeded(): void {
        if (this.getStructuredOutput() !== undefined && this.getStructuredOutput() !== null) {
            let so: Record<string, unknown> = this.getStructuredOutput()!;
            if (!('name' in so)) {
                throw new Error("Need 'name' in structured output schema!");
            }
            if (!('schema' in so)) {
                throw new Error("Need 'schema' in structured output schema!");
            }
            const ajv = new Ajv();
            if (!ajv.validateSchema(so.schema as AnySchema)) {
                throw new Error("The schema passed does not validate as a proper JSON schema: " + ajv.errors)
            }
        }
    }

    async toResponse(response: OpenAI.Chat.Completions.ChatCompletion & { _request_id?: string | null }): Promise<Response> {
        // Attempt to parse the response if it's a string (likely due to IPC serialization)
        if (typeof response === 'string') {
            try {
                response = JSON.parse(response);
            } catch (e) {
                console.error("Failed to parse response string:", e);
                return {
                    content: "Error: Failed to parse API response.",
                    thinking: undefined,
                    tool_calls: undefined,
                };
            }
        }

        // Explicitly extract choices array and check if valid and not empty
        const choices = response.choices;
        if (!choices || typeof choices.length !== 'number' || choices.length === 0) {
            // Do not dump the response or conversation here: either can contain
            // credentials, private prompts, tool arguments, or user content.
            console.warn("OpenAI API returned no choices in the response.");
            return {
                content: "Error: OpenAI API returned no valid response.",
                thinking: undefined,
                tool_calls: undefined,
            };
        }

        let { content, thinking } = this.potentiallyExtractThinking(choices[0].message.content ?? "");
        if (!thinking) {
            const message: any = choices[0].message;
            thinking = message?.reasoning_content ?? null;
        }

        const retVal: Response = {
            content: content,
            thinking: thinking ?? undefined,
            tool_calls: choices[0].message.tool_calls?.map((toolCall: any) => {
                let args = toolCall.function?.arguments;
                if (typeof args === 'string') {
                    try {
                        args = JSON.parse(args);
                    } catch (e) {
                        console.error("Failed to parse tool call arguments:", args, e);
                    }
                }
                return {
                    // Synthesise a unique id when the model/server omits one
                    // (a bare empty/undefined id would collide across turns
                    // and clobber the Execution Log + tool-message pairing).
                    id: this.ensureToolCallId(toolCall.id),
                    name: toolCall.function?.name,
                    arguments: args,
                };
            }),
            // Forward the raw payload so updateUsageFromHistory can
            // read `usage.prompt_tokens` and feed the calibration
            // store. Without this hook the calibration ratio stays
            // pinned at 1.0 for every non-streaming call and the
            // 75% compaction trigger fires against an uncorrected
            // TikToken estimate — exactly the failure mode that
            // overshot the Syndatis context window in production.
            rawApiResponse: response,
        };

        const inMessageToolCall = getToolUse(retVal.content);
        if (inMessageToolCall) {
            if (retVal.tool_calls === undefined) {
                retVal.tool_calls = [];
            }
            retVal.tool_calls.push(inMessageToolCall);
        }
        if (this.getAlternateToolProvider()) {
            let _c;
            [_c, retVal.tool_calls] = await this.getAlternateToolProvider()!.extractToolCalls(content, this.getTools());
        }
        return retVal;
    }

    // New method to extract segment token hint from OpenAI response
    extractSegmentTokenHint(apiResponse: unknown): SegmentTokenHint | null {
        try {
            const response = apiResponse as any;
            const usage = response?.usage;
            
            if (usage) {
                return {
                    inputTokens: usage.prompt_tokens || 0,
                    outputTokens: usage.completion_tokens || 0,
                    totalTokens: usage.total_tokens || 0,
                    source: 'openai',
                    confidence: 'high',
                    metadata: {
                        model: response.model,
                        request_id: response._request_id
                    }
                };
            }
            return null;
        } catch (error) {
            console.warn('Failed to extract token usage from OpenAI response:', error);
            return null;
        }
    }

    // Override base method for backward compatibility
    extractTokenUsage(apiResponse: unknown): TokenUsage | null {
        const hint = this.extractSegmentTokenHint(apiResponse);
        if (!hint) {
            return null;
        }

        return {
            inputTokens: hint.inputTokens,
            outputTokens: hint.outputTokens,
            totalTokens: hint.totalTokens,
            timestamp: new Date(),
            model: this.getModel() || undefined
        };
    }

    async requestOneShot(system: string, user: string, maxTokens = 2000, signal?: AbortSignal): Promise<string | undefined> {
        const response = await this.openai.chat.completions.create({
            model: this.params?.model ?? "gpt-5-mini",
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: user },
            ],
            stream: false,
            max_completion_tokens: maxTokens,
        }, signal ? { signal } : undefined);
        const content = response.choices?.[0]?.message?.content;
        return typeof content === 'string' ? content : undefined;
    }

    async executePrompt(prompt: string): Promise<Response> {
        const messagesToSend: Message[] = [];
        if (this.getSystemPrompt()) {
            messagesToSend.push({ role: "system", content: this.getSystemPrompt()! });
        }
        messagesToSend.push(...this.getDispatchableMessages());
        messagesToSend.push({ role: "user", content: prompt });

        return await this.doExecPrompt(this.buildInput(messagesToSend));
    }
}
