import { Ajv } from "ajv";
import type { AnySchema } from "ajv";
import OpenAI from "openai";
import { ChatCompletionChunk, ChatCompletionContentPart, ChatCompletionCreateParamsNonStreaming, ChatCompletionCreateParamsStreaming, ChatCompletionMessageParam, ResponseFormatJSONSchema } from "openai/resources";

import { InstrumentationEventType } from "../lib/instrumentation.js";
import { reasoningToSend } from "../lib/reasoning-loops.js";
import type { TokenUsage } from "../lib/token-counting/types.js";
import { toolParametersSchema } from '../lib/tool-schema.js';
import type { SegmentTokenHint } from "../types/tokenUsage.js";

import BaseLLMExecutor from "./BaseLLMExecutor.js";
import type { Message, MessageAttachments, MessageAudio, MessageImage, NormalMessage, ProviderReasoning, Response, Tool, ToolCall, ToolCallMessage, ToolMessage, StreamingChunk } from "./LLMExecutor.js";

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

/**
 * Endpoints that refused `stream_options` (an older OpenAI-compatible
 * server), by base URL, for the life of the process: each executor on one
 * would otherwise learn it from a failed request of its own.
 */
const noStreamUsage = new Set<string>();

/** Sent as the key when there is none: the SDK refuses to build a client without one. */
export const PLACEHOLDER_API_KEY = "no-key-provided";

export default class OpenAILLMExecutor extends BaseLLMExecutor {
    protected baseUrl: string;
    protected openai: OpenAI;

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
        this.setStreamStallTimeout(undefined);
        const headers = options?.headers;
        this.openai = new OpenAI({
            baseURL: this.baseUrl,
            apiKey: apiKey ?? process.env.OPENAI_API_KEY ?? PLACEHOLDER_API_KEY,
            // Retries happen in this executor (sendWithRetry), per request,
            // on the connection's policy and with instrumentation.
            maxRetries: 0,
            ...(headers && Object.keys(headers).length > 0 ? { defaultHeaders: headers } : {}),
        });
    }

    protected endpointUrl(): string {
        return this.baseUrl;
    }

    protected async performExecute(prompt: string, attachments?: MessageAttachments): Promise<Response> {
        this.checkForInterruption();
        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { prompt, streaming: false }, emitter: this.getName() });
        try {
            this.messages.push(this.userTurnMessage(prompt, attachments));
            const parsedResponse = await this.doExecPrompt(this.buildInput(this.prepareMessageHistory()));

            const providerUsageHint = this.extractSegmentTokenHint(parsedResponse.rawApiResponse);
            await this.updateUsageFromHistory(providerUsageHint || undefined);
            this.resetAbortController();

            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response: parsedResponse, streaming: false }, emitter: this.getName() });
            return parsedResponse;
        } catch (error) {
            const failure = this.asInterruptError(error);
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error: failure === error ? error : (failure as Error).message, streaming: false }, emitter: this.getName() });
            throw failure;
        }
    }

    protected async performExecuteStreaming(
        prompt: string,
        chunkHandler: (chunk: StreamingChunk) => void,
        attachments?: MessageAttachments,
    ): Promise<Response> {
        this.checkForInterruption();
        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { prompt, streaming: true }, emitter: this.getName() });
        try {
            this.messages.push(this.userTurnMessage(prompt, attachments));
            const response = await this.doExecPromptStreaming(this.buildInput(this.prepareMessageHistory()), chunkHandler);

            const providerUsageHint = this.extractSegmentTokenHint(response.rawApiResponse);
            await this.updateUsageFromHistory(providerUsageHint || undefined);
            this.resetAbortController();
            return response;
        } catch (error) {
            const failure = this.asInterruptError(error);
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error: failure === error ? error : (failure as Error).message, streaming: true }, emitter: this.getName() });
            throw failure;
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
        const params: ChatCompletionCreateParamsStreaming = {
            ...this.chatParams(input),
            stream: true,
            // The last chunk then carries the usage, which calibrates the
            // estimate the compaction trigger reads.
            ...(noStreamUsage.has(this.baseUrl) ? {} : { stream_options: { include_usage: true } }),
        };
        return await this.openai.chat.completions.create(params, { signal });
    }

    /**
     * Fold one streamed chunk into the turn. Returns what the chunk handler
     * is told, or null for a chunk with nothing to tell.
     */
    protected readStreamChunk(raw: unknown, turn: StreamedTurn): StreamingChunk | null {
        const chunk = raw as ChatCompletionChunk;
        if (chunk.usage) turn.raw = { usage: chunk.usage, model: chunk.model };
        const choice = chunk.choices?.[0];
        // The usage chunk has no choices.
        if (!choice) return null;
        const delta = choice.delta?.content ?? "";
        if (delta) turn.content += delta;
        turn.finishReason = choice.finish_reason ?? null;

        const reasoning_delta = (choice.delta as { reasoning_content?: string } | undefined)?.reasoning_content ?? "";
        if (reasoning_delta) {
            turn.thinking += reasoning_delta;
        }

        if (choice.delta?.tool_calls) {
            for (const toolCall of choice.delta.tool_calls) {
                const idx = typeof toolCall.index === "number" ? toolCall.index : 0;
                const fn = toolCall.function as { name?: unknown; arguments?: unknown } | undefined;
                if (!turn.toolCalls[idx]) {
                    turn.toolCalls[idx] = {
                        name: typeof fn?.name === "string" ? fn.name : "",
                        arguments: "",
                        id: typeof toolCall.id === "string" ? toolCall.id : undefined
                    };
                }
                // The id may come in a later piece than the name.
                if (typeof toolCall.id === "string") {
                    turn.toolCalls[idx].id = toolCall.id;
                }
                if (typeof fn?.arguments === "string") {
                    turn.toolCalls[idx].arguments += fn.arguments;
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
            throw new Error("No response received from LLM");
        }
        return await this.toResponse(response);
    }

    /** An endpoint that refuses `stream_options` is asked again without it, and never sent it again. */
    protected recoverFromRequestError(error: unknown): boolean {
        const err = error as { status?: number; param?: string | null; message?: string } | null;
        if (err?.status !== 400 && err?.status !== 422) return false;
        if (noStreamUsage.has(this.baseUrl)) return false;
        if (err.param !== 'stream_options' && !/stream_options|include_usage/i.test(String(err.message ?? ''))) return false;
        noStreamUsage.add(this.baseUrl);
        this.instrumentation?.emit({
            type: InstrumentationEventType.PromptExecutionError,
            data: `The endpoint refused 'stream_options' (${err.message ?? ''}); asking again without it.`,
            emitter: this.getName(),
        });
        return true;
    }

    protected async sendRequest(chunkHandler: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        return this.request(this.buildInput(this.prepareMessageHistory()), chunkHandler);
    }

    private request(input: unknown, chunkHandler: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        return chunkHandler ? this.streamReply(input, chunkHandler) : this.completeReply(input);
    }

    /**
     * One streamed completion under the stall watchdog, retried per request
     * (sendWithRetry): a retried attempt starts from fresh accumulators, and
     * nothing is committed to the history until the stream completes.
     */
    private async streamReply(convertedMessages: unknown, chunkHandler: (chunk: StreamingChunk) => void): Promise<Response> {
        this.validateStructuredOutputIfNeeded();
        let input = convertedMessages;
        const fresh = (): StreamedTurn => ({ content: "", thinking: "", finishReason: null, toolCalls: {} });
        let turn = fresh();
        const stream = this.resettableHandler(chunkHandler);
        let attempts = 0;

        await this.sendWithRetry(async (signal) => {
            if (attempts++ > 0) stream.reset();
            turn = fresh();
            await this.readStream(
                signal,
                (watched) => this.openStream(input, watched),
                (chunk) => {
                    const told = this.readStreamChunk(chunk, turn);
                    if (told) stream.handler(told);
                },
                () => ({ contentChars: turn.content.length, thinkingChars: turn.thinking.length, toolCallCount: Object.keys(turn.toolCalls).length }),
            );
        }, {
            label: 'Streaming request',
            afterCompaction: () => { input = this.buildInput(this.prepareMessageHistory()); },
        });

        const { content, thinking } = turn;
        let tool_calls: ToolCall[] | undefined = undefined;
        if (Object.keys(turn.toolCalls).length > 0) {
            tool_calls = Object.values(turn.toolCalls).map(({ id, name, arguments: argsStr }) => ({
                // Not the buffer index: it starts over every turn, so it would
                // collide with an earlier turn's call.
                id: this.ensureToolCallId(id),
                name,
                arguments: this.parseToolArguments(name, id, argsStr),
            }));
        }

        if (this.getAlternateToolProvider()) {
            [, tool_calls] = await this.getAlternateToolProvider()!.extractToolCalls(content, this.getTools());
        }

        return {
            content,
            thinking,
            tool_calls,
            ...(turn.raw !== undefined ? { rawApiResponse: turn.raw } : {}),
            ...(turn.providerReasoning ? { providerReasoning: turn.providerReasoning } : {}),
        };
    }

    async doExecPromptStreaming(convertedMessages: unknown, chunkHandler: (chunk: StreamingChunk) => void): Promise<Response> {
        const response = await this.nextReply(chunkHandler, (handler) => this.request(convertedMessages, handler));
        this.recordAssistantTurn(response);
        this.sampleRequestUsage(response.rawApiResponse);

        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response, streaming: true }, emitter: this.getName() });

        if (this.autoPerformTool && response.tool_calls) {
            return await this.handleToolCalls(response, chunkHandler);
        }
        return response;
    }

    private async completeReply(convertedMessages: unknown): Promise<Response> {
        this.validateStructuredOutputIfNeeded();
        let input = convertedMessages;
        return this.sendWithRetry((signal) => this.completeOnce(input, signal), {
            label: 'Request',
            afterCompaction: () => { input = this.buildInput(this.prepareMessageHistory()); },
        });
    }

    private async doExecPrompt(convertedMessages: unknown): Promise<Response> {
        const parsedResponse = await this.nextReply(null, (handler) => this.request(convertedMessages, handler));
        this.recordAssistantTurn(parsedResponse);
        this.sampleRequestUsage(parsedResponse.rawApiResponse);
        if (this.autoPerformTool && parsedResponse.tool_calls) {
            return await this.handleToolCalls(parsedResponse, null);
        }
        return parsedResponse;
    }

    /** Pair one request's reported prompt size with its estimate; the usage badge is updated once per turn. */
    private sampleRequestUsage(raw: unknown): void {
        if (!this.tokenTrackingEnabled) return;
        const usage = this.extractTokenUsage(raw);
        if (usage) this.recordCalibrationSampleFromUsage(usage);
    }

    private async handleToolCalls(parsedResponse: Response, chunkHandler: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        return this.runToolRound(parsedResponse, () => {
            const input = this.buildInput(this.prepareMessageHistory());
            return chunkHandler
                ? this.doExecPromptStreaming(input, chunkHandler)
                : this.doExecPrompt(input);
        });
    }

    toOpenAITool(t: Tool): OpenAI.ChatCompletionTool {
        return {
            type: "function",
            function: {
                name: t.name,
                description: t.description,
                parameters: toolParametersSchema(t) as unknown as OpenAI.FunctionParameters,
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

    /**
     * The text a user message carrying a tool's images opens with: some
     * OpenAI-compatible servers (llama.cpp's multimodal path) refuse, or
     * crash on, an image-only content array.
     */
    protected toolImagesLeadText(count: number): string {
        return count > 1
            ? `Here are ${count} images returned by the previous tool call. Analyse them.`
            : 'Here is the image returned by the previous tool call. Analyse it.';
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
            const parts: ChatCompletionContentPart[] = [
                { type: "text", text: this.toolImagesLeadText(pendingToolImages.length) },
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
        // The SDK hands back the body as text when the server did not answer with JSON (a proxy's error page).
        if (typeof response === 'string') {
            try {
                response = JSON.parse(response);
            } catch {
                throw new Error(`The provider answered with text that is not a JSON completion: ${String(response).slice(0, 200)}`);
            }
        }

        // No choices is an empty reply: the empty-response retry applies, and
        // nothing is recorded as something the model said. The response and
        // conversation are not logged: either can carry credentials or user content.
        const choices = response.choices;
        if (!choices || typeof choices.length !== 'number' || choices.length === 0) {
            console.warn("OpenAI API returned no choices in the response.");
            return { content: '', rawApiResponse: response };
        }

        const message = choices[0].message as typeof choices[0]['message'] & { reasoning_content?: string };
        const content = message.content ?? '';
        let tool_calls: ToolCall[] | undefined = message.tool_calls?.map((toolCall) => {
            const fn = (toolCall as { function?: { name?: string; arguments?: unknown } }).function;
            const name = fn?.name ?? '';
            return {
                // A missing id would collide across turns.
                id: this.ensureToolCallId(toolCall.id),
                name,
                arguments: this.parseToolArguments(name, toolCall.id, fn?.arguments),
            };
        });
        if (this.getAlternateToolProvider()) {
            [, tool_calls] = await this.getAlternateToolProvider()!.extractToolCalls(content, this.getTools());
        }
        return {
            content,
            thinking: message.reasoning_content || undefined,
            tool_calls,
            // The usage it carries calibrates the compaction trigger's estimate.
            rawApiResponse: response,
        };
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

    protected async oneShot(system: string, user: string, maxTokens: number, signal?: AbortSignal): Promise<string | undefined> {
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
}
