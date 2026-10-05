import Anthropic from '@anthropic-ai/sdk';

import { InstrumentationEventType } from '../lib/instrumentation.js';
import type { TokenUsage } from "../lib/token-counting/types.js";

import BaseLLMExecutor, { COMPACTION_SYSTEM_PROMPT, COMPACTION_USER_PROMPT_PREFIX } from "./BaseLLMExecutor.js";
import type { Message, MessageAttachments, NormalMessage, Response, Tool, ToolCall, ToolCallMessage, ToolExecutionResult, ToolMessage, StreamingChunk } from "./LLMExecutor.js";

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

export default class AnthropicLLMExecutor extends BaseLLMExecutor {
    protected anthropicClient: Anthropic;
    protected disallowEmptyContent: boolean = false;

    /**
     * @param apiKey  Anthropic API key (falls back to ANTHROPIC_API_KEY).
     * @param baseUrl Optional custom endpoint. Lets the executor talk to an
     *                Anthropic-compatible proxy / gateway / self-hosted server
     *                instead of api.anthropic.com. The SDK appends the usual
     *                `/v1/...` path, so pass the origin (e.g.
     *                "https://my-proxy.example.com"). Omitted/blank → the
     *                SDK default (https://api.anthropic.com).
     *
     * Note: apiKey is intentionally first (unlike OpenAILLMExecutor's
     * baseUrl-first signature) to stay backward-compatible with existing
     * `new AnthropicLLMExecutor(apiKey)` call sites.
     */
    /** @param options.headers See OpenAILLMExecutor's constructor. */
    constructor(apiKey?: string, baseUrl?: string, options?: { headers?: Record<string, string> }) {
        super();
        // Normalise so inference uses the SAME base the SDK expects as
        // model-listing does (both append `/v1/...`); see
        // normalizeAnthropicBaseUrl.
        const normalizedBaseUrl = normalizeAnthropicBaseUrl(baseUrl);
        const headers = options?.headers;
        this.anthropicClient = new Anthropic({
            apiKey: apiKey ?? process.env.ANTHROPIC_API_KEY ?? "no-key-provided",
            ...(normalizedBaseUrl ? { baseURL: normalizedBaseUrl } : {}),
            ...(headers && Object.keys(headers).length > 0 ? { defaultHeaders: headers } : {}),
        });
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
        // Stream by default. Anthropic's SDK REJECTS non-streaming requests
        // whose max_tokens implies a >10-minute worst case ("Streaming is
        // required for operations that may take longer than 10 minutes"),
        // which is common at the executor's default max_completion_tokens.
        // Rather than force every caller to wire a chunk handler, we always
        // drive the streaming API internally and discard the deltas when the
        // caller only wants the final Response. Callers that DO want live
        // tokens call executeStreaming directly with their own handler.
        return this.performExecuteStreaming(prompt, () => { /* discard deltas */ }, attachments);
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

            const convertedMessages = this.convertMessagesToAnthropicFormat(messagesToSend);
            const response = await this.doExecPromptStreaming(convertedMessages, chunkHandler);

            // Token usage tracking for streaming (Anthropic stream exposes usage summary events)
            await this.updateTokenUsageFromApiResponse((response as any).rawApiResponse ?? (response as any));
            if (!this.getCurrentTokenUsage()) {
                await this.updateTokenUsageFromMessages(messagesToSend);
            }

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

    private reasoningOptions(): Pick<Anthropic.MessageCreateParams, 'output_config' | 'thinking'> {
        return this.params?.reasoning_effort
            ? { output_config: { effort: this.params.reasoning_effort as Anthropic.OutputConfig['effort'] }, thinking: { type: 'adaptive' } }
            : {};
    }

    private async doExecPromptStreaming(
         convertedMessages: Anthropic.MessageParam[],
         chunkHandler: (chunk: StreamingChunk) => void
     ): Promise<Response> {
         const toolsToUse = this.getTools();
         const useStandardTools = toolsToUse.length > 0 && !this.getAlternateToolProvider();

         const config: Anthropic.MessageCreateParams = {
             model: this.params?.model ?? "claude-3-5-sonnet-20241022",
             // Default to 64000 (parity with Mistral/OpenAI), NOT the
             // SDK-era 4096: a 4096-token output ceiling truncates any
             // large tool-call argument mid-stream (e.g. a big fs_write
             // payload) → unterminated JSON → the call loops forever.
             // Override per-connection via `maxCompletionTokens`.
             max_tokens: this.params?.max_completion_tokens ?? 64000,
             ...this.reasoningOptions(),
             messages: convertedMessages,
             ...(useStandardTools ? { tools: toolsToUse.map(t => this.toAnthropicTool(t)) } : {}),
         };

        const stream = await this.anthropicClient.messages.create({
            ...config,
            stream: true,
        });

        let content = "";
        let finishReason: string | null = null;
        let tool_calls: ToolCall[] | undefined = undefined;
        let thinking = "";
        let thinkingSignature: string | undefined;
        let streamInputTokens: number | undefined;
        let streamOutputTokens: number | undefined;

        // Anthropic streams tool-call arguments INCREMENTALLY: the
        // `content_block_start` for a tool_use block carries an empty input
        // `{}`; the real arguments then arrive as a sequence of
        // `content_block_delta` events of type `input_json_delta`, each with a
        // `partial_json` string fragment, finalised at `content_block_stop`.
        // We must accumulate those fragments per content-block index and
        // JSON.parse them — without this every streamed tool call ended up
        // with empty arguments (e.g. browser_navigate called with no `url`,
        // looping on "Invalid arguments"). Keyed by the stream event `index`.
        const toolInputByIndex: Map<number, { toolCall: ToolCall; json: string }> = new Map();

        for await (const messageStreamEvent of stream) {
            // Check for interruption during streaming
            this.checkForInterruption();

            let delta = "";
            let reasoning_delta = "";
            let newFinishReason: string | null = null;
            let newToolCall: ToolCall | null = null;

            // Anthropic reports prompt usage on message_start and cumulative
            // completion usage on message_delta. Preserve both on the final
            // response so the shared token-accounting path can consume them.
            const streamEvent = messageStreamEvent as any;
            if (messageStreamEvent.type === 'message_start') {
                const value = streamEvent.message?.usage?.input_tokens;
                if (typeof value === 'number') streamInputTokens = value;
            } else if (messageStreamEvent.type === 'message_delta') {
                const value = streamEvent.usage?.output_tokens;
                if (typeof value === 'number') streamOutputTokens = value;
            }

            // Handle different event types
            if (messageStreamEvent.type === 'content_block_delta' && messageStreamEvent.delta?.type === 'text_delta') {
                delta = messageStreamEvent.delta.text;
                if (delta) content += delta;
            }

            // Extended-thinking: SSE sends thinking_delta events with the
            // reasoning text and a final signature_delta with the signature
            // we must echo back on the next request. Forward thinking_delta
            // through the chunk handler as reasoning_delta so consumers can
            // stream the trace alongside content tokens.
            if (messageStreamEvent.type === 'content_block_delta') {
                const d: any = messageStreamEvent.delta;
                if (d?.type === 'thinking_delta' && typeof d.thinking === 'string') {
                    thinking += d.thinking;
                    reasoning_delta = d.thinking;
                } else if (d?.type === 'signature_delta' && typeof d.signature === 'string') {
                    thinkingSignature = d.signature;
                } else if (d?.type === 'input_json_delta' && typeof d.partial_json === 'string') {
                    // Accumulate streamed tool-call argument JSON for the
                    // content block at this index (see toolInputByIndex above).
                    const idx = (messageStreamEvent as { index?: number }).index;
                    const buf = typeof idx === 'number' ? toolInputByIndex.get(idx) : undefined;
                    if (buf) buf.json += d.partial_json;
                }
            }

            // Extract finish reason
            if (messageStreamEvent.type === 'message_delta' && messageStreamEvent.delta?.stop_reason) {
                newFinishReason = messageStreamEvent.delta.stop_reason;
                finishReason = newFinishReason;
            }

            // Handle tool calls
            if (messageStreamEvent.type === 'content_block_start' && messageStreamEvent.content_block?.type === 'tool_use') {
                const toolUse = messageStreamEvent.content_block;
                if (!tool_calls) tool_calls = [];
                // input is `{}` at content_block_start; the real arguments
                // stream in via input_json_delta and are finalised below.
                const startInput = toolUse.input as Record<string, unknown> | undefined;
                newToolCall = {
                    id: this.ensureToolCallId(toolUse.id),
                    name: toolUse.name,
                    arguments: startInput && Object.keys(startInput).length > 0 ? startInput : {},
                };
                tool_calls.push(newToolCall);
                const idx = (messageStreamEvent as { index?: number }).index;
                if (typeof idx === 'number') toolInputByIndex.set(idx, { toolCall: newToolCall, json: '' });
            }

            // Finalise a tool_use block's accumulated argument JSON.
            if (messageStreamEvent.type === 'content_block_stop') {
                const idx = (messageStreamEvent as { index?: number }).index;
                const buf = typeof idx === 'number' ? toolInputByIndex.get(idx) : undefined;
                if (buf && buf.json.trim()) {
                    try {
                        buf.toolCall.arguments = JSON.parse(buf.json) as Record<string, unknown>;
                    } catch (e) {
                        this.instrumentation?.emit({
                            type: InstrumentationEventType.PromptExecutionError,
                            data: { error: `Failed to parse streamed tool input for ${buf.toolCall.name}: ${e instanceof Error ? e.message : String(e)}`, partial_json: buf.json },
                            emitter: this.getName(),
                        });
                    }
                }
            }

            chunkHandler({ delta, reasoning_delta, finishReason });
        }

        // Safety net: parse any tool input buffers not finalised by a
        // content_block_stop (proxies that reorder or omit the stop event).
        for (const buf of toolInputByIndex.values()) {
            const argsEmpty = !buf.toolCall.arguments || Object.keys(buf.toolCall.arguments).length === 0;
            if (argsEmpty && buf.json.trim()) {
                try {
                    buf.toolCall.arguments = JSON.parse(buf.json) as Record<string, unknown>;
                } catch {
                    // Leave as {} — already reported above if a stop fired.
                }
            }
        }

        // Extract thinking if present
        if (content) {
            const extracted = this.potentiallyExtractThinking(content);
            content = extracted.content;
            thinking = extracted.thinking ?? thinking;
        }

        const responseObj: Response & { rawApiResponse?: unknown } = {
            content,
            thinking,
            thinkingSignature,
            tool_calls,
        };
        if (streamInputTokens !== undefined || streamOutputTokens !== undefined) {
            responseObj.rawApiResponse = {
                usage: {
                    input_tokens: streamInputTokens ?? 0,
                    output_tokens: streamOutputTokens ?? 0,
                },
            };
        }

        if (tool_calls && tool_calls.length > 0 && !this.getAlternateToolProvider()) {
            if (this.disallowEmptyContent) {
                this.messages.push({ role: "assistant", tool_calls, content, thinking: thinking ?? undefined, thinkingSignature });
            } else {
                this.messages.push({ role: "assistant", tool_calls, content: content || undefined, thinking: thinking ?? undefined, thinkingSignature });
            }
        } else {
            this.messages.push({ role: "assistant", content, thinking: thinking ?? undefined, thinkingSignature });
        }

        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response: responseObj, streaming: true }, emitter: this.getName() });

        if (this.autoPerformTool && tool_calls) {
            return await this.handleToolCalls(responseObj, chunkHandler);
        }
        return responseObj;
    }

    private async doExecPrompt(convertedMessages: Anthropic.MessageParam[]) {
         const toolsToUse = this.getTools();
         const useStandardTools = toolsToUse.length > 0 && !this.getAlternateToolProvider();

         const config: Anthropic.MessageCreateParams = {
             model: this.params?.model ?? "claude-3-5-sonnet-20241022",
             // 64000 default — see doExecPromptStreaming for why 4096 is unsafe.
             max_tokens: this.params?.max_completion_tokens ?? 64000,
             ...this.reasoningOptions(),
             messages: convertedMessages,
             ...(useStandardTools ? { tools: toolsToUse.map(t => this.toAnthropicTool(t)) } : {}),
         };

        const response = await this.anthropicClient.messages.create(config);
        const parsedResponse = await this.toResponse(response);

        // Ensure token usage is captured from non-streaming Anthropic responses
        await this.updateTokenUsageFromApiResponse(response as any);
        if (!this.getCurrentTokenUsage()) {
            await this.updateTokenUsageFromMessages(this.prepareMessageHistory());
        }

        if (parsedResponse.tool_calls && parsedResponse.tool_calls.length > 0 && !this.getAlternateToolProvider()) {
            if (this.disallowEmptyContent) {
                this.messages.push({ role: "assistant", tool_calls: parsedResponse.tool_calls, content: parsedResponse.content, thinking: parsedResponse.thinking, thinkingSignature: parsedResponse.thinkingSignature });
            } else {
                this.messages.push({ role: "assistant", tool_calls: parsedResponse.tool_calls, content: parsedResponse.content || undefined, thinking: parsedResponse.thinking, thinkingSignature: parsedResponse.thinkingSignature });
            }
        } else {
            this.messages.push({ role: "assistant", content: parsedResponse.content, thinking: parsedResponse.thinking, thinkingSignature: parsedResponse.thinkingSignature });
        }

        if (this.autoPerformTool && parsedResponse.tool_calls) {
            return await this.handleToolCalls(parsedResponse, null);
        }
        return parsedResponse;
    }

    private async handleToolCalls(parsedResponse: Response, chunkHandler: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        if (!parsedResponse.tool_calls || parsedResponse.tool_calls.length === 0) return parsedResponse;
        const limited = this.beginAutoToolRound(parsedResponse.tool_calls);
        if (limited) return limited;

        // Anthropic's contract: every `tool_use` block in an assistant
        // turn must be answered by a matching `tool_result` block in
        // the next user turn before any further assistant message can
        // be issued. Drain all tool_calls into tool messages first,
        // then issue a single follow-up completion. The previous
        // per-call recursion broke whenever a model emitted parallel
        // tool calls.
        const recordToolMessage = (toolCallId: string | undefined, result: string | ToolExecutionResult) => {
            const content = this.toolResultText(result);
            const images = this.toolResultImages(result);
            this.messages.push(
                images
                    ? { role: 'tool', content, tool_call_id: toolCallId ?? '', images }
                    : { role: 'tool', content, tool_call_id: toolCallId ?? '' },
            );
        };

        if (this.isInterrupted) {
            for (const toolCall of parsedResponse.tool_calls) {
                this.instrumentation?.emit({
                    type: InstrumentationEventType.ToolUseFiltered,
                    data: { toolCall, agentName: this.getName(), reason: this.interruptReason },
                });
                recordToolMessage(toolCall.id, `[INTERRUPTED] ${this.interruptReason ?? 'Execution interrupted by user'}`);
            }
            return {
                content: this.interruptReason || 'Execution interrupted by user',
                thinking: undefined,
                tool_calls: undefined,
            };
        }

        let filterInterrupted = false;
        let interruptionReason: string | null = null;

        for (const toolCall of parsedResponse.tool_calls) {
            try {
                const allowToolUse = this.toolUseFilter(toolCall);
                if (allowToolUse.allowUse !== true) {
                    this.instrumentation?.emit({
                        type: InstrumentationEventType.ToolUseFiltered,
                        data: { toolCall, agentName: this.getName(), reason: allowToolUse.response || 'Tool use filtered' },
                    });
                    if (allowToolUse.response === undefined) {
                        filterInterrupted = true;
                        interruptionReason = this.interruptReason ?? interruptionReason;
                        recordToolMessage(toolCall.id, `[INTERRUPTED] ${this.interruptReason ?? 'Execution interrupted by user'}`);
                    } else {
                        recordToolMessage(toolCall.id, `[FILTERED] ${allowToolUse.response}`);
                    }
                    continue;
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
                recordToolMessage(toolCall.id, toolResp);
            } catch (error) {
                this.instrumentation?.emit({
                    type: InstrumentationEventType.PromptExecutionError,
                    data: { toolCall, agentName: this.getName(), error: error instanceof Error ? error.message : String(error) },
                });
                const errorMsg = error instanceof Error ? error.message : String(error);
                recordToolMessage(toolCall.id, `[TOOL_ERROR] ${toolCall.name}: ${errorMsg}`);
            }
        }

        if (filterInterrupted) {
            return {
                content: interruptionReason || this.interruptReason || 'Execution interrupted by user',
                thinking: undefined,
                tool_calls: undefined,
            };
        }

        // A tool that ends the turn (a workflow transition, a terminator)
        // hands control back to the caller instead of a follow-up completion.
        const endedBy = this.consumeTurnEnd();
        if (endedBy) return this.turnEndedResponse(parsedResponse, endedBy);

        const messagesToSend = this.prepareMessageHistory();
        const convertedMessages = this.convertMessagesToAnthropicFormat(messagesToSend);
        return chunkHandler
            ? await this.doExecPromptStreaming(convertedMessages, chunkHandler)
            : await this.doExecPrompt(convertedMessages);
    }

    toAnthropicTool(t: Tool): Anthropic.Tool {
        return {
            name: t.name,
            description: t.description,
            input_schema: {
                type: "object",
                properties: t.parameters.reduce((acc, param) => {
                    acc[param.name] = {
                        type: param.type,
                        description: param.description,
                    };
                    return acc;
                }, {} as any),
                required: t.parameters.filter(p => p.required).map(p => p.name)
            },
        };
    }

    async registerToolResponse(tool_call_id: string, toolResponse: string): Promise<Response> {
        // Check for interruption before starting
        this.checkInterruptionAtStart();
        
        // Ensure emitInstrumentationEvent is called before the try block
        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { tool_call_id, toolResponse }, emitter: this.getName() });
        try {
            this.messages.push({ role: "tool", content: toolResponse, tool_call_id });
            const messagesToSend: Message[] = this.prepareMessageHistory();

            const response = await this.anthropicClient.messages.create({
                model: this.params?.model ?? "claude-3-5-sonnet-20241022",
                // 64000 default — see doExecPromptStreaming for why 4096 is unsafe.
                max_tokens: this.params?.max_completion_tokens ?? 64000,
             ...this.reasoningOptions(),
                messages: this.convertMessagesToAnthropicFormat(messagesToSend),
            });

            const parsedResponse = await this.toResponse(response);
            this.messages.push({ role: "assistant", content: parsedResponse.content, thinking: parsedResponse.thinking, thinkingSignature: parsedResponse.thinkingSignature });
            // Reset abort controller on successful completion
            this.resetAbortController();

            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response: parsedResponse }, emitter: this.getName() });
            return parsedResponse;
        } catch (error) {
            // Handle abort errors specifically
            if (error instanceof Error && error.name === 'AbortError') {
                this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error: this.interruptReason || "Execution aborted" }, emitter: this.getName() });
                throw new Error(this.interruptReason || "Execution aborted");
            }

            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error }, emitter: this.getName() });
            throw error;
        }
    }

    private prepareMessageHistory() {
        const messagesToSend: Message[] = [];
        if (this.getSystemPrompt()) {
            messagesToSend.push({ role: "system", content: this.getSystemPrompt()! });
        }
        messagesToSend.push(...this.getDispatchableMessages());
        return messagesToSend;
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

    async toResponse(response: Anthropic.Message): Promise<Response> {
        if (!response.content || response.content.length === 0) {
            return {
                content: "Error: No response from Anthropic API.",
                thinking: undefined,
                tool_calls: undefined,
            };
        }

        let content = "";
        let thinking: string | undefined;
        let thinkingSignature: string | undefined;
        let tool_calls: ToolCall[] | undefined = undefined;

        for (const contentBlock of response.content) {
            if (contentBlock.type === 'text') {
                content += contentBlock.text;
            } else if (contentBlock.type === 'tool_use') {
                if (!tool_calls) tool_calls = [];
                tool_calls.push({
                    id: contentBlock.id,
                    name: contentBlock.name,
                    arguments: contentBlock.input as Record<string, unknown>
                });
            } else if ((contentBlock as any).type === 'thinking') {
                // Extended-thinking blocks come back when the request set
                // `thinking: { type: 'enabled', budget_tokens: N }`. Capture
                // both the text and the signature so the next turn can echo
                // them back verbatim — Anthropic verifies the signature.
                const tb = contentBlock as any;
                thinking = (thinking ?? '') + (tb.thinking ?? '');
                if (tb.signature) thinkingSignature = tb.signature;
            }
        }

        const retVal: Response = {
            content: content,
            thinking,
            thinkingSignature,
            tool_calls,
        };

        return retVal;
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

    protected async requestCompactionSummary(transcript: string): Promise<string | undefined> {
        const response = await this.anthropicClient.messages.create({
            model: this.params?.model ?? 'claude-3-5-sonnet-20241022',
            max_tokens: 2000,
            system: COMPACTION_SYSTEM_PROMPT,
            messages: [
                { role: 'user', content: COMPACTION_USER_PROMPT_PREFIX + transcript },
            ],
        });
        return response.content
            .filter((block: any) => block.type === 'text' && typeof block.text === 'string')
            .map((block: any) => block.text as string)
            .join('\n');
    }

    protected async executePrompt(prompt: string): Promise<Response> {
        const messagesToSend: Message[] = [];
        if (this.getSystemPrompt()) {
            messagesToSend.push({ role: "system", content: this.getSystemPrompt()! });
        }
        messagesToSend.push(...this.getDispatchableMessages());
        messagesToSend.push({ role: "user", content: prompt });

        const convertedMessages = this.convertMessagesToAnthropicFormat(messagesToSend);
        return await this.doExecPrompt(convertedMessages);
    }
}
