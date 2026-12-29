import { FunctionDeclaration, GenerateContentConfig, GenerateContentResponse, GoogleGenAI, ThinkingLevel } from '@google/genai';

import { InstrumentationEventType } from '../lib/instrumentation.js';
import type { TokenUsage } from '../lib/token-counting/types.js';
import { toolParametersSchema } from '../lib/tool-schema.js';

import BaseLLMExecutor from "./BaseLLMExecutor.js";
import type { Message, MessageAttachments, NormalMessage, Response, StreamingChunk, Tool, ToolCall, ToolCallMessage, ToolMessage } from "./LLMExecutor.js";

/** Schema keywords Gemini's function declarations take (an OpenAPI 3.0 subset). */
const GEMINI_SCHEMA_KEYS = new Set([
    'type', 'format', 'title', 'description', 'nullable', 'enum', 'items', 'properties', 'required',
    'minItems', 'maxItems', 'minProperties', 'maxProperties', 'minimum', 'maximum', 'minLength', 'maxLength',
    'pattern', 'default', 'example', 'anyOf', 'propertyOrdering',
]);

/**
 * A JSON schema as Gemini accepts it: unknown keywords (`additionalProperties`,
 * `$schema`, `const`, ...) dropped at every level, `oneOf` read as `anyOf`, and
 * a type list with "null" in it written as one type plus `nullable`.
 */
export function geminiSchema(schema: unknown): unknown {
    if (Array.isArray(schema)) return schema.map(geminiSchema);
    if (!schema || typeof schema !== 'object') return schema;
    const source = schema as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(source)) {
        if (key === 'oneOf' && !('anyOf' in source)) {
            out.anyOf = geminiSchema(value);
        } else if (key === 'type' && Array.isArray(value)) {
            const types = value.filter((t) => t !== 'null');
            if (types.length !== value.length) out.nullable = true;
            if (types.length === 1) out.type = types[0];
            else if (types.length > 1) out.anyOf = types.map((type) => ({ type }));
        } else if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
            out.properties = Object.fromEntries(Object.entries(value).map(([name, prop]) => [name, geminiSchema(prop)]));
        } else if (GEMINI_SCHEMA_KEYS.has(key)) {
            out[key] = key === 'items' || key === 'anyOf' ? geminiSchema(value) : value;
        }
    }
    return out;
}

/** One reply as it comes in, streamed or whole. */
interface GeminiTurn {
    content: string;
    thinking: string;
    toolCalls?: ToolCall[];
    usage?: GenerateContentResponse['usageMetadata'];
}

export default class GeminiLLMExecutor extends BaseLLMExecutor {
    protected geminiClient: GoogleGenAI;
    private static DEFAULT_MODEL = "gemini-2.5-flash";

    constructor(apiKey?: string) {
        super();
        this.geminiClient = new GoogleGenAI({
            apiKey: apiKey ?? process.env.GEMINI_API_KEY ?? "no-key-provided",
        });
        this.setStreamStallTimeout(undefined);
    }

    protected endpointUrl(): string {
        return 'https://generativelanguage.googleapis.com';
    }

    private thinkingConfig(): GenerateContentConfig['thinkingConfig'] {
        const effort = this.params?.reasoning_effort;
        return { includeThoughts: !!effort, ...(effort ? { thinkingLevel: effort.toUpperCase() as ThinkingLevel } : {}) };
    }

    protected async oneShot(system: string, user: string, maxTokens: number, signal?: AbortSignal): Promise<string | undefined> {
        const response = await this.geminiClient.models.generateContent({
            model: this.params?.model ?? GeminiLLMExecutor.DEFAULT_MODEL,
            contents: [{
                role: 'user',
                parts: [{ text: user }],
            }],
            config: {
                systemInstruction: { text: system },
                maxOutputTokens: maxTokens,
                ...(signal ? { abortSignal: signal } : {}),
                thinkingConfig: this.thinkingConfig(),
            },
        });
        const parts = response.candidates?.[0]?.content?.parts ?? [];
        const text = parts.filter((part) => !part.thought && typeof part.text === 'string').map((part) => part.text).join('');
        return text || undefined;
    }

    protected async performExecute(prompt: string, attachments?: MessageAttachments): Promise<Response> {
        this.checkForInterruption();
        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { prompt, streaming: false }, emitter: this.getName() });
        try {
            this.messages.push(this.userTurnMessage(prompt, attachments));
            const parsedResponse = await this.runRequest(null);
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
            const response = await this.runRequest(chunkHandler);
            this.resetAbortController();
            return response;
        } catch (error) {
            const failure = this.asInterruptError(error);
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { error: failure === error ? error : (failure as Error).message, streaming: true }, emitter: this.getName() });
            throw failure;
        }
    }

    /** The request settings, the signal included: an interrupt aborts the request in flight. */
    private requestConfig(signal: AbortSignal): GenerateContentConfig {
        const toolsToUse = this.getTools();
        const useStandardTools = toolsToUse.length > 0 && !this.getAlternateToolProvider();
        const system = this.getSystemPrompt();
        return {
            ...(this.params?.temperature !== undefined && { temperature: this.params.temperature }),
            ...(this.params?.top_p !== undefined && { topP: this.params.top_p }),
            ...(this.params?.top_k !== undefined && { topK: this.params.top_k }),
            ...(system && { systemInstruction: { text: system } }),
            ...(useStandardTools && { tools: [{ functionDeclarations: toolsToUse.map(t => this.toGeminiTool(t)) }] }),
            thinkingConfig: this.thinkingConfig(),
            abortSignal: signal,
        };
    }

    /**
     * Fold one response (a streamed chunk or a whole reply) into the turn and
     * return what it adds: text, and the reasoning Gemini returns as parts
     * marked `thought`. A function call comes whole in one part, without an id
     * of its own, so one is made; its `thoughtSignature` is kept to go back with it.
     */
    private readParts(response: GenerateContentResponse, turn: GeminiTurn): { delta: string; reasoning_delta: string } {
        let delta = '';
        let reasoning_delta = '';
        if (response.usageMetadata) turn.usage = response.usageMetadata;
        for (const part of response.candidates?.[0]?.content?.parts ?? []) {
            if (part.text) {
                if (part.thought) {
                    turn.thinking += part.text;
                    reasoning_delta += part.text;
                } else {
                    turn.content += part.text;
                    delta += part.text;
                }
            }
            if (part.functionCall) {
                const name = part.functionCall.name || 'unknown_function';
                (turn.toolCalls ??= []).push({
                    id: this.ensureToolCallId(part.functionCall.id),
                    name,
                    arguments: this.parseToolArguments(name, part.functionCall.id, part.functionCall.args),
                    ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
                });
            }
        }
        return { delta, reasoning_delta };
    }

    protected async sendRequest(chunkHandler: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        const turn = chunkHandler ? await this.streamTurn(chunkHandler) : await this.completeTurn();
        return {
            content: turn.content,
            thinking: turn.thinking || undefined,
            tool_calls: turn.toolCalls,
            ...(turn.usage ? { rawApiResponse: { usageMetadata: turn.usage } } : {}),
        };
    }

    private async streamTurn(chunkHandler: (chunk: StreamingChunk) => void): Promise<GeminiTurn> {
        const fresh = (): GeminiTurn => ({ content: '', thinking: '' });
        let turn = fresh();
        const stream = this.resettableHandler(chunkHandler);
        let attempts = 0;
        await this.sendWithRetry(async (signal) => {
            if (attempts++ > 0) stream.reset();
            turn = fresh();
            await this.readStream(
                signal,
                (watched) => this.geminiClient.models.generateContentStream({
                    model: this.params?.model ?? GeminiLLMExecutor.DEFAULT_MODEL,
                    contents: this.convertMessagesToGeminiFormat(this.prepareMessageHistory()),
                    config: this.requestConfig(watched),
                }),
                (chunk) => {
                    const told = this.readParts(chunk, turn);
                    stream.handler({ ...told, finishReason: chunk.candidates?.[0]?.finishReason ?? null });
                },
                () => ({ contentChars: turn.content.length, thinkingChars: turn.thinking.length, toolCallCount: turn.toolCalls?.length ?? 0 }),
            );
        }, { label: 'Gemini request' });
        return turn;
    }

    private async completeTurn(): Promise<GeminiTurn> {
        const turn: GeminiTurn = { content: '', thinking: '' };
        const reply = await this.sendWithRetry((signal) => this.geminiClient.models.generateContent({
            model: this.params?.model ?? GeminiLLMExecutor.DEFAULT_MODEL,
            contents: this.convertMessagesToGeminiFormat(this.prepareMessageHistory()),
            config: this.requestConfig(signal),
        }), { label: 'Gemini request' });
        // A reply without candidates reads as an empty one, so the empty-response retry applies.
        this.readParts(reply, turn);
        return turn;
    }

    /** The next reply, recorded with its usage, then its tool round. */
    private async runRequest(chunkHandler: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        const response = await this.nextReply(chunkHandler);
        this.recordAssistantTurn(response);
        await this.updateTokenUsageFromApiResponse(response.rawApiResponse);
        if (chunkHandler) {
            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response, streaming: true }, emitter: this.getName() });
        }
        if (this.autoPerformTool && response.tool_calls) {
            return this.runToolRound(response, () => this.runRequest(chunkHandler));
        }
        return response;
    }

    protected extractTokenUsage(apiResponse: unknown): TokenUsage | null {
        const usage = (apiResponse as { usageMetadata?: GenerateContentResponse['usageMetadata'] } | null | undefined)?.usageMetadata;
        if (!usage || typeof usage.promptTokenCount !== 'number') return null;
        const inputTokens = usage.promptTokenCount;
        const outputTokens = (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0);
        return {
            inputTokens,
            outputTokens,
            totalTokens: usage.totalTokenCount ?? inputTokens + outputTokens,
            timestamp: new Date(),
            model: this.getModel() || undefined,
        };
    }

    toGeminiTool(t: Tool): FunctionDeclaration {
        return {
            name: t.name,
            description: t.description,
            parameters: geminiSchema(toolParametersSchema(t)) as FunctionDeclaration['parameters'],
        };
    }

    private convertMessagesToGeminiFormat(messages: Message[]): any[] {
        const contents: any[] = [];
        // Gemini answers a call by its function's name: the names of the calls seen so far, by id.
        const callNames = new Map<string, string>();

        for (const message of messages) {
            switch (message.role) {
                case "system":
                    // Gemini uses systemInstruction instead of system messages in contents
                    break;
                case "user": {
                    const userParts: any[] = [{ text: message.content }];
                    for (const img of (message as NormalMessage).images ?? []) {
                        userParts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
                    }
                    // Gemini accepts audio the same way as images — inlineData
                    // with an audio/* mimeType.
                    for (const clip of (message as NormalMessage).audio ?? []) {
                        userParts.push({ inlineData: { mimeType: clip.mimeType, data: clip.data } });
                    }
                    contents.push({ role: "user", parts: userParts });
                    break;
                }
                case "assistant": {
                    const assistantMessage: any = {
                        role: "model",
                        parts: [],
                    };

                    // Gemini represents reasoning as a part with `thought: true`.
                    const thinking = (message as NormalMessage | ToolCallMessage).thinking;
                    if (thinking) {
                        assistantMessage.parts.push({ text: thinking, thought: true });
                    }

                    if ((message as NormalMessage).content) {
                        assistantMessage.parts.push({ text: (message as NormalMessage).content });
                    }

                    for (const toolCall of (message as ToolCallMessage).tool_calls ?? []) {
                        if (toolCall.id) callNames.set(toolCall.id, toolCall.name);
                        assistantMessage.parts.push({
                            functionCall: { name: toolCall.name, args: toolCall.arguments ?? {} },
                            ...(toolCall.signature ? { thoughtSignature: toolCall.signature } : {}),
                        });
                    }

                    contents.push(assistantMessage);
                    break;
                }
                case "tool": {
                    const toolMessage = message as ToolMessage;
                    const toolParts: any[] = [{
                        functionResponse: {
                            name: callNames.get(toolMessage.tool_call_id) ?? "function_call",
                            response: { result: message.content }
                        }
                    }];
                    // Gemini accepts inline image parts in the same user
                    // turn as the functionResponse, so a tool screenshot
                    // is delivered as vision content right after its result.
                    for (const img of toolMessage.images ?? []) {
                        toolParts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
                    }
                    contents.push({ role: "user", parts: toolParts });
                    break;
                }
                default:
                    throw new Error(`Unknown role: ${message.role}`);
            }
        }
        return contents;
    }
}
