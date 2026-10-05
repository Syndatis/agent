import { GenerateContentConfig, GoogleGenAI, ThinkingLevel } from '@google/genai';

import { InstrumentationEventType } from '../lib/instrumentation.js';

import BaseLLMExecutor, { COMPACTION_SYSTEM_PROMPT, COMPACTION_USER_PROMPT_PREFIX } from "./BaseLLMExecutor.js";
import type { Message, MessageAttachments, NormalMessage, Response, StreamingChunk, Tool, ToolCall, ToolCallMessage, ToolExecutionResult, ToolMessage } from "./LLMExecutor.js";

export default class GeminiLLMExecutor extends BaseLLMExecutor {
    protected geminiClient: GoogleGenAI;
    protected disallowEmptyContent: boolean = false;
    private static DEFAULT_MODEL = "gemini-2.5-flash";

    constructor(apiKey?: string) {
        super();
        this.geminiClient = new GoogleGenAI({
            apiKey: apiKey ?? process.env.GEMINI_API_KEY ?? "no-key-provided",
        });
    }

    private thinkingConfig(includeThoughts = false): GenerateContentConfig['thinkingConfig'] {
        const effort = this.params?.reasoning_effort;
        return { includeThoughts: includeThoughts || !!effort, ...(effort ? { thinkingLevel: effort.toUpperCase() as ThinkingLevel } : {}) };
    }

    setDisallowEmptyContent(disallow: boolean) {
        this.disallowEmptyContent = disallow;
    }

    isDisallowEmptyContent(): boolean {
        return this.disallowEmptyContent;
    }

    protected async requestCompactionSummary(transcript: string): Promise<string | undefined> {
        const response = await this.geminiClient.models.generateContent({
            model: this.params?.model ?? GeminiLLMExecutor.DEFAULT_MODEL,
            contents: [{
                role: 'user',
                parts: [{ text: COMPACTION_USER_PROMPT_PREFIX + transcript }],
            }],
            config: {
                systemInstruction: { text: COMPACTION_SYSTEM_PROMPT },
                maxOutputTokens: 2000,
                thinkingConfig: this.thinkingConfig(),
            },
        });
        return typeof response.text === 'string' ? response.text : undefined;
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
            messagesToSend.push(...this.messages);

            const userTurn = (): NormalMessage => ({
                role: "user",
                content: prompt,
                ...(attachments?.images?.length ? { images: attachments.images } : {}),
                ...(attachments?.audio?.length ? { audio: attachments.audio } : {}),
            });
            this.messages.push(userTurn());
            messagesToSend.push(userTurn());

            const convertedMessages = this.convertMessagesToGeminiFormat(messagesToSend);
            const parsedResponse = await this.doExecPrompt(convertedMessages);
            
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
            throw error;
        }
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
            messagesToSend.push(...this.messages);

            const userTurn = (): NormalMessage => ({
                role: "user",
                content: prompt,
                ...(attachments?.images?.length ? { images: attachments.images } : {}),
                ...(attachments?.audio?.length ? { audio: attachments.audio } : {}),
            });
            this.messages.push(userTurn());
            messagesToSend.push(userTurn());

            const convertedMessages = this.convertMessagesToGeminiFormat(messagesToSend);
            const response = await this.doExecPromptStreaming(convertedMessages, chunkHandler);
            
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

    private async doExecPromptStreaming(
        convertedMessages: any[],
        chunkHandler: (chunk: StreamingChunk) => void
    ): Promise<Response> {
        const toolsToUse = this.getTools();
        const useStandardTools = toolsToUse.length > 0 && !this.getAlternateToolProvider();

        // Build config with proper parameters
        const config: GenerateContentConfig = {
            // Add temperature, topP, topK from params if set
            ...(this.params?.temperature !== undefined && { temperature: this.params.temperature }),
            ...(this.params?.top_p !== undefined && { topP: this.params.top_p }),
            ...(this.params?.top_k !== undefined && { topK: this.params.top_k }),
            // Add system instruction from system prompt (convert to ContentUnion)
            ...(this.getSystemPrompt() && { systemInstruction: { text: this.getSystemPrompt()! } }),
            // Add tools if available
            ...(useStandardTools && { tools: [{ functionDeclarations: toolsToUse.map(t => this.toGeminiTool(t)) }] }),
            // Do not enable thinking by default
            thinkingConfig: this.thinkingConfig(),
        };

        const response = await this.geminiClient.models.generateContentStream({
            model: this.params?.model ?? GeminiLLMExecutor.DEFAULT_MODEL,
            contents: convertedMessages,
            config,
        });

        let content = "";
        let finishReason: string | null = null;
        let tool_calls: ToolCall[] | undefined = undefined;
        let thinking = "";

        // Buffer for tool call arguments per tool call index
        type ToolCallBuffer = { name: string, arguments: string, id?: string };
        const toolCallBuffers: Record<number, ToolCallBuffer> = {};
        let bufferIndex = 0;

        for await (const chunk of response) {
            // Check for interruption during streaming
            this.checkForInterruption();
            
            let delta = "";

            // Extract finish reason
            finishReason = chunk.candidates?.[0]?.finishReason ?? null;

            // Process all parts consistently for both text and tool calls
            if (chunk.candidates?.[0]?.content?.parts) {
                for (const part of chunk.candidates[0].content.parts) {
                    // Extract text content from this part
                    if (part.text) {
                        content += part.text;
                        delta += part.text;
                    }

                    // Handle tool calls
                    if (part.functionCall) {
                        const functionCall = part.functionCall;
                        if (!toolCallBuffers[bufferIndex]) {
                            toolCallBuffers[bufferIndex] = {
                                name: functionCall.name || "unknown_function",
                                arguments: JSON.stringify(functionCall.args || {}),
                                // Gemini function calls have no native id, and a
                                // per-turn `call_${bufferIndex}` collides across
                                // turns — clobbering the Execution Log + message
                                // pairing. Synthesise a process-unique id.
                                id: this.ensureToolCallId(undefined)
                            };
                        }
                        bufferIndex++;
                    }
                }
            }

            chunkHandler({ delta, finishReason });
        }

        // After streaming is done, process tool calls if any
        if (Object.keys(toolCallBuffers).length > 0) {
            tool_calls = [];
            for (const [, { id, name, arguments: argsStr }] of Object.entries(toolCallBuffers)) {
                let parsedArgs: any = undefined;
                if (argsStr && argsStr.trim()) {
                    try {
                        parsedArgs = JSON.parse(argsStr);
                    } catch (e) {
                        this.instrumentation?.emit({
                            type: InstrumentationEventType.PromptExecutionError,
                            data: {
                                error: `Failed to parse tool call arguments for ${name} with id ${id}: ${e instanceof Error ? e.message : String(e)}`,
                                toolCall: { id, name, arguments: argsStr }
                            },
                            emitter: this.getName()
                        });
                        parsedArgs = undefined;
                    }
                }
                tool_calls.push({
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
            thinking = extracted.thinking ?? thinking;
        }

        const responseObj: Response = {
            content,
            thinking,
            tool_calls,
        };

        if (tool_calls && tool_calls.length > 0 && !this.getAlternateToolProvider()) {
            if (this.disallowEmptyContent) {
                this.messages.push({ role: "assistant", tool_calls, content, thinking: thinking ?? undefined });
            } else {
                this.messages.push({ role: "assistant", tool_calls, content: content || undefined, thinking: thinking ?? undefined });
            }
        } else {
            this.messages.push({ role: "assistant", content, thinking: thinking ?? undefined });
        }

        this.instrumentation?.emit({ type: InstrumentationEventType.PromptExecutionFinished, data: { response: responseObj, streaming: true }, emitter: this.getName() });

        if (this.autoPerformTool && tool_calls) {
            return await this.handleToolCalls(responseObj, chunkHandler);
        }
        return responseObj;
    }

    private async doExecPrompt(convertedMessages: any[]) {
        const toolsToUse = this.getTools();
        const useStandardTools = toolsToUse.length > 0 && !this.getAlternateToolProvider();

        // Build config with proper parameters
        const config: GenerateContentConfig = {
            // Add temperature, topP, topK from params if set
            ...(this.params?.temperature !== undefined && { temperature: this.params.temperature }),
            ...(this.params?.top_p !== undefined && { topP: this.params.top_p }),
            ...(this.params?.top_k !== undefined && { topK: this.params.top_k }),
            // Add system instruction from system prompt (convert to ContentUnion)
            ...(this.getSystemPrompt() && { systemInstruction: { text: this.getSystemPrompt()! } }),
            // Add tools if available
            ...(useStandardTools && { tools: [{ functionDeclarations: toolsToUse.map(t => this.toGeminiTool(t)) }] }),
            // Enable thinking by default
            thinkingConfig: this.thinkingConfig(),
        };

        const response = await this.geminiClient.models.generateContent({
            model: this.params?.model ?? GeminiLLMExecutor.DEFAULT_MODEL,
            contents: convertedMessages,
            config,
        });
        const parsedResponse = await this.toResponse(response);

        if (parsedResponse.tool_calls && parsedResponse.tool_calls.length > 0 && !this.getAlternateToolProvider()) {
            if (this.disallowEmptyContent) {
                this.messages.push({ role: "assistant", tool_calls: parsedResponse.tool_calls, content: parsedResponse.content, thinking: parsedResponse.thinking });
            } else {
                this.messages.push({ role: "assistant", tool_calls: parsedResponse.tool_calls, content: parsedResponse.content || undefined, thinking: parsedResponse.thinking });
            }
        } else {
            this.messages.push({ role: "assistant", content: parsedResponse.content, thinking: parsedResponse.thinking });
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

        // Gemini's `function_response` parts are similarly grouped:
        // every `function_call` from the model needs a paired
        // `function_response`. Drain all tool_calls into tool messages
        // before re-prompting so parallel tool calls work end-to-end
        // (the previous per-call recursion would silently drop the
        // remaining calls and confuse the model on the next turn).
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
        const convertedMessages = this.convertMessagesToGeminiFormat(messagesToSend);
        return chunkHandler
            ? await this.doExecPromptStreaming(convertedMessages, chunkHandler)
            : await this.doExecPrompt(convertedMessages);
    }

    toGeminiTool(t: Tool): any {
        return {
            name: t.name,
            description: t.description,
            parameters: {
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

            const response = await this.geminiClient.models.generateContent({
                model: this.params?.model ?? GeminiLLMExecutor.DEFAULT_MODEL,
                contents: this.convertMessagesToGeminiFormat(messagesToSend),
                config: {
                    // Add temperature, topP, topK from params if set
                    ...(this.params?.temperature !== undefined && { temperature: this.params.temperature }),
                    ...(this.params?.top_p !== undefined && { topP: this.params.top_p }),
                    ...(this.params?.top_k !== undefined && { topK: this.params.top_k }),
                    // Add system instruction from system prompt (convert to ContentUnion)
                    ...(this.getSystemPrompt() && { systemInstruction: { text: this.getSystemPrompt()! } }),
                    // Enable thinking by default
                    thinkingConfig: this.thinkingConfig(true),
                },
            });

            const parsedResponse = await this.toResponse(response);
            this.messages.push({ role: "assistant", content: parsedResponse.content, thinking: parsedResponse.thinking });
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
        messagesToSend.push(...this.messages);
        return messagesToSend;
    }

    private convertMessagesToGeminiFormat(messages: Message[]): any[] {
        const contents: any[] = [];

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
                case "assistant":
                    const assistantMessage: any = {
                        role: "model",
                        parts: [],
                    };

                    // Gemini represents reasoning as a part with `thought: true`.
                    // Emitting one preserves chain-of-thought across turns when
                    // thinkingConfig.includeThoughts was enabled on the request
                    // that produced this message. Outside thinking-enabled flows
                    // the field is benign — non-thinking models ignore it.
                    const thinking = (message as NormalMessage | ToolCallMessage).thinking;
                    if (thinking) {
                        assistantMessage.parts.push({ text: thinking, thought: true });
                    }

                    if ((message as NormalMessage).content) {
                        assistantMessage.parts.push({ text: (message as NormalMessage).content });
                    }

                    if ((message as ToolCallMessage).tool_calls) {
                        for (const toolCall of (message as ToolCallMessage).tool_calls) {
                            assistantMessage.parts.push({
                                functionCall: {
                                    name: toolCall.name,
                                    args: toolCall.arguments
                                }
                            });
                        }
                    }

                    contents.push(assistantMessage);
                    break;
                case "tool":
                    // Gemini handles tool responses as user messages with function results
                    // Find the original function name from the message history
                    let functionName = "function_call"; // fallback
                    const toolMessage = message as ToolMessage;
                    for (let i = 0; i < messages.length; i++) {
                        const msg = messages[i];
                        if (msg.role === "assistant" && (msg as ToolCallMessage).tool_calls) {
                            const toolCall = (msg as ToolCallMessage).tool_calls.find(tc => tc.id === toolMessage.tool_call_id);
                            if (toolCall) {
                                functionName = toolCall.name;
                                break;
                            }
                        }
                    }

                    {
                        const toolParts: any[] = [{
                            functionResponse: {
                                name: functionName,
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
                    }
                    break;
                default:
                    throw new Error(`Unknown role: ${message.role}`);
            }
        }
        return contents;
    }

    async toResponse(response: any): Promise<Response> {
        if (!response.candidates || response.candidates.length === 0) {
            return {
                content: "Error: No response from Gemini API.",
                thinking: undefined,
                tool_calls: undefined,
            };
        }

        const candidate = response.candidates[0];
        let content = "";
        let tool_calls: ToolCall[] | undefined = undefined;

        if (candidate.content && candidate.content.parts) {
            for (const part of candidate.content.parts) {
                if (part.text) {
                    content += part.text;
                }
                if (part.functionCall) {
                    if (!tool_calls) tool_calls = [];
                    tool_calls.push({
                        id: `call_${tool_calls.length}`,
                        name: part.functionCall.name,
                        arguments: part.functionCall.args || {}
                    });
                }
            }
        }

        const retVal: Response = {
            content: content,
            thinking: undefined,
            tool_calls: tool_calls
        };

        return retVal;
    }
}
