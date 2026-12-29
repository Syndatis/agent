import Anthropic from '@anthropic-ai/sdk';

import { InstrumentationEventType } from '../lib/instrumentation.js';
import type { TokenUsage } from "../lib/token-counting/types.js";
import { toolParametersSchema } from '../lib/tool-schema.js';

import BaseLLMExecutor from "./BaseLLMExecutor.js";
import type { Message, MessageAttachments, NormalMessage, Response, Tool, ToolCall, ToolCallMessage, ToolMessage, StreamingChunk } from "./LLMExecutor.js";

/**
 * Normalise a user-entered Anthropic base URL into the form the SDK
 * expects. The Anthropic SDK ALWAYS appends a `/v1/...` path to its
 * `baseURL` (e.g. `/v1/messages` for inference, `/v1/models` for model
 * listing). So the configured base must be the ORIGIN, WITHOUT a trailing
 * `/v1` — otherwise every request doubles up to `/v1/v1/messages` and
 * fails. Users routinely enter the base either way (the OpenAI-compatible
 * convention is to include `/v1`), so we accept both forms and strip a
 * trailing `/v1` (and any trailing slashes). Used by BOTH the executor
 * (inference) and ModelService (listing) so the two never diverge — the
 * whole point of having one helper.
 *
 * Examples (all → `https://host`):
 *   https://host            https://host/
 *   https://host/v1         https://host/v1/
 * A nested base is preserved: `https://host/proxy/v1` → `https://host/proxy`.
 * Empty / whitespace → undefined (SDK default https://api.anthropic.com).
 */
export function normalizeAnthropicBaseUrl(baseUrl?: string): string | undefined {
    const trimmed = baseUrl?.trim();
    if (!trimmed) return undefined;
    return trimmed.replace(/\/+$/, '').replace(/\/v1$/i, '') || undefined;
}

/** One streamed reply as it comes in. */
interface AnthropicTurn {
    content: string;
    thinking: string;
    thinkingSignature?: string;
    toolCalls?: ToolCall[];
    inputTokens?: number;
    outputTokens?: number;
    /**
     * Anthropic streams a tool call's arguments in pieces: the
     * `content_block_start` of a tool_use block carries an empty input, the
     * real arguments arrive as `input_json_delta` fragments, finished at
     * `content_block_stop`. Keyed by the stream event's `index`.
     */
    toolInput: Map<number, { toolCall: ToolCall; json: string; done: boolean }>;
}

export default class AnthropicLLMExecutor extends BaseLLMExecutor {
    protected anthropicClient: Anthropic;
    private readonly baseUrl: string | undefined;

    /**
     * @param apiKey  Anthropic API key (falls back to ANTHROPIC_API_KEY).
     * @param baseUrl Optional custom endpoint. Lets the executor talk to an
     *                Anthropic-compatible proxy / gateway / self-hosted server
     *                instead of api.anthropic.com. The SDK appends the usual
     *                `/v1/...` path, so pass the origin (e.g.
     *                "https://my-proxy.example.com"). Omitted/blank → the
     *                SDK default (https://api.anthropic.com).
     * @param options.headers See OpenAILLMExecutor's constructor.
     *
     * apiKey comes first (unlike OpenAILLMExecutor's baseUrl-first
     * signature) so `new AnthropicLLMExecutor(apiKey)` keeps working.
     */
    constructor(apiKey?: string, baseUrl?: string, options?: { headers?: Record<string, string> }) {
        super();
        // Normalised so inference uses the same base the SDK expects as
        // model listing does (both append `/v1/...`).
        this.baseUrl = normalizeAnthropicBaseUrl(baseUrl);
        const headers = options?.headers;
        this.anthropicClient = new Anthropic({
            apiKey: apiKey ?? process.env.ANTHROPIC_API_KEY ?? "no-key-provided",
            // Retries happen here (sendWithRetry), per request, on the
            // connection's policy; the SDK's own would stack on top.
            maxRetries: 0,
            ...(this.baseUrl ? { baseURL: this.baseUrl } : {}),
            ...(headers && Object.keys(headers).length > 0 ? { defaultHeaders: headers } : {}),
        });
        this.setStreamStallTimeout(undefined);
    }

    protected endpointUrl(): string {
        return this.baseUrl ?? 'https://api.anthropic.com';
    }

    protected async performExecute(prompt: string, attachments?: MessageAttachments): Promise<Response> {
        // Always stream: the SDK refuses a non-streaming request whose
        // max_tokens implies a worst case over ten minutes ("Streaming is
        // required for operations that may take longer than 10 minutes"),
        // which the default max_tokens does. The deltas are discarded.
        return this.performExecuteStreaming(prompt, () => { /* discard deltas */ }, attachments);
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
            const response = await this.streamRequest(chunkHandler);
            if (!this.getCurrentTokenUsage()) {
                await this.updateTokenUsageFromMessages(this.prepareMessageHistory());
            }
            this.resetAbortController();
            return response;
        } catch (error) {
            const failure = this.asInterruptError(error);
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error: failure === error ? error : (failure as Error).message, streaming: true }, emitter: this.getName() });
            throw failure;
        }
    }

    private reasoningOptions(): Pick<Anthropic.MessageCreateParams, 'output_config' | 'thinking'> {
        return this.params?.reasoning_effort
            ? { output_config: { effort: this.params.reasoning_effort as Anthropic.OutputConfig['effort'] }, thinking: { type: 'adaptive' } }
            : {};
    }

    /** The request for the history as it is now (a compaction may have changed it). */
    private requestConfig(): Anthropic.MessageCreateParamsStreaming {
        const toolsToUse = this.getTools();
        const useStandardTools = toolsToUse.length > 0 && !this.getAlternateToolProvider();
        const system = this.getSystemPrompt();
        return {
            model: this.params?.model ?? "claude-3-5-sonnet-20241022",
            // 64000 by default, not the SDK-era 4096, which cuts a large
            // tool-call argument (a big fs_write) off mid-stream. A
            // connection's `maxCompletionTokens` overrides it.
            max_tokens: this.params?.max_completion_tokens ?? 64000,
            ...this.reasoningOptions(),
            ...(system ? { system } : {}),
            messages: this.convertMessagesToAnthropicFormat(this.prepareMessageHistory()),
            ...(useStandardTools ? { tools: toolsToUse.map(t => this.toAnthropicTool(t)) } : {}),
            stream: true,
        };
    }

    /** Fold one stream event into the turn, passing text and reasoning on as they arrive. */
    private readEvent(event: Anthropic.RawMessageStreamEvent, turn: AnthropicTurn, chunkHandler: (chunk: StreamingChunk) => void): void {
        let delta = "";
        let reasoning_delta = "";
        let finishReason: string | null = null;
        const index = (event as { index?: number }).index;

        switch (event.type) {
            case 'message_start': {
                // Prompt usage comes here, completion usage on message_delta.
                const value = event.message?.usage?.input_tokens;
                if (typeof value === 'number') turn.inputTokens = value;
                break;
            }
            case 'message_delta': {
                const value = event.usage?.output_tokens;
                if (typeof value === 'number') turn.outputTokens = value;
                if (event.delta?.stop_reason) finishReason = event.delta.stop_reason;
                break;
            }
            case 'content_block_start':
                if (event.content_block?.type === 'tool_use') {
                    const toolUse = event.content_block;
                    const startInput = toolUse.input as Record<string, unknown> | undefined;
                    const toolCall: ToolCall = {
                        id: this.ensureToolCallId(toolUse.id),
                        name: toolUse.name,
                        arguments: startInput && Object.keys(startInput).length > 0 ? startInput : {},
                    };
                    (turn.toolCalls ??= []).push(toolCall);
                    if (typeof index === 'number') turn.toolInput.set(index, { toolCall, json: '', done: false });
                }
                break;
            case 'content_block_delta': {
                const d = event.delta as { type?: string; text?: unknown; thinking?: unknown; signature?: unknown; partial_json?: unknown };
                if (d?.type === 'text_delta' && typeof d.text === 'string') {
                    delta = d.text;
                    turn.content += delta;
                } else if (d?.type === 'thinking_delta' && typeof d.thinking === 'string') {
                    // Extended thinking: the trace streams beside the text,
                    // and its signature (sent last) must go back with it.
                    turn.thinking += d.thinking;
                    reasoning_delta = d.thinking;
                } else if (d?.type === 'signature_delta' && typeof d.signature === 'string') {
                    turn.thinkingSignature = d.signature;
                } else if (d?.type === 'input_json_delta' && typeof d.partial_json === 'string') {
                    const buf = typeof index === 'number' ? turn.toolInput.get(index) : undefined;
                    if (buf) buf.json += d.partial_json;
                }
                break;
            }
            case 'content_block_stop': {
                const buf = typeof index === 'number' ? turn.toolInput.get(index) : undefined;
                if (buf) this.finishToolInput(buf);
                break;
            }
            default:
                break;
        }
        chunkHandler({ delta, reasoning_delta, finishReason });
    }

    /** A tool call's streamed arguments, parsed once (a proxy may leave out the stop event). */
    private finishToolInput(buf: { toolCall: ToolCall; json: string; done: boolean }): void {
        if (buf.done) return;
        buf.done = true;
        if (buf.json.trim()) buf.toolCall.arguments = this.parseToolArguments(buf.toolCall.name, buf.toolCall.id, buf.json);
    }

    /**
     * One streamed request under the watchdog, retried per request
     * (sendWithRetry). A retried attempt starts from a fresh turn; nothing is
     * recorded until a stream completes. Always streamed (see performExecute).
     */
    protected async sendRequest(onChunk: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        const chunkHandler = onChunk ?? (() => { /* discard deltas */ });
        const fresh = (): AnthropicTurn => ({ content: '', thinking: '', toolInput: new Map() });
        let turn = fresh();
        const stream = this.resettableHandler(chunkHandler);
        let attempts = 0;
        await this.sendWithRetry(async (signal) => {
            if (attempts++ > 0) stream.reset();
            turn = fresh();
            await this.readStream(
                signal,
                (watched) => this.anthropicClient.messages.create(this.requestConfig(), { signal: watched }),
                (event) => this.readEvent(event, turn, stream.handler),
                () => ({ contentChars: turn.content.length, thinkingChars: turn.thinking.length, toolCallCount: turn.toolCalls?.length ?? 0 }),
            );
        }, { label: 'Anthropic request' });

        for (const buf of turn.toolInput.values()) this.finishToolInput(buf);

        return {
            content: turn.content,
            thinking: turn.thinking,
            thinkingSignature: turn.thinkingSignature,
            tool_calls: turn.toolCalls,
            ...(turn.inputTokens !== undefined || turn.outputTokens !== undefined
                ? { rawApiResponse: { usage: { input_tokens: turn.inputTokens ?? 0, output_tokens: turn.outputTokens ?? 0 } } }
                : {}),
        };
    }

    /** The next reply, recorded, then its tool round. */
    private async streamRequest(chunkHandler: (chunk: StreamingChunk) => void): Promise<Response> {
        const response = await this.nextReply(chunkHandler);
        this.recordAssistantTurn(response);
        // Per request, so the sample pairs this request's usage with its own estimate.
        await this.updateTokenUsageFromApiResponse(response.rawApiResponse);

        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response, streaming: true }, emitter: this.getName() });

        if (this.autoPerformTool && response.tool_calls) {
            return this.runToolRound(response, () => this.streamRequest(chunkHandler));
        }
        return response;
    }

    toAnthropicTool(t: Tool): Anthropic.Tool {
        return {
            name: t.name,
            description: t.description,
            input_schema: toolParametersSchema(t) as unknown as Anthropic.Tool['input_schema'],
        };
    }

    private convertMessagesToAnthropicFormat(messages: Message[]): Anthropic.MessageParam[] {
        const contents: Anthropic.MessageParam[] = [];

        for (const message of messages) {
            switch (message.role) {
                case "system":
                    // System messages are handled separately in Anthropic
                    break;
                case "user": {
                    const userBlocks: Anthropic.ContentBlockParam[] = [{ type: "text", text: message.content }];
                    for (const img of (message as NormalMessage).images ?? []) {
                        userBlocks.push({ type: "image", source: { type: "base64", media_type: img.mimeType as Anthropic.Base64ImageSource["media_type"], data: img.data } });
                    }
                    contents.push({ role: "user", content: userBlocks });
                    break;
                }
                case "assistant":
                    const assistantContent: Anthropic.ContentBlockParam[] = [];

                    // Extended-thinking round-trip: only emit if we captured
                    // both the thinking text *and* the signature on the
                    // original response. Anthropic verifies the signature
                    // and rejects unsigned thinking blocks. Skipping when
                    // the signature is absent keeps non-thinking flows safe.
                    {
                        const thinking = (message as NormalMessage | ToolCallMessage).thinking;
                        const sig = (message as NormalMessage | ToolCallMessage).thinkingSignature;
                        if (thinking && sig) {
                            assistantContent.push({ type: "thinking", thinking, signature: sig } as any);
                        }
                    }

                    if ((message as NormalMessage).content) {
                        assistantContent.push({ type: "text", text: (message as NormalMessage).content });
                    }

                    if ((message as ToolCallMessage).tool_calls) {
                        for (const toolCall of (message as ToolCallMessage).tool_calls) {
                            assistantContent.push({
                                type: "tool_use",
                                id: toolCall.id || `call_${Math.random().toString(36).substr(2, 9)}`,
                                name: toolCall.name,
                                input: toolCall.arguments || {}
                            });
                        }
                    }

                    contents.push({
                        role: "assistant",
                        content: assistantContent
                    });
                    break;
                case "tool":
                    // Tool responses are added to the user's message in Anthropic
                    const toolMessage = message as ToolMessage;
                    const lastUserMessage = contents[contents.length - 1];
                    // Anthropic tool_result blocks accept image content inline,
                    // so a screenshot returned by a tool rides along with the
                    // result text in the same user turn (no role-alternation
                    // break).
                    const toolResultContent: Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam> = [
                        { type: "text", text: toolMessage.content },
                    ];
                    for (const img of toolMessage.images ?? []) {
                        toolResultContent.push({ type: "image", source: { type: "base64", media_type: img.mimeType as Anthropic.Base64ImageSource["media_type"], data: img.data } });
                    }
                    const toolResult: Anthropic.ToolResultBlockParam = {
                        type: "tool_result",
                        tool_use_id: toolMessage.tool_call_id,
                        content: toolResultContent
                    };

                    if (lastUserMessage && lastUserMessage.role === "user") {
                        // Add to existing user message content
                        if (Array.isArray(lastUserMessage.content)) {
                            lastUserMessage.content.push(toolResult);
                        } else {
                            // Convert string content to array and add tool result
                            lastUserMessage.content = [
                                { type: "text", text: lastUserMessage.content },
                                toolResult
                            ];
                        }
                    } else {
                        // If no user message exists, create one
                        contents.push({
                            role: "user",
                            content: [toolResult]
                        });
                    }
                    break;
                default:
                    throw new Error(`Unknown role: ${message.role}`);
            }
        }
        return contents;
    }

    // Token counting implementation for Anthropic
    protected extractTokenUsage(apiResponse: unknown): TokenUsage | null {
        try {
            const response = apiResponse as any;
            const usage = response?.usage;
            
            if (usage) {
                return {
                    inputTokens: usage.input_tokens || 0,
                    outputTokens: usage.output_tokens || 0,
                    totalTokens: (usage.input_tokens || 0) + (usage.output_tokens || 0),
                    timestamp: new Date(),
                    model: this.getModel() || undefined
                };
            }
            return null;
        } catch (error) {
            console.warn('Failed to extract token usage from Anthropic response:', error);
            return null;
        }
    }

    protected async oneShot(system: string, user: string, maxTokens: number, signal?: AbortSignal): Promise<string | undefined> {
        const response = await this.anthropicClient.messages.create({
            model: this.params?.model ?? 'claude-3-5-sonnet-20241022',
            max_tokens: maxTokens,
            system,
            messages: [
                { role: 'user', content: user },
            ],
        }, signal ? { signal } : undefined);
        return response.content
            .filter((block: any) => block.type === 'text' && typeof block.text === 'string')
            .map((block: any) => block.text as string)
            .join('\n');
    }
}
