import type OpenAI from "openai";
import type {
    FunctionTool,
    Response as ApiResponse,
    ResponseCreateParamsNonStreaming,
    ResponseCreateParamsStreaming,
    ResponseInputItem,
    ResponseInputMessageContentList,
    ResponseOutputItem,
    ResponseReasoningItem,
    ResponseStreamEvent,
} from "openai/resources/responses/responses";

import { InstrumentationEventType } from "../lib/instrumentation.js";
import type { SegmentTokenHint } from "../types/tokenUsage.js";

import type { Message, MessageImage, NormalMessage, Response, StreamingChunk, Tool, ToolCall, ToolCallMessage, ToolMessage } from "./LLMExecutor.js";
import OpenAILLMExecutor, { type StreamedTurn } from "./OpenAILLMExecutor.js";

/** Settings this executor sends on its own account, which an endpoint may refuse. */
type Optional = 'temperature' | 'top_p' | 'reasoning.summary' | 'include' | 'store';

/**
 * What each endpoint refused for each model, for the life of the process:
 * every executor on it would learn the same thing, one failed request each.
 */
const refusedBy = new Map<string, Set<Optional>>();

/** A failure the stream reported in-band, as an error the retry logic can classify. */
function responseFailure(failure: { code?: string | null; message?: string; param?: string | null } | null | undefined): Error {
    const code = failure?.code ?? 'error';
    const error = new Error(`${code}: ${failure?.message ?? 'the response failed'}`) as Error & { status?: number; code?: string; param?: string | null };
    error.code = code;
    error.param = failure?.param ?? null;
    if (code === 'rate_limit_exceeded') error.status = 429;
    else if (code === 'server_error') error.status = 500;
    return error;
}

function messageText(item: Extract<ResponseOutputItem, { type: 'message' }>): string {
    return item.content.map((part) => (part.type === 'output_text' ? part.text : part.type === 'refusal' ? part.refusal : '')).join('');
}

/** The reasoning an item shows: OpenAI's summaries, or the raw trace an open-weights server sends. */
function reasoningText(item: ResponseReasoningItem): string {
    const summary = item.summary.map((s) => s.text).filter(Boolean);
    if (summary.length > 0) return summary.join('\n\n');
    return (item.content ?? []).map((c) => c.text).join('');
}

/**
 * The OpenAI Responses API (`/v1/responses`) instead of Chat Completions.
 * Stateless: every request carries the whole history (`store: false`), so
 * compaction, resumes and history repair work as they do for Chat. A
 * reasoning model's reasoning comes back sealed (`reasoning.encrypted_content`)
 * and is sent back for the rest of the turn, so it carries its thinking
 * across tool rounds; Chat Completions drops it after every call. Its
 * summaries are what the transcript shows as thinking.
 */
export default class OpenAIResponsesLLMExecutor extends OpenAILLMExecutor {
    private refused(): Set<Optional> {
        const key = `${this.baseUrl}|${this.params?.model ?? ''}`;
        let refused = refusedBy.get(key);
        if (!refused) {
            refused = new Set();
            refusedBy.set(key, refused);
        }
        return refused;
    }

    private requestBody(input: unknown): Omit<ResponseCreateParamsNonStreaming, 'stream'> {
        const p = this.params ?? {};
        const refused = this.refused();
        const tools = this.getTools();
        const useTools = tools.length > 0 && !this.getAlternateToolProvider();
        const so = this.getStructuredOutput();
        const reasoning = {
            ...(p.reasoning_effort ? { effort: p.reasoning_effort } : {}),
            ...(refused.has('reasoning.summary') ? {} : { summary: 'auto' }),
        };
        return {
            model: p.model ?? "gpt-5-mini",
            input: input as ResponseInputItem[],
            // The history is ours (compacted, resumed, repaired): nothing is kept on the provider.
            ...(refused.has('store') ? {} : { store: false }),
            ...(useTools ? { tools: tools.map((t) => this.toResponsesTool(t)) } : {}),
            ...(so ? {
                text: {
                    format: {
                        type: 'json_schema' as const,
                        name: String(so.name),
                        schema: so.schema as Record<string, unknown>,
                        ...(typeof so.strict === 'boolean' ? { strict: so.strict } : {}),
                    },
                },
            } : {}),
            ...(typeof p.temperature === 'number' && !refused.has('temperature') ? { temperature: p.temperature } : {}),
            ...(typeof p.top_p === 'number' && !refused.has('top_p') ? { top_p: p.top_p } : {}),
            ...(typeof p.max_completion_tokens === 'number' ? { max_output_tokens: p.max_completion_tokens } : {}),
            ...(Object.keys(reasoning).length > 0 ? { reasoning: reasoning as ResponseCreateParamsNonStreaming['reasoning'] } : {}),
            ...(refused.has('include') ? {} : { include: ['reasoning.encrypted_content' as const] }),
        };
    }

    private toResponsesTool(t: Tool): FunctionTool {
        const { name, description, parameters } = (this.toOpenAITool(t) as OpenAI.ChatCompletionFunctionTool).function;
        // Strict is the Responses default, and it refuses any schema with an optional parameter.
        return { type: 'function', name, description: description ?? null, parameters: (parameters ?? {}) as Record<string, unknown>, strict: false };
    }

    protected buildInput(messages: Message[]): ResponseInputItem[] {
        // Every item names its type: OpenAI infers a message from its role, llama.cpp does not.
        const items: ResponseInputItem[] = [];
        // Reasoning goes back for the turn in progress only: the model builds on
        // it across that turn's tool rounds; an earlier turn's is no use to it.
        const turnStart = messages.map((m) => m.role).lastIndexOf('user');
        // A tool's images cannot ride in its output for every model, so, as on
        // Chat, they follow the run of outputs as one user message.
        let pendingImages: MessageImage[] = [];
        const flushImages = () => {
            if (pendingImages.length === 0) return;
            items.push({
                type: 'message',
                role: 'user',
                content: [
                    { type: 'input_text', text: pendingImages.length > 1
                        ? `Here are ${pendingImages.length} images returned by the previous tool call. Analyse them.`
                        : 'Here is the image returned by the previous tool call. Analyse it.' },
                    ...pendingImages.map((img) => this.imagePart(img)),
                ],
            });
            pendingImages = [];
        };
        messages.forEach((message, index) => {
            if (message.role !== 'tool') flushImages();
            switch (message.role) {
                case 'system':
                case 'developer':
                    items.push({ type: 'message', role: message.role, content: message.content });
                    break;
                case 'user':
                    items.push({ type: 'message', role: 'user', content: this.userContent(message as NormalMessage) });
                    break;
                case 'assistant': {
                    const m = message as NormalMessage | ToolCallMessage;
                    const calls = (m as ToolCallMessage).tool_calls ?? [];
                    const text = m.content ?? '';
                    // A reasoning item must be followed by what it led to.
                    if (index > turnStart && m.providerReasoning?.api === 'openai-responses' && (text || calls.length > 0)) {
                        items.push(...(m.providerReasoning.items as ResponseInputItem[]));
                    }
                    if (text) items.push({ type: 'message', role: 'assistant', content: text });
                    for (const call of calls) {
                        const args = call.arguments === undefined || call.arguments === null ? '{}' : JSON.stringify(call.arguments);
                        items.push({ type: 'function_call', call_id: call.id ?? '', name: call.name, arguments: args });
                    }
                    break;
                }
                case 'tool': {
                    const t = message as ToolMessage;
                    items.push({ type: 'function_call_output', call_id: t.tool_call_id, output: t.content });
                    if (t.images?.length) pendingImages.push(...t.images);
                    break;
                }
                default:
                    throw new Error(`Unknown role: ${message.role}`);
            }
        });
        flushImages();
        return items;
    }

    private imagePart(img: MessageImage) {
        return { type: 'input_image' as const, detail: 'auto' as const, image_url: `data:${img.mimeType};base64,${img.data}` };
    }

    private userContent(message: NormalMessage): string | ResponseInputMessageContentList {
        const images = message.images ?? [];
        const audio = message.audio ?? [];
        if (images.length === 0 && audio.length === 0) return message.content;
        // The Responses API takes no audio in a message: say so rather than drop it unseen.
        const note = audio.length > 0 ? `\n\n[${audio.length} audio clip(s) attached; this connection's API cannot take audio input.]` : '';
        const text = `${message.content ?? ''}${note}`.trim();
        return [
            ...(text ? [{ type: 'input_text' as const, text }] : []),
            ...images.map((img) => this.imagePart(img)),
        ];
    }

    protected async openStream(input: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>> {
        const params: ResponseCreateParamsStreaming = { ...this.requestBody(input), stream: true };
        return await this.openai.responses.create(params, { signal });
    }

    protected readStreamChunk(raw: unknown, turn: StreamedTurn): StreamingChunk | null {
        const event = raw as ResponseStreamEvent;
        switch (event.type) {
            case 'response.output_text.delta':
            case 'response.refusal.delta':
                turn.content += event.delta;
                return { delta: event.delta, reasoning_delta: '', finishReason: null };
            case 'response.reasoning_summary_text.delta':
            case 'response.reasoning_text.delta':
                turn.thinking += event.delta;
                return { delta: '', reasoning_delta: event.delta, finishReason: null };
            case 'response.reasoning_summary_part.added':
                return this.paragraph(turn);
            case 'response.output_item.added':
                if (event.item.type === 'function_call') {
                    turn.toolCalls[event.output_index] = { id: event.item.call_id, name: event.item.name, arguments: event.item.arguments ?? '' };
                    return null;
                }
                return event.item.type === 'reasoning' ? this.paragraph(turn) : null;
            case 'response.function_call_arguments.delta': {
                const call = (turn.toolCalls[event.output_index] ??= { name: '', arguments: '' });
                call.arguments += event.delta;
                return null;
            }
            case 'response.output_item.done':
                return this.finishItem(event.item, event.output_index, turn);
            case 'response.completed':
            case 'response.incomplete':
                turn.raw = event.response;
                turn.finishReason = event.type === 'response.completed'
                    ? (Object.keys(turn.toolCalls).length > 0 ? 'tool_calls' : 'stop')
                    : (event.response.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length');
                return { delta: '', reasoning_delta: '', finishReason: turn.finishReason };
            case 'response.failed':
                throw responseFailure(event.response.error);
            case 'error':
                throw responseFailure(event);
            default:
                return null;
        }
    }

    /** A new summary part or reasoning item starts a paragraph of its own. */
    private paragraph(turn: StreamedTurn): StreamingChunk | null {
        if (!turn.thinking || turn.thinking.endsWith('\n\n')) return null;
        turn.thinking += '\n\n';
        return { delta: '', reasoning_delta: '\n\n', finishReason: null };
    }

    private finishItem(item: ResponseOutputItem, index: number, turn: StreamedTurn): StreamingChunk | null {
        switch (item.type) {
            case 'function_call':
                // The finished item is authoritative over the pieces streamed before it.
                turn.toolCalls[index] = { id: item.call_id, name: item.name, arguments: item.arguments };
                return null;
            case 'reasoning': {
                this.seal(item, turn);
                // An endpoint that sends the reasoning only whole.
                const text = reasoningText(item);
                if (turn.thinking || !text) return null;
                turn.thinking = text;
                return { delta: '', reasoning_delta: text, finishReason: null };
            }
            case 'message': {
                // Likewise for the reply.
                const text = messageText(item);
                if (turn.content || !text) return null;
                turn.content = text;
                return { delta: text, reasoning_delta: '', finishReason: null };
            }
            default:
                return null;
        }
    }

    /** Keep a reasoning item to send back, when it came sealed (an unsealed one would be looked up, and is not stored). */
    private seal(item: ResponseReasoningItem, turn: { providerReasoning?: StreamedTurn['providerReasoning'] }): void {
        if (!item.encrypted_content) return;
        const sealed = { type: 'reasoning', id: item.id, summary: item.summary, encrypted_content: item.encrypted_content };
        turn.providerReasoning = { api: 'openai-responses', items: [...(turn.providerReasoning?.items ?? []), sealed] };
    }

    protected async completeOnce(input: unknown, signal: AbortSignal): Promise<Response> {
        const params: ResponseCreateParamsNonStreaming = { ...this.requestBody(input), stream: false };
        const reply = await this.openai.responses.create(params, { signal });
        return await this.toResponseFromReply(reply);
    }

    private async toResponseFromReply(reply: ApiResponse): Promise<Response> {
        if (reply.status === 'failed') throw responseFailure(reply.error);
        let text = '';
        const reasoning: string[] = [];
        const calls: ToolCall[] = [];
        const sealed: { providerReasoning?: StreamedTurn['providerReasoning'] } = {};
        for (const item of reply.output) {
            if (item.type === 'message') text += messageText(item);
            else if (item.type === 'reasoning') {
                const shown = reasoningText(item);
                if (shown) reasoning.push(shown);
                this.seal(item, sealed);
            } else if (item.type === 'function_call') {
                calls.push({ id: this.ensureToolCallId(item.call_id), name: item.name, arguments: this.parseArguments(item.name, item.call_id, item.arguments) });
            }
        }
        const { content, thinking } = this.potentiallyExtractThinking(text);
        const response: Response = {
            content,
            thinking: thinking ?? (reasoning.length > 0 ? reasoning.join('\n\n') : undefined),
            tool_calls: calls.length > 0 ? calls : undefined,
            rawApiResponse: reply,
            ...sealed,
        };
        if (this.getAlternateToolProvider()) {
            [, response.tool_calls] = await this.getAlternateToolProvider()!.extractToolCalls(content, this.getTools());
        }
        return response;
    }

    private parseArguments(name: string, id: string, args: string): Record<string, unknown> {
        if (!args.trim()) return {};
        try {
            return JSON.parse(args);
        } catch (e) {
            this.instrumentation?.emit({
                type: InstrumentationEventType.PromptExecutionError,
                data: {
                    error: `Failed to parse tool call arguments for ${name} with id ${id}: ${e instanceof Error ? e.message : String(e)}`,
                    toolCall: { id, name, arguments: args },
                },
                emitter: this.getName(),
            });
            return undefined as unknown as Record<string, unknown>;
        }
    }

    /**
     * Settings this executor adds by default — sampling, reasoning summaries,
     * sealed reasoning, `store` — are optional: a model that refuses one (gpt-5
     * takes no temperature; summaries need a verified organisation; another
     * server may not know `include`) is asked again without it, and never sent
     * it again. What the user chose (the model, the effort) is never dropped.
     */
    protected recoverFromRequestError(error: unknown): boolean {
        const err = error as { status?: number; param?: string | null; message?: string } | null;
        if (err?.status !== 400 && err?.status !== 422) return false;
        const message = String(err.message ?? '');
        const named = err.param ?? /(?:unsupported|unknown|unrecognized) parameter:? '?([\w.[\]]+)'?/i.exec(message)?.[1] ?? '';
        let drop: Optional | undefined;
        if (named === 'temperature' || named === 'top_p' || named === 'store') drop = named;
        else if (named.startsWith('include') || /encrypted_content/i.test(message)) drop = 'include';
        else if (named === 'reasoning.summary' || (/summar/i.test(message) && /verif/i.test(message))) drop = 'reasoning.summary';
        else if (named.startsWith('reasoning') && !this.params?.reasoning_effort) drop = 'reasoning.summary';
        const refused = this.refused();
        if (!drop || refused.has(drop)) return false;
        refused.add(drop);
        this.instrumentation?.emit({
            type: InstrumentationEventType.PromptExecutionError,
            data: `The endpoint refused '${drop}' (${message}); asking again without it.`,
            emitter: this.getName(),
        });
        return true;
    }

    extractSegmentTokenHint(apiResponse: unknown): SegmentTokenHint | null {
        const reply = apiResponse as { usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number }; model?: string; id?: string } | null;
        const usage = reply?.usage;
        if (!usage || typeof usage.input_tokens !== 'number') return null;
        return {
            inputTokens: usage.input_tokens,
            outputTokens: usage.output_tokens ?? 0,
            totalTokens: usage.total_tokens ?? 0,
            source: 'openai',
            confidence: 'high',
            metadata: { model: reply?.model, request_id: reply?.id },
        };
    }

    async requestOneShot(system: string, user: string, maxTokens = 2000, signal?: AbortSignal): Promise<string | undefined> {
        const reply = await this.openai.responses.create({
            model: this.params?.model ?? "gpt-5-mini",
            instructions: system,
            input: user,
            max_output_tokens: maxTokens,
            store: false,
        }, signal ? { signal } : undefined);
        const text = reply.output.map((item) => (item.type === 'message' ? messageText(item) : '')).join('');
        return text || undefined;
    }
}
