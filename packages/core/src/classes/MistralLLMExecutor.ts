import { Mistral } from '@mistralai/mistralai';
import type { ChatCompletionRequest, ChatCompletionRequestMessage } from '@mistralai/mistralai/models/components/chatcompletionrequest.js';
import { ChatCompletionResponse } from '@mistralai/mistralai/models/components/chatcompletionresponse.js';
import { FunctionT } from '@mistralai/mistralai/models/components/function.js';
import { ToolCall as MistralToolCall } from '@mistralai/mistralai/models/components/toolcall.js';

import { InstrumentationEventType } from '../lib/instrumentation.js';
import { reasoningToSend } from '../lib/reasoning-loops.js';
import type { TokenUsage } from '../lib/token-counting/types.js';
import { toolParametersSchema } from '../lib/tool-schema.js';
import { EnvService } from '../services/EnvService.js';

import BaseLLMExecutor from './BaseLLMExecutor.js';
import type { Message, MessageAttachments, NormalMessage, Response, StreamingChunk, Tool, ToolCall, ToolCallMessage, ToolMessage } from './LLMExecutor.js';

type MistralMessage = ChatCompletionRequestMessage;

/** What the models endpoint says about a model; a lookup that failed is not kept. */
interface ModelCard {
    contextWindow?: number;
    /**
     * Whether the model reasons: its thinking is sent back with the history,
     * and a model that does not is sent no effort. Unset when the API did not say.
     */
    reasoning?: boolean;
}
const modelCards = new Map<string, ModelCard>();

/** A tool call as it streams in: Mistral may split one across chunks, keyed by `index`. */
interface StreamedToolCall {
    id?: string;
    name: string;
    arguments: string | Record<string, unknown>;
}

/** The text and the reasoning of a message's content, a string or a list of chunks. */
function readContent(content: unknown): { text: string; thinking: string } {
    if (typeof content === 'string') return { text: content, thinking: '' };
    if (!Array.isArray(content)) return { text: '', thinking: '' };
    let text = '';
    let thinking = '';
    for (const part of content as Array<Record<string, unknown>>) {
        if (part?.type === 'thinking' && Array.isArray(part.thinking)) {
            thinking += (part.thinking as Array<{ text?: unknown }>).map((t) => (typeof t?.text === 'string' ? t.text : '')).join('');
        } else if (typeof part?.text === 'string') {
            text += part.text;
        }
    }
    return { text, thinking };
}

/** The retries Mistral gets: the base class's, a 429 waited out over most of a minute (a per-minute quota). */
const MISTRAL_SEND = { label: 'Mistral request', waitOutRateLimits: true, jitter: [0.75, 1.25] as const };

export default class MistralLLMExecutor extends BaseLLMExecutor {
    protected mistralClient: Mistral;
    /** One lookup per model: a model the API does not answer for is not asked again on every turn. */
    private modelCardFor?: string;
    private modelCard: ModelCard = {};

    /** Our parameter list as the JSON-schema object Mistral requires (an array is refused before it is sent). */
    private toMistralTool(tool: Tool): { type: "function", function: FunctionT } {
        return {
            type: "function",
            function: {
                name: tool.name,
                description: tool.description,
                parameters: toolParametersSchema(tool) as unknown as FunctionT['parameters'],
            }
        };
    }

    constructor(apiKey?: string, mistralClient?: Mistral) {
        super();
        this.retryPolicy = { maxRetries: 3, initialDelay: 1000, maxDelay: 10_000, backoffMultiplier: 2, useJitter: true };
        this.setStreamStallTimeout(undefined);

        if (mistralClient) {
            this.mistralClient = mistralClient;
        } else {
            this.mistralClient = new Mistral({
                apiKey: apiKey || EnvService.get('MISTRAL_API_KEY')
            });
        }
    }

    protected endpointUrl(): string {
        return 'https://api.mistral.ai';
    }

    protected extractTokenUsage(apiResponse: unknown): TokenUsage | null {
        const usage = (apiResponse as { usage?: Record<string, unknown> } | null)?.usage;
        if (!usage) return null;

        const input = usage.promptTokens ?? usage.prompt_tokens;
        const output = usage.completionTokens ?? usage.completion_tokens;
        const total = usage.totalTokens ?? usage.total_tokens;
        if (typeof input !== 'number' && typeof output !== 'number' && typeof total !== 'number') {
            return null;
        }

        const inputTokens = typeof input === 'number' ? input : 0;
        const outputTokens = typeof output === 'number' ? output : 0;
        return {
            inputTokens,
            outputTokens,
            totalTokens: typeof total === 'number' ? total : inputTokens + outputTokens,
            timestamp: new Date(),
            model: this.getModel() || undefined,
        };
    }

    protected async oneShot(system: string, user: string, maxTokens: number, signal?: AbortSignal): Promise<string | undefined> {
        const response = await this.mistralClient.chat.complete({
            model: this.modelName(),
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: user },
            ],
            maxTokens,
        }, signal ? { signal } : undefined);
        return readContent(response.choices?.[0]?.message?.content).text;
    }

    private modelName(): string {
        return this.params.model || 'mistral-large-latest';
    }

    /**
     * Everything a request carries besides its messages. `maxTokens` only when
     * the connection sets one: the API defaults to what the model can still
     * produce, where a fixed 64k–128k was a guess about every model.
     * Temperature and top-p only when set: each model has its own default
     * (the models endpoint's `defaultModelTemperature`).
     */
    private requestParams(): Omit<ChatCompletionRequest, 'messages'> {
        const tools = this.getTools();
        const useStandardTools = tools.length > 0 && !this.getAlternateToolProvider();
        return {
            model: this.modelName(),
            ...(this.params.temperature !== undefined ? { temperature: this.params.temperature } : {}),
            ...(this.params.top_p !== undefined ? { topP: this.params.top_p } : {}),
            ...(this.params.frequency_penalty !== undefined ? { frequencyPenalty: this.params.frequency_penalty } : {}),
            ...(this.params.reasoning_effort && this.modelCard.reasoning !== false ? { reasoningEffort: this.params.reasoning_effort as ChatCompletionRequest['reasoningEffort'] } : {}),
            ...(this.params.max_completion_tokens ? { maxTokens: this.params.max_completion_tokens } : {}),
            ...(useStandardTools ? { tools: tools.map(t => this.toMistralTool(t)) } : {}),
        };
    }

    /**
     * The model's card from the API: its context window, unless the
     * connection declared one (a name table cannot know every model's), and
     * whether it reasons.
     */
    private async ensureModelCard(): Promise<void> {
        const model = this.modelName();
        if (this.modelCardFor === model) return;
        this.modelCardFor = model;
        this.modelCard = {};
        let card = modelCards.get(model);
        if (!card) {
            const models = (this.mistralClient as { models?: Mistral['models'] }).models;
            try {
                const found = await models?.retrieve({ modelId: model }) as { maxContextLength?: unknown; capabilities?: { reasoning?: unknown } } | undefined;
                if (found) {
                    const size = found.maxContextLength;
                    card = {
                        ...(typeof size === 'number' && size > 0 ? { contextWindow: size } : {}),
                        ...(typeof found.capabilities?.reasoning === 'boolean' ? { reasoning: found.capabilities.reasoning } : {}),
                    };
                    modelCards.set(model, card);
                }
            } catch {
                // Unknown: the name table stands, and an overflow is still compacted for.
            }
        }
        if (!card) return;
        this.modelCard = card;
        if (card.contextWindow && !this.maxContextSize) this.setMaxContextSize(card.contextWindow);
    }

    /** The request's messages, built from the history as it is now (a compaction may have changed it). */
    private wireMessages(): MistralMessage[] {
        return this.convertMessagesToMistralFormat(this.prepareMessageHistory());
    }

    protected async performExecute(prompt: string, _attachments?: MessageAttachments): Promise<Response> {
        // NOTE: the Mistral converter emits text-only message content, so
        // image/audio attachments are not forwarded to the model here (would
        // require Pixtral-style content chunks). The connection's probed
        // `modalities` therefore records image/audio as unsupported for this
        // provider, and the executor's modality gate strips the content with
        // a note before it reaches this method.
        this.checkForInterruption();

        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { prompt }, emitter: this.getName() });
        try {
            await this.ensureModelCard();
            this.messages.push(this.userTurnMessage(prompt));
            const parsedResponse = await this.doExecPrompt();
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response: parsedResponse }, emitter: this.getName() });
            return parsedResponse;
        } catch (error) {
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error }, emitter: this.getName() });
            throw error;
        }
    }

    protected async performExecuteStreaming(
        prompt: string,
        chunkHandler: (chunk: StreamingChunk) => void,
        _attachments?: MessageAttachments,
    ): Promise<Response> {
        // See performExecute: Mistral renders text-only; attachments are dropped
        // here and stripped with a note by the modality gate upstream.
        this.checkForInterruption();

        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { prompt, streaming: true }, emitter: this.getName() });
        try {
            await this.ensureModelCard();
            this.messages.push(this.userTurnMessage(prompt));
            const response = await this.doExecPromptStreaming(chunkHandler);
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response, streaming: true }, emitter: this.getName() });
            return response;
        } catch (error) {
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error, streaming: true }, emitter: this.getName() });
            throw error;
        }
    }

    private convertMessagesToMistralFormat(messages: Message[]): MistralMessage[] {
        const out: MistralMessage[] = [];
        const toolNames = new Map<string, string>();
        for (const msg of messages) {
            switch (msg.role) {
                case 'developer':
                    break;
                case 'system':
                    out.push({ role: 'system', content: msg.content });
                    break;
                case 'user':
                    out.push({ role: 'user', content: msg.content });
                    break;
                case 'assistant': {
                    const assistant = msg as NormalMessage | ToolCallMessage;
                    const toolCalls = 'tool_calls' in assistant ? assistant.tool_calls ?? [] : [];
                    // A reasoning model gets its reasoning back as the thinking
                    // chunk it came in: Mistral's docs say dropping it across
                    // turns degrades the model. It went out as
                    // `reasoning_content`, which the SDK strips, so it never
                    // reached the API. A model that does not reason gets none.
                    const thinking = this.modelCard.reasoning && assistant.thinking
                        ? reasoningToSend(assistant, assistant.thinking)
                        : '';
                    // "Assistant message must have either content or tool_calls,
                    // but not none" (400): a turn that produced nothing is left
                    // out rather than failing every later request.
                    if (!assistant.content && toolCalls.length === 0 && !thinking) break;
                    const entry: MistralMessage = {
                        role: 'assistant',
                        content: thinking
                            ? [
                                { type: 'thinking', thinking: [{ type: 'text', text: thinking }] },
                                ...(assistant.content ? [{ type: 'text' as const, text: assistant.content }] : []),
                            ]
                            : assistant.content ?? '',
                    };
                    if (toolCalls.length > 0) {
                        entry.toolCalls = toolCalls.map(toolCall => {
                            if (toolCall.id) toolNames.set(toolCall.id, toolCall.name);
                            return {
                                id: toolCall.id,
                                type: 'function',
                                function: {
                                    name: toolCall.name,
                                    arguments: toolCall.arguments ?? {},
                                },
                            };
                        });
                    }
                    out.push(entry);
                    break;
                }
                case 'tool': {
                    const id = (msg as ToolMessage).tool_call_id;
                    const name = toolNames.get(id);
                    out.push({
                        role: 'tool',
                        content: msg.content,
                        toolCallId: id,
                        ...(name ? { name } : {}),
                    });
                    break;
                }
                default:
                    throw new Error(`Unknown role: ${msg.role}`);
            }
        }
        return out;
    }

    async toResponse(response: ChatCompletionResponse): Promise<Response> {
        const message = response.choices?.[0]?.message;
        const read = readContent(message?.content);
        return {
            content: read.text,
            thinking: read.thinking || undefined,
            tool_calls: message?.toolCalls?.map((toolCall) => ({
                id: this.ensureToolCallId(toolCall.id),
                name: toolCall.function.name,
                arguments: this.parseToolArguments(toolCall.function.name, toolCall.id, toolCall.function.arguments),
            })),
        };
    }

    /*
     * NOTE: the Mistral converter emits text-only message content, so
     * tool-result images are not forwarded to the model (that would need
     * Pixtral-style content chunks). The text stays, which for an image-only
     * MCP result is a "[N image(s) returned]" marker.
     */
    private async handleToolCalls(parsedResponse: Response, chunkHandler: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        return this.runToolRound(parsedResponse, () =>
            chunkHandler ? this.doExecPromptStreaming(chunkHandler) : this.doExecPrompt());
    }

    protected async sendRequest(chunkHandler: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        if (chunkHandler) return this.streamReply(chunkHandler);
        const response = await this.sendWithRetry((signal) =>
            this.mistralClient.chat.complete({ ...this.requestParams(), messages: this.wireMessages() }, { signal }), MISTRAL_SEND);
        return { ...await this.toResponse(response), rawApiResponse: response };
    }

    private async doExecPrompt(): Promise<Response> {
        const { rawApiResponse, ...parsedResponse } = await this.nextReply(null);
        this.recordAssistantTurn(parsedResponse);
        this.resetAbortController();

        // Track usage from the provider, else estimate.
        await this.updateTokenUsageFromApiResponse(rawApiResponse);
        if (!this.getCurrentTokenUsage()) {
            await this.updateTokenUsageFromMessages(this.prepareMessageHistory());
        }

        if (this.autoPerformTool && parsedResponse.tool_calls) {
            return await this.handleToolCalls(parsedResponse, null);
        }
        return parsedResponse;
    }

    private async streamReply(chunkHandler: (chunk: StreamingChunk) => void): Promise<Response> {
        let content = "";
        let reasoning = "";
        let usage: unknown;
        const calls = new Map<number, StreamedToolCall>();
        // A stream that has begun is not retried: its text already reached the client.
        let received = false;

        await this.sendWithRetry((signal) => this.readStream(
            signal,
            (watched) => this.mistralClient.chat.stream({ ...this.requestParams(), messages: this.wireMessages() }, { signal: watched }),
            (chunk) => {
                received = true;
                if (chunk.data.usage) usage = { usage: chunk.data.usage };
                for (const choice of chunk.data.choices) {
                    const { text: delta, thinking } = readContent(choice.delta.content);
                    if (delta) content += delta;
                    if (thinking) reasoning += thinking;

                    // Mistral sends a call whole today; a model that splits
                    // one is joined by `index`, not replaced chunk by chunk.
                    for (const [i, toolCall] of (choice.delta.toolCalls ?? []).entries()) {
                        this.mergeToolCall(calls, toolCall, i);
                    }

                    chunkHandler({ delta, reasoning_delta: thinking, finishReason: choice.finishReason ?? null });
                }
            },
            () => ({ contentChars: content.length, thinkingChars: reasoning.length, toolCallCount: calls.size }),
        ), { ...MISTRAL_SEND, canRetry: () => !received });

        const tool_calls: ToolCall[] | undefined = calls.size > 0
            ? [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => ({
                id: this.ensureToolCallId(call.id),
                name: call.name,
                arguments: this.parseToolArguments(call.name, call.id, call.arguments),
            }))
            : undefined;

        return {
            content,
            thinking: reasoning || undefined,
            tool_calls,
            ...(usage ? { rawApiResponse: usage } : {}),
        };
    }

    private async doExecPromptStreaming(chunkHandler: (chunk: StreamingChunk) => void): Promise<Response> {
        const { rawApiResponse, ...response } = await this.nextReply(chunkHandler);
        this.recordAssistantTurn(response);
        this.resetAbortController();

        // The stream's last chunk carries the usage; estimate only without it.
        if (rawApiResponse) await this.updateTokenUsageFromApiResponse(rawApiResponse);
        else await this.updateTokenUsageFromMessages(this.prepareMessageHistory());

        if (this.autoPerformTool && response.tool_calls) {
            return await this.handleToolCalls(response, chunkHandler);
        }
        return response;
    }

    private mergeToolCall(calls: Map<number, StreamedToolCall>, toolCall: MistralToolCall, position: number): void {
        const index = typeof toolCall.index === 'number' ? toolCall.index : position;
        const piece = toolCall.function.arguments;
        const known = calls.get(index);
        if (!known) {
            calls.set(index, { id: toolCall.id ?? undefined, name: toolCall.function.name, arguments: piece });
            return;
        }
        if (toolCall.id) known.id = toolCall.id;
        if (toolCall.function.name) known.name = toolCall.function.name;
        known.arguments = typeof known.arguments === 'string' && typeof piece === 'string' ? known.arguments + piece : piece;
    }
}
