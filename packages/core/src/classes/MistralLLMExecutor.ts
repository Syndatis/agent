import { Mistral } from '@mistralai/mistralai';
import type { ChatCompletionRequest, ChatCompletionRequestMessage } from '@mistralai/mistralai/models/components/chatcompletionrequest.js';
import { ChatCompletionResponse } from '@mistralai/mistralai/models/components/chatcompletionresponse.js';
import { FunctionT } from '@mistralai/mistralai/models/components/function.js';
import { ToolCall as MistralToolCall } from '@mistralai/mistralai/models/components/toolcall.js';

import { getToolUse } from "../lib/extract.js";
import { InstrumentationEventType } from '../lib/instrumentation.js';
import { reasoningToSend } from '../lib/reasoning-loops.js';
import type { TokenUsage } from '../lib/token-counting/types.js';
import { EnvService } from '../services/EnvService.js';
import type { RetryPolicy } from '../types/connection.js';

import BaseLLMExecutor from './BaseLLMExecutor.js';
import type { Message, NormalMessage, Response, StreamingChunk, Tool, ToolCall, ToolCallMessage, ToolExecutionResult, ToolMessage } from './LLMExecutor.js';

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

/**
 * A 429 is a per-minute quota (mistral-large-2512: 15 requests a minute), so
 * it is waited out over most of a minute rather than the connection's policy,
 * which gives up after ~4 s.
 */
const RATE_LIMIT_RETRIES = 6;
const RATE_LIMIT_FIRST_WAIT_MS = 4_000;
const RATE_LIMIT_MAX_WAIT_MS = 60_000;

/** A transport failure or an answer worth asking again: the request did not run. */
function isTransient(error: unknown): boolean {
    const value = error as { name?: unknown; statusCode?: unknown; status?: unknown; code?: unknown; message?: unknown };
    const status = Number(value?.statusCode ?? value?.status);
    return status === 408 || status === 409 || status === 429 || status >= 500 ||
        ['ConnectionError', 'RequestTimeoutError'].includes(String(value?.name ?? '')) ||
        ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED', 'EPIPE'].includes(String(value?.code ?? '')) ||
        /Status (408|409|429|5\d\d)\b|fetch failed|socket hang up/i.test(String(value?.message ?? ''));
}

const isRateLimited = (error: unknown) =>
    Number((error as { statusCode?: unknown })?.statusCode) === 429 || /Status 429\b/.test(String((error as Error)?.message ?? ''));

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

export default class MistralLLMExecutor extends BaseLLMExecutor {
    protected mistralClient: Mistral;
    /** One lookup per model: a model the API does not answer for is not asked again on every turn. */
    private modelCardFor?: string;
    private modelCard: ModelCard = {};
    /**
     * Retries happen per request, here, not by the base class re-running the
     * whole turn: that rolled the history back to before the prompt while the
     * files the turn had already edited stayed edited.
     */
    private retryPolicy: RetryPolicy = { maxRetries: 3, initialDelay: 1000, maxDelay: 10_000, backoffMultiplier: 2, useJitter: true };

    /** Our parameter list as the JSON-schema object Mistral requires (an array is refused before it is sent). */
    private toMistralTool(tool: Tool): { type: "function", function: FunctionT } {
        return {
            type: "function",
            function: {
                name: tool.name,
                description: tool.description,
                parameters: {
                    type: "object",
                    properties: tool.parameters.reduce((acc, param) => {
                        // Exclude non-schema properties (name, required, longForm)
                        const { name: _name, required: _required, longForm: _longForm, ...schema } = param;
                        acc[param.name] = schema;
                        return acc;
                    }, {} as Record<string, unknown>),
                    required: tool.parameters.filter(p => p.required).map(p => p.name),
                },
            }
        };
    }

    constructor(apiKey?: string, mistralClient?: Mistral) {
        super();

        if (mistralClient) {
            this.mistralClient = mistralClient;
        } else {
            this.mistralClient = new Mistral({
                apiKey: apiKey || EnvService.get('MISTRAL_API_KEY')
            });
        }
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

    async requestOneShot(system: string, user: string, maxTokens = 2000, signal?: AbortSignal): Promise<string | undefined> {
        const response = await this.mistralClient.chat.complete({
            model: this.modelName(),
            messages: [
                { role: 'system', content: system },
                { role: 'user', content: user },
            ],
            maxTokens,
        }, signal ? { signal } : undefined);
        return (await this.toResponse(response)).content;
    }

    private modelName(): string {
        return this.params.model || 'mistral-large-latest';
    }

    setRetryPolicy(policy: RetryPolicy): void {
        this.retryPolicy = { ...policy };
    }

    /**
     * Everything a request carries besides its messages. `maxTokens` only when
     * the connection sets one: the API defaults to what the model can still
     * produce, where a fixed 64k–128k was a guess about every model.
     * Temperature and top-p only when set: each model has its own default
     * (the models endpoint's `defaultModelTemperature`: 0.3 for Large 3, 1.0
     * for Large 4 and Medium).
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
     * connection declared one (the name table had 32k for models of 128k–1M),
     * and whether it reasons.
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

    /**
     * Send one request under the executor's abort signal, so an interrupt
     * stops it in flight rather than after it answers. A context overflow is
     * compacted for and retried (twice at most), as the OpenAI executor does:
     * Mistral answers "Prompt 154008 > 131072 maximum context length". A
     * transient failure is retried by the connection's policy, a 429 for up to
     * a minute, unless `canRetry` says the answer had already begun.
     */
    private async send<T>(
        request: (messages: MistralMessage[], signal: AbortSignal) => Promise<T>,
        canRetry: () => boolean = () => true,
    ): Promise<T> {
        let compactions = 0;
        for (let retry = 0; ; ) {
            try {
                return await request(this.convertMessagesToMistralFormat(this.prepareMessageHistory()), this.getAbortSignal());
            } catch (error) {
                if (this.isInterrupted || (error instanceof Error && (error.name === 'AbortError' || error.name === 'RequestAbortedError'))) {
                    throw new Error(this.interruptReason || "Execution interrupted by user");
                }
                if (compactions < 2 && await this.looksLikeContextOverflow(error) && await this.compactAfterOverflow(error)) {
                    compactions++;
                    continue;
                }
                const limited = isRateLimited(error);
                const allowed = limited ? Math.max(this.retryPolicy.maxRetries, RATE_LIMIT_RETRIES) : this.retryPolicy.maxRetries;
                if (retry >= allowed || !isTransient(error) || !canRetry()) throw error;
                const delay = this.retryDelay(retry, limited);
                retry++;
                this.instrumentation?.emit({
                    type: InstrumentationEventType.PromptExecutionError,
                    data: `Mistral request failed (${error instanceof Error ? error.message : String(error)}), ` +
                        `retrying in ${Math.round(delay / 1000)} s (attempt ${retry}/${allowed})`,
                    emitter: this.getName(),
                });
                await this.wait(delay);
            }
        }
    }

    private retryDelay(retry: number, rateLimited: boolean): number {
        const policy = this.retryPolicy;
        const base = rateLimited
            ? Math.min(RATE_LIMIT_FIRST_WAIT_MS * Math.pow(2, retry), RATE_LIMIT_MAX_WAIT_MS)
            : Math.min(policy.initialDelay * Math.pow(policy.backoffMultiplier, retry), policy.maxDelay);
        return policy.useJitter === false ? base : base * (0.75 + Math.random() / 2);
    }

    /** A pause an interrupt cuts short. */
    private async wait(ms: number): Promise<void> {
        const signal = this.getAbortSignal();
        await new Promise<void>((resolve) => {
            const timer = setTimeout(done, ms);
            function done() {
                clearTimeout(timer);
                signal.removeEventListener('abort', done);
                resolve();
            }
            signal.addEventListener('abort', done, { once: true });
        });
        if (this.isInterrupted || signal.aborted) throw new Error(this.interruptReason || "Execution interrupted by user");
    }

    protected async performExecute(prompt: string, _attachments?: import("./LLMExecutor.js").MessageAttachments): Promise<Response> {
        // NOTE: the Mistral converter emits text-only message content, so
        // image/audio attachments are not forwarded to the model here (would
        // require Pixtral-style content chunks). The connection's probed
        // `modalities` therefore records image/audio as unsupported for this
        // provider, and the executor's modality gate strips the content with
        // a note before it reaches this method.
        this.checkInterruptionAtStart();

        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { prompt }, emitter: this.getName() });
        try {
            await this.ensureModelCard();
            this.messages.push({ role: 'user', content: prompt });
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
        _attachments?: import("./LLMExecutor.js").MessageAttachments
    ): Promise<Response> {
        // See performExecute: Mistral renders text-only; attachments are dropped
        // here and stripped with a note by the modality gate upstream.
        this.checkInterruptionAtStart();

        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { prompt, streaming: true }, emitter: this.getName() });
        try {
            await this.ensureModelCard();
            this.messages.push({ role: 'user', content: prompt });
            const response = await this.doExecPromptStreaming(chunkHandler);
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response, streaming: true }, emitter: this.getName() });
            return response;
        } catch (error) {
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error, streaming: true }, emitter: this.getName() });
            throw error;
        }
    }

    async registerToolResponse(tool_call_id: string, toolResponse: string): Promise<Response> {
        this.checkInterruptionAtStart();

        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { tool_call_id, toolResponse }, emitter: this.getName() });
        try {
            const response = await this.send((messages, signal) =>
                this.mistralClient.chat.complete({ ...this.requestParams(), messages }, { signal }));
            const parsedResponse = await this.toResponse(response);
            this.recordAssistantResponse(parsedResponse);
            this.resetAbortController();
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response: parsedResponse }, emitter: this.getName() });
            return parsedResponse;
        } catch (error) {
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error }, emitter: this.getName() });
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
        const { content, thinking } = this.potentiallyExtractThinking(read.text);
        const retVal: Response = {
            content: content,
            thinking: thinking ?? (read.thinking || undefined),
            tool_calls: message?.toolCalls?.map((toolCall) => ({
                id: this.ensureToolCallId(toolCall.id),
                name: toolCall.function.name,
                arguments: this.parseArguments(toolCall.function.name, toolCall.id, toolCall.function.arguments),
            })),
        };
        const inMessageToolCall = getToolUse(retVal.content);
        if (inMessageToolCall) {
            if (retVal.tool_calls === undefined) {
                retVal.tool_calls = [];
            }
            retVal.tool_calls.push(inMessageToolCall);
        }
        return retVal;
    }

    /** A call's arguments as an object; ones that are not JSON are reported and left empty, so the tool says what is missing. */
    private parseArguments(name: string, id: string | undefined | null, args: unknown): Record<string, unknown> {
        if (args && typeof args === 'object') return args as Record<string, unknown>;
        if (typeof args !== 'string' || !args.trim()) return {};
        try {
            return JSON.parse(args);
        } catch (e) {
            this.instrumentation?.emit({
                type: InstrumentationEventType.PromptExecutionError,
                data: {
                    error: `Failed to parse tool call arguments for ${name} with id ${id ?? '?'}: ${e instanceof Error ? e.message : String(e)}`,
                    toolCall: { id, name, arguments: args },
                },
                emitter: this.getName(),
            });
            return {};
        }
    }

    private async handleToolCalls(parsedResponse: Response, chunkHandler: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        if (!parsedResponse.tool_calls || parsedResponse.tool_calls.length === 0) return parsedResponse;
        const limited = this.beginAutoToolRound(parsedResponse.tool_calls);
        if (limited) return limited;

        // Mistral follows the OpenAI chat-completions invariant:
        // every assistant `tool_calls` entry must be matched by a
        // `role: "tool"` message with the same id before the next
        // assistant turn. Drain all tool_calls into tool messages
        // first, then issue exactly one follow-up completion. The
        // previous per-call recursion broke whenever the model
        // emitted parallel tool calls.
        // NOTE: the Mistral converter emits text-only message content, so
        // tool-result images are not yet forwarded to the model here (would
        // require Pixtral-style content chunks). We keep the text — which,
        // for an image-only MCP result, is a "[N image(s) returned]" marker
        // — so behaviour is correct for text and merely lossy for vision on
        // this provider. OpenAI / Anthropic / Gemini render the images.
        const recordToolMessage = (toolCallId: string | undefined, result: string | ToolExecutionResult) => {
            this.messages.push({ role: 'tool', content: this.toolResultText(result), tool_call_id: toolCallId ?? '' });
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

        return chunkHandler
            ? await this.doExecPromptStreaming(chunkHandler)
            : await this.doExecPrompt();
    }

    private async doExecPrompt(): Promise<Response> {
        const response = await this.send((messages, signal) =>
            this.mistralClient.chat.complete({ ...this.requestParams(), messages }, { signal }));

        const parsedResponse = await this.toResponse(response);
        this.recordAssistantResponse(parsedResponse);
        this.resetAbortController();

        // Track usage from the provider, else estimate.
        await this.updateTokenUsageFromApiResponse(response);
        if (!this.getCurrentTokenUsage()) {
            await this.updateTokenUsageFromMessages(this.prepareMessageHistory());
        }

        if (this.autoPerformTool && parsedResponse.tool_calls) {
            return await this.handleToolCalls(parsedResponse, null);
        }
        return parsedResponse;
    }

    private async doExecPromptStreaming(chunkHandler: (chunk: StreamingChunk) => void): Promise<Response> {
        let content = "";
        let reasoning = "";
        let usage: unknown;
        const calls = new Map<number, StreamedToolCall>();
        // A stream that has begun is not retried: its text already reached the client.
        let received = false;

        await this.send(async (messages, signal) => {
            const stream = await this.mistralClient.chat.stream({ ...this.requestParams(), messages }, { signal });
            for await (const chunk of stream) {
                this.checkForInterruption();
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

                    chunkHandler({ delta, finishReason: choice.finishReason ?? null });
                }
            }
        }, () => !received);

        const tool_calls: ToolCall[] | undefined = calls.size > 0
            ? [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => ({
                id: this.ensureToolCallId(call.id),
                name: call.name,
                arguments: this.parseArguments(call.name, call.id, call.arguments),
            }))
            : undefined;

        const extracted = content ? this.potentiallyExtractThinking(content) : { content, thinking: null };
        const response: Response = {
            content: extracted.content,
            thinking: extracted.thinking ?? (reasoning || undefined),
            tool_calls,
        };

        this.recordAssistantResponse(response);
        this.resetAbortController();

        // The stream's last chunk carries the usage; estimate only without it.
        if (usage) await this.updateTokenUsageFromApiResponse(usage);
        else await this.updateTokenUsageFromMessages(this.prepareMessageHistory());

        if (this.autoPerformTool && tool_calls) {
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

    private prepareMessageHistory() {
        const messagesToSend: Message[] = [];
        if (this.getSystemPrompt()) {
            messagesToSend.push({ role: "system", content: this.getSystemPrompt()! });
        }
        messagesToSend.push(...this.getDispatchableMessages());
        return messagesToSend;
    }

    private recordAssistantResponse(response: Response): void {
        if (response.tool_calls?.length) {
            this.messages.push({
                role: 'assistant',
                tool_calls: response.tool_calls,
                ...(response.content ? { content: response.content } : {}),
                thinking: response.thinking,
            });
            return;
        }
        this.messages.push({
            role: 'assistant',
            content: response.content,
            thinking: response.thinking,
        });
    }
}
