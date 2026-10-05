import { Mistral } from '@mistralai/mistralai';
import type { ChatCompletionRequestMessage } from '@mistralai/mistralai/models/components/chatcompletionrequest.js';
import { ChatCompletionResponse } from '@mistralai/mistralai/models/components/chatcompletionresponse.js';
import { FunctionT } from '@mistralai/mistralai/models/components/function.js';
import { ToolCall as MistralToolCall } from '@mistralai/mistralai/models/components/toolcall.js';

import { getToolUse } from "../lib/extract.js";
import { InstrumentationEventType } from '../lib/instrumentation.js';
import type { TokenUsage } from '../lib/token-counting/types.js';
import { EnvService } from '../services/EnvService.js';

import BaseLLMExecutor, { COMPACTION_SYSTEM_PROMPT, COMPACTION_USER_PROMPT_PREFIX } from './BaseLLMExecutor.js';
import type { Message, NormalMessage, Response, Tool, ToolCall, ToolCallMessage, ToolExecutionResult, ToolMessage } from './LLMExecutor.js';

type MistralMessage = ChatCompletionRequestMessage & { reasoning_content?: string };




export default class MistralLLMExecutor extends BaseLLMExecutor {
    protected mistralClient: Mistral;

    private toMistralTool(tool: Tool): { type: "function", function: FunctionT } {
        // Convert the tool to the format expected by Mistral
        return {
            type: "function",
            function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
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

    protected async requestCompactionSummary(transcript: string): Promise<string | undefined> {
        const response = await this.mistralClient.chat.complete({
            model: this.params.model || 'mistral-large-latest',
            messages: [
                { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
                { role: 'user', content: COMPACTION_USER_PROMPT_PREFIX + transcript },
            ],
            maxTokens: 2000,
        });
        return (await this.toResponse(response)).content;
    }

    protected async performExecute(prompt: string, _attachments?: import("./LLMExecutor.js").MessageAttachments): Promise<Response> {
        // NOTE: the Mistral converter emits text-only message content, so
        // image/audio attachments are not forwarded to the model here (would
        // require Pixtral-style content chunks). The connection's probed
        // `modalities` therefore records image/audio as unsupported for this
        // provider, and the executor's modality gate strips the content with
        // a note before it reaches this method.
        // Check for interruption before starting
        this.checkInterruptionAtStart();
        
        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { prompt }, emitter: this.getName() });
        try {
            const messagesToSend: Message[] = [];
            if (this.getSystemPrompt()) {
                messagesToSend.push({ role: "system", content: this.getSystemPrompt()! });
            }
            messagesToSend.push(...this.getDispatchableMessages());

            this.messages.push({ role: 'user', content: prompt });
            messagesToSend.push({ role: 'user', content: prompt });

            const formattedMessages = this.convertMessagesToMistralFormat(messagesToSend);

            const toolsToUse = this.getTools();
            const useStandardTools = toolsToUse.length > 0 && !this.getAlternateToolProvider();
            const response = await this.mistralClient.chat.complete({
                model: this.params.model || 'mistral-large-latest',
                messages: formattedMessages,
                temperature: this.params.temperature,
                maxTokens: this.params.max_completion_tokens || 128000,
                topP: this.params.top_p,
                frequencyPenalty: this.params.frequency_penalty,
                ...(useStandardTools ? { tools: toolsToUse.map(t => this.toMistralTool(t)) } : {})
            });

            const parsedResponse = await this.toResponse(response);
            this.recordAssistantResponse(parsedResponse);

            // Reset abort controller on successful completion
            this.resetAbortController();

            this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response: parsedResponse }, emitter: this.getName() });

            // Token usage: use provider usage if present, otherwise estimate from messages
            await this.updateTokenUsageFromApiResponse(response as any);
            if (!this.getCurrentTokenUsage()) {
                await this.updateTokenUsageFromMessages(messagesToSend);
            }

            if (this.autoPerformTool && parsedResponse.tool_calls) {
                return await this.handleToolCalls(parsedResponse, null);
            }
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
protected async performExecuteStreaming(
    prompt: string,
    chunkHandler: (chunk: import("./LLMExecutor.js").StreamingChunk) => void,
    _attachments?: import("./LLMExecutor.js").MessageAttachments
): Promise<Response> {
    // See performExecute: Mistral renders text-only; attachments are dropped
    // here and stripped with a note by the modality gate upstream.
    // Check for interruption before starting
    this.checkInterruptionAtStart();
    
    this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { prompt, streaming: true }, emitter: this.getName() });
    try {
        const messagesToSend: Message[] = [];
        if (this.getSystemPrompt()) {
            messagesToSend.push({ role: "system", content: this.getSystemPrompt()! });
        }
        messagesToSend.push(...this.getDispatchableMessages());

        this.messages.push({ role: 'user', content: prompt });
        messagesToSend.push({ role: 'user', content: prompt });

        const formattedMessages = this.convertMessagesToMistralFormat(messagesToSend);
        const toolsToUse = this.getTools();
        const useStandardTools = toolsToUse.length > 0 && !this.getAlternateToolProvider();

        const stream = await this.mistralClient.chat.stream({
            model: this.params.model || 'mistral-large-latest',
            messages: formattedMessages,
            temperature: this.params.temperature,
            maxTokens: this.params.max_completion_tokens || 64000,
            topP: this.params.top_p,
            frequencyPenalty: this.params.frequency_penalty,
            ...(useStandardTools ? { tools: toolsToUse.map(t => this.toMistralTool(t)) } : {})
        });

        let content = "";
        let finishReason: string | null = null;
        let tool_calls: ToolCall[] | undefined = undefined;
        let thinking: string | undefined = undefined;

        for await (const chunk of stream) {
            // Check for interruption during streaming
            this.checkForInterruption();
            
            for (const choice of chunk.data.choices) {
                // Handle content (string or array)
                let delta = "";
                if (typeof choice.delta.content === "string") {
                    delta = choice.delta.content;
                } else if (Array.isArray(choice.delta.content)) {
                    delta = choice.delta.content.map((c) => (c as { text: string }).text ?? "").join("");
                }
                if (delta) content += delta;

                finishReason = choice.finishReason ?? null;

                // Tool calls (if any)
                if (choice.delta.toolCalls) {
                    tool_calls = choice.delta.toolCalls.map((toolCall: MistralToolCall) => ({
                        // Synthesise a unique id when the server omits one
                        // (a bare empty/undefined id collides across turns and
                        // clobbers the Execution Log + tool-message pairing).
                        id: this.ensureToolCallId(toolCall.id),
                        name: toolCall.function.name,
                        arguments: typeof toolCall.function.arguments === "object"
                            ? toolCall.function.arguments
                            : JSON.parse(toolCall.function.arguments),
                    }));
                }

                chunkHandler({ delta, finishReason });
            }
        }

        // Extract thinking if present
        if (content) {
            const extracted = this.potentiallyExtractThinking(content);
            content = extracted.content;
            thinking = extracted.thinking ?? undefined;
        }

        const response: Response = {
            content,
            thinking,
            tool_calls,
        };

        this.recordAssistantResponse(response);

        // Streaming usage: Mistral stream currently lacks explicit usage, so estimate
        await this.updateTokenUsageFromMessages(messagesToSend);

        // Reset abort controller on successful completion
        this.resetAbortController();

        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response, streaming: true }, emitter: this.getName() });

        if (this.autoPerformTool && tool_calls) {
            return await this.handleToolCalls(response, chunkHandler);
        }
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

    async registerToolResponse(tool_call_id: string, toolResponse: string): Promise<Response> {
        // Check for interruption before starting
        this.checkInterruptionAtStart();
        
        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionStarted, data: { tool_call_id, toolResponse }, emitter: this.getName() });
        try {
            const messagesToSend: Message[] = [];
            if (this.getSystemPrompt()) {
                messagesToSend.push({ role: "system", content: this.getSystemPrompt()! });
            }
            messagesToSend.push(...this.getDispatchableMessages());

            const formattedMessages = this.convertMessagesToMistralFormat(messagesToSend);

            const toolsToUse = this.getTools();
            const useStandardTools = toolsToUse.length > 0 && !this.getAlternateToolProvider();
            const response = await this.mistralClient.chat.complete({
                model: this.params.model || 'mistral-large-latest',
                messages: formattedMessages,
                temperature: this.params.temperature,
                maxTokens: this.params.max_completion_tokens || 64000,
                topP: this.params.top_p,
                frequencyPenalty: this.params.frequency_penalty,
                ...(useStandardTools ? { tools: toolsToUse.map(t => this.toMistralTool(t)) } : {})
            });

            const parsedResponse = await this.toResponse(response);
            this.recordAssistantResponse(parsedResponse);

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

    private convertMessagesToMistralFormat(messages: Message[]): MistralMessage[] {
        return messages.filter(msg => msg.role !== 'developer').map((msg) => {
            switch (msg.role) {
                case 'system':
                    return { role: 'system', content: msg.content };
                case 'user':
                    return { role: 'user', content: msg.content };
                case 'assistant': {
                    const assistant = msg as NormalMessage | ToolCallMessage;
                    const entry: MistralMessage = {
                        role: 'assistant',
                        content: assistant.content ?? '',
                    };
                    if ('tool_calls' in assistant) {
                        entry.toolCalls = assistant.tool_calls.map(toolCall => ({
                            id: toolCall.id,
                            type: 'function',
                            function: {
                                name: toolCall.name,
                                arguments: toolCall.arguments,
                            },
                        }));
                    }
                    // Mistral's reasoning models echo back `reasoning_content` on
                    // assistant messages; the typed return signature here is
                    // narrowed but the SDK forwards extra fields to the API.
                    const thinking = assistant.thinking;
                    if (thinking) entry.reasoning_content = thinking;
                    return entry;
                }
                case 'tool':
                    return {
                        role: 'tool',
                        content: msg.content,
                        toolCallId: (msg as ToolMessage).tool_call_id,
                    };
                default:
                    throw new Error(`Unknown role: ${msg.role}`);
            }
        });
    }

    async toResponse(response: ChatCompletionResponse): Promise<Response> {
        const message = response.choices?.[0]?.message;
        const { content, thinking } = this.potentiallyExtractThinking(message?.content as string ?? "");
        const retVal: Response = {
            content: content,
            thinking: thinking ?? undefined,
            tool_calls: message?.toolCalls?.map((toolCall) => {
                return {
                    id: this.ensureToolCallId(toolCall.id),
                    name: toolCall.function.name,
                    arguments: toolCall.function.arguments instanceof Object ? toolCall.function.arguments : JSON.parse(toolCall.function.arguments),
                };
            })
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

    private async handleToolCalls(parsedResponse: Response, chunkHandler: ((chunk: import("./LLMExecutor.js").StreamingChunk) => void) | null): Promise<Response> {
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

        const messagesToSend = this.prepareMessageHistory();
        const formattedMessages = this.convertMessagesToMistralFormat(messagesToSend);
        return chunkHandler
            ? await this.doExecPromptStreaming(formattedMessages, chunkHandler)
            : await this.doExecPrompt(formattedMessages);
    }

    private async doExecPrompt(messages: MistralMessage[]) {
        const toolsToUse = this.getTools();
        const useStandardTools = toolsToUse.length > 0 && !this.getAlternateToolProvider();
        const response = await this.mistralClient.chat.complete({
            model: this.params.model || 'mistral-large-latest',
            messages: messages,
            temperature: this.params.temperature,
            maxTokens: this.params.max_completion_tokens || 64000,
            topP: this.params.top_p,
            frequencyPenalty: this.params.frequency_penalty,
            ...(useStandardTools ? { tools: toolsToUse.map(t => this.toMistralTool(t)) } : {})
        });

        const parsedResponse = await this.toResponse(response);
        this.recordAssistantResponse(parsedResponse);

        // Non-streaming internal helper: track usage from provider or estimate
        await this.updateTokenUsageFromApiResponse(response as any);
        if (!this.getCurrentTokenUsage()) {
            await this.updateTokenUsageFromMessages(this.prepareMessageHistory());
        }

        if (this.autoPerformTool && parsedResponse.tool_calls) {
            return await this.handleToolCalls(parsedResponse, null);
        }
        return parsedResponse;
    }

    private async doExecPromptStreaming(
        messages: MistralMessage[],
        chunkHandler: (chunk: import("./LLMExecutor.js").StreamingChunk) => void
    ): Promise<Response> {
        const toolsToUse = this.getTools();
        const useStandardTools = toolsToUse.length > 0 && !this.getAlternateToolProvider();

        const stream = await this.mistralClient.chat.stream({
            model: this.params.model || 'mistral-large-latest',
            messages: messages,
            temperature: this.params.temperature,
            maxTokens: this.params.max_completion_tokens || 64000,
            topP: this.params.top_p,
            frequencyPenalty: this.params.frequency_penalty,
            ...(useStandardTools ? { tools: toolsToUse.map(t => this.toMistralTool(t)) } : {})
        });

        let content = "";
        let finishReason: string | null = null;
        let tool_calls: ToolCall[] | undefined = undefined;
        let thinking: string | undefined = undefined;

        for await (const chunk of stream) {
            // Check for interruption during streaming
            this.checkForInterruption();
            
            for (const choice of chunk.data.choices) {
                // Handle content (string or array)
                let delta = "";
                if (typeof choice.delta.content === "string") {
                    delta = choice.delta.content;
                } else if (Array.isArray(choice.delta.content)) {
                    delta = choice.delta.content.map((c) => (c as { text: string }).text ?? "").join("");
                }
                if (delta) content += delta;

                finishReason = choice.finishReason ?? null;

                // Tool calls (if any)
                if (choice.delta.toolCalls) {
                    tool_calls = choice.delta.toolCalls.map((toolCall: MistralToolCall) => ({
                        // Synthesise a unique id when the server omits one
                        // (a bare empty/undefined id collides across turns and
                        // clobbers the Execution Log + tool-message pairing).
                        id: this.ensureToolCallId(toolCall.id),
                        name: toolCall.function.name,
                        arguments: typeof toolCall.function.arguments === "object"
                            ? toolCall.function.arguments
                            : JSON.parse(toolCall.function.arguments),
                    }));
                }

                chunkHandler({ delta, finishReason });
            }
        }

        // Extract thinking if present
        if (content) {
            const extracted = this.potentiallyExtractThinking(content);
            content = extracted.content;
            thinking = extracted.thinking ?? undefined;
        }

        const response: Response = {
            content,
            thinking,
            tool_calls,
        };

        this.recordAssistantResponse(response);

        if (this.autoPerformTool && tool_calls) {
            return await this.handleToolCalls(response, chunkHandler);
        }
        return response;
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
