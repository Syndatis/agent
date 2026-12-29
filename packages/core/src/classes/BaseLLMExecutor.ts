import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { backoffDelay, sleep } from '../lib/backoff.js';
import { endOutage, isOut, noteOutageUse, outageKey, reportOutage } from '../lib/connection-outages.js';
import { isLocalEndpoint } from '../lib/endpoint-locality.js';
import { convertToMarkdown } from '../lib/fileConverter.js';
import { appendHistory, type ArchivedRange } from '../lib/history-archive.js';
import type { Instrumentation } from '../lib/instrumentation.js';
import { InstrumentationEventType } from '../lib/instrumentation.js';
import { isConnectionUnavailable, isContextOverflowMessage, isRateLimitError, isTransientProviderError, parseContextOverflowSizes } from '../lib/provider-errors.js';
import { getSessionContext } from '../lib/session-context.js';
import { COMPACTION_SUMMARY_PREFIX, isCompactionSummary, TikTokenService } from "../lib/token-counting/TikTokenService.js";
import {
    TokenCalibrationStore,
    getSharedTokenCalibrationStore,
} from "../lib/token-counting/TokenCalibrationStore.js";
import type { TokenUsage, ContextLimitCheck, ContextCondensationResult } from "../lib/token-counting/types.js";
import { getToolAbortSignal, runWithToolAbortSignal } from '../lib/tool-abort.js';
import { mapToolCalls } from '../lib/tool-batch.js';
import { runAsToolCaller } from '../lib/tool-caller.js';
import { authorizeToolCall } from '../lib/tool-permissions.js';
import { toolParametersSchema } from '../lib/tool-schema.js';
import { recoveryPrompt, resumePoint } from '../lib/turn-recovery.js';
import { getEffectiveWorkingDirectory } from '../lib/working-directory.js';
import { FileService } from '../services/FileService.js';
import type { ConnectionModalities, RetryPolicy } from '../types/connection.js';
import type {
    SegmentTokenHint,
    HistoryTokenComputationInput,
    TokenMergeConfig
} from "../types/tokenUsage.js";
import {
    DEFAULT_MERGE_CONFIG
} from "../types/tokenUsage.js";

import type { AlternateToolProvider, AutoToolRoundState, LLMExecutor, LLMParams, LoopGuardReason, Message, MessageAttachments, MessageImage, NormalMessage, Response, SteeredMessage, Tool, ToolCall, ToolExecutionResult, ToolFilterResponse, StreamingChunk } from "./LLMExecutor.js";
import { steeredMessageText } from "./LLMExecutor.js";

/** The retry policy an executor uses until its connection sets one. */
export const DEFAULT_PROVIDER_RETRY_POLICY: RetryPolicy = {
    maxRetries: 3,
    initialDelay: 2000,
    maxDelay: 10000,
    backoffMultiplier: 2,
    useJitter: true,
};

/**
 * A 429 is usually a per-minute quota, so a provider that asks for it waits
 * it out over most of a minute instead of the connection's policy, which
 * gives up after a few seconds.
 */
const RATE_LIMIT_POLICY: RetryPolicy = { maxRetries: 6, initialDelay: 4_000, maxDelay: 60_000, backoffMultiplier: 2, useJitter: true };

/** How a provider's request loop retries, beside the connection's policy. */
export interface SendOptions {
    /** Names the request in the retry notice ("Streaming request failed (...)"). */
    label?: string;
    /** False once the reply has begun and must not be asked for again. */
    canRetry?: () => boolean;
    /** Rebuild the request after an overflow compaction shrank the history. */
    afterCompaction?: () => void;
    /** Wait out a 429 over most of a minute (see RATE_LIMIT_POLICY). */
    waitOutRateLimits?: boolean;
    /** Jitter range for the backoff (default ×0.5–1.5). */
    jitter?: readonly [number, number];
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What an executor knows of its connection's fallback; `ConnectionService.createExecutor` supplies it. */
export interface FailoverSource {
    id: string;
    name: string;
    /** The fallback as the connections are saved now, or null when none can be used. */
    route(): Promise<FailoverRoute | null>;
}

export interface FailoverRoute {
    /** The user deactivated the connection: only the fallback answers, and nothing tests it. */
    inactive: boolean;
    name: string;
    /** Changes when the fallback or its settings do. */
    version: string;
    build(): Promise<BaseLLMExecutor>;
}

/**
 * The compaction prompts. The compaction LLM call is a separate one-shot
 * request (no system prompt, no tools, no parent history) so it cannot
 * re-enter the executor's compaction path and overflow again.
 */
const COMPACTION_SYSTEM_PROMPT =
    "You are a context-compaction summariser for an autonomous LLM agent. " +
    "You will receive a transcript of an in-progress agent conversation " +
    "(user turns, assistant turns, tool calls, tool results). Produce a " +
    "DENSE FACTUAL SUMMARY of what has happened so far that the same agent " +
    "could read on its next turn and continue working without losing the " +
    "thread. Preserve:\n" +
    "  - The current goal / task the user asked for.\n" +
    "  - Decisions, hypotheses, and answers the agent has already produced.\n" +
    "  - Tool calls that were made, the inputs that mattered, and the key " +
    "outputs (paths, identifiers, error messages, line numbers).\n" +
    "  - Open questions, blockers, or follow-ups the agent flagged for itself.\n" +
    "Drop verbose tool dumps, redundant chitchat, and exploratory dead-ends " +
    "the agent already ruled out. Stay under 1500 tokens. Reply with the " +
    "summary text only — no preamble, no headings, no markdown formatting " +
    "unless it carries information.";

const COMPACTION_USER_PROMPT_PREFIX =
    "TRANSCRIPT TO SUMMARISE (oldest first). Write the dense summary now:\n\n";

/**
 * How many times a completion may come back empty before the run is failed.
 * An occasional empty completion is a provider hiccup worth retrying; a run of
 * them is a real fault the user has to see rather than a silently-ended turn.
 */
export const EMPTY_RESPONSE_ATTEMPTS = 3;

/** Raised once a provider has returned nothing `EMPTY_RESPONSE_ATTEMPTS` times. */
export class EmptyResponseError extends Error {
    constructor(readonly attempts: number) {
        super(`Provider returned an empty response ${attempts} times`);
        this.name = 'EmptyResponseError';
    }
}

/**
 * Group transcript lines into chunks of at most `maxChars`, in order. A line
 * longer than that is split across chunks rather than dropped.
 */
export function chunkTranscript(lines: string[], maxChars: number): string[] {
    const chunks: string[] = [];
    let current = '';
    const flush = () => { if (current) { chunks.push(current); current = ''; } };
    for (const line of lines) {
        if (line.length > maxChars) {
            flush();
            for (let i = 0; i < line.length; i += maxChars) chunks.push(line.slice(i, i + maxChars));
            continue;
        }
        if (current && current.length + 1 + line.length > maxChars) flush();
        current = current ? `${current}\n${line}` : line;
    }
    flush();
    return chunks.length ? chunks : [''];
}

/** Per-turn bookkeeping that must not leak from one prompt into the next. */
/**
 * The no-progress watchdog's memory for one turn. A turn may run any number of
 * tool rounds; what ends it is a lack of new information, not a count.
 */
interface ProgressState {
    /** (call, result) pairs already seen, hashed. */
    seen: Set<string>;
    /** How often each seen pair has come back since something last was new. */
    revisits: Map<string, number>;
    /** The last call's count in `revisits`; 0 when it was new. */
    lastRevisits: number;
    /**
     * How often each long result text has come back this turn, whatever came in
     * between. An edit that changes nothing visible and a rebuild that reports
     * the same error are a loop even though every call's arguments differ, which
     * is what a model fixing one error after another looks like until it stops
     * making progress.
     */
    results: Map<string, number>;
    /** The last call's count in `results`; 0 when its result had not come back before. */
    lastResultRepeat: number;
    /** Consecutive calls that threw, were refused, were denied or returned a failure. */
    failures: number;
    /** Tool rounds this turn has run. */
    rounds: number;
}

interface TurnState {
    /**
     * Name of the tool whose success ended the turn (see
     * `ToolExecutionResult.endsTurn`); consumed once the batch that contained
     * it is answered.
     */
    endRequestedBy: string | null;
    /** The tool whose repeats made the loop guard end the turn. */
    loopStoppedBy: string | null;
    /** Why the loop guard ended the turn, for the caller's follow-up. */
    loopStopReason: LoopGuardReason | null;
    /** What the no-progress watchdog has seen this turn. */
    progress: ProgressState;
    /** Consecutive dispatches of one tool that each returned only a short result. */
    streak: { name: string; count: number };
    /** Set when a follow-up compaction could not get under the trigger. */
    followUpCompactionStuck: boolean;
}

export default abstract class BaseLLMExecutor implements LLMExecutor {
    protected messages: Message[] = [];

    /**
     * Return `this.messages` with any role:'system' entries removed,
     * for splatting into a dispatch payload. The system prompt lives
     * exclusively on `this.systemPrompt` (prepended once at index 0
     * of the wire payload). Stray role:'system' entries inside
     * `messages` would land mid-list and trip the Jinja "System
     * message must be at the beginning" guard.
     *
     * Belt-and-suspenders alongside the condensation-time scrub —
     * even if some future code path adds a system message to
     * `messages`, dispatch stays safe. Warns once per scrub so the
     * upstream regression is visible in logs.
     */
    protected getDispatchableMessages(): Message[] {
        const stray = this.messages.filter((m) => m.role === 'system').length;
        if (stray > 0) {
            console.warn(
                `[BaseLLMExecutor] Stripped ${stray} stray system message(s) from dispatch payload (system prompt belongs on systemPrompt, not in messages).`,
            );
            return this.messages.filter((m) => m.role !== 'system');
        }
        return this.messages;
    }
    protected name: string = "LLM Executor";
    protected params: LLMParams = {};
    protected tools: Tool[] = [];
    protected autoPerformTool = false;
    private autoToolRoundLimit: number | null = null;
    private autoToolRoundCount = 0;
    /** The running turn's bookkeeping; see {@link runTurn}. */
    private turnState: TurnState = BaseLLMExecutor.freshTurnState();

    private static freshTurnState(): TurnState {
        return {
            endRequestedBy: null,
            loopStoppedBy: null,
            loopStopReason: null,
            progress: {
                seen: new Set(), revisits: new Map(), lastRevisits: 0,
                results: new Map(), lastResultRepeat: 0, failures: 0, rounds: 0,
            },
            streak: { name: '', count: 0 },
            followUpCompactionStuck: false,
        };
    }
    protected systemPrompt: string | null = `The current date is ${new Date().toDateString()}. You are an LLM agent that will be tasked with performing a variety of coding, analysis, classification and other tasks.
       You will be given a set of instructions to follow. Respond to all queries as precisely as possible and follow all instructions given.
       Pay attention to your entire context and don't forget it. Plan your responses before you write them. If the user specifies an output format,
       follow the format exactly and do not deviate from it under any circumstances.`;
    protected structuredOutput: Record<string, unknown> | null = null;
    protected alternateToolProvider: AlternateToolProvider | null = null;
    protected toolUseFilter: (toolCall: ToolCall) => ToolFilterResponse = (_toolCall: ToolCall) => {
        // Check if execution has been interrupted
        if (this.isInterrupted) {
            // Return a filter response that blocks tool use but doesn't trigger new LLM calls
            return {
                allowUse: false,
                response: undefined, // Don't provide a response to avoid new LLM calls
            };
        }
        return {
            allowUse: true,
        };
    };
    protected instrumentation: Instrumentation | null = null;
    protected files: Record<string, string> = {};

    /** Monotonic counter for synthesising tool-call ids (see ensureToolCallId). */
    private autoToolCallIdCounter = 0;
    /** Instrumentation ids are ours, never provider-controlled. */
    private toolEventIdCounter = 0;

    /** Messages sent into the running turn, waiting for the next tool result to carry them. */
    private pendingSteers: SteeredMessage[] = [];
    onSteerDelivered?: (ids: string[], toolName: string) => void;

    steer(message: SteeredMessage): void {
        this.pendingSteers.push(message);
    }

    takePendingSteers(): SteeredMessage[] {
        const taken = this.pendingSteers;
        this.pendingSteers = [];
        return taken;
    }

    /**
     * `text` with the steered messages waiting for a tool result appended.
     * Not when the tool ends the turn: the model makes no further call in it,
     * so the caller sends them as the next prompt instead.
     */
    private withSteers(text: string, toolName: string, endsTurn: boolean): string {
        if (this.pendingSteers.length === 0 || endsTurn) return text;
        // Only the outermost turn's results carry them: a workflow running on
        // this executor inside a tool call (run_adhoc_workflow, delegate) is
        // a nested turn on another task, and its history is put back after
        // it. The tool call that ran it carries them when it returns.
        if (this.turnStarts.length > 1) return text;
        const taken = this.takePendingSteers();
        try {
            this.onSteerDelivered?.(taken.map((m) => m.id), toolName);
        } catch { /* a listener's failure must not cost the tool its result */ }
        return text + steeredMessageText(taken);
    }

    /**
     * Return a usable, GLOBALLY-UNIQUE tool-call id. Some models / local
     * OpenAI-compatible servers omit the id on tool calls. The old fallback
     * (the per-turn buffer index "0"/"1"/…) is NOT unique across turns: turn
     * 2's first tool call reuses id "0" from turn 1, so anything that keys by
     * id — the desktop Execution Log, and the assistant↔tool message pairing —
     * collapses successive calls onto the first one. Synthesise a
     * process-unique id instead. Must be called ONCE per tool call at parse
     * time so the assistant message and its tool result share the same id.
     */
    protected ensureToolCallId(id: unknown): string {
        if (typeof id === 'string' && id.trim().length > 0) return id;
        this.autoToolCallIdCounter += 1;
        return `call_auto_${Date.now().toString(36)}_${this.autoToolCallIdCounter}_${Math.random().toString(36).slice(2, 8)}`;
    }
    protected isInterrupted = false;
    protected interruptReason: string | null = null;
    protected abortController: AbortController | null = null;
    /** One per tool call in flight; {@link interrupt} aborts them (see lib/tool-abort). */
    private readonly toolCallAborts = new Set<AbortController>();
    /** This agent's id in the chain of callers its tool calls publish (`lib/tool-caller.ts`). */
    private readonly toolCallerId = `agent_${randomBytes(6).toString('hex')}`;

    // Token tracking: on by default, so the executor counts tokens after
    // every response and emits TokenUsageUpdated for the UI's context-usage
    // badge. Callers that want it off use `setTokenTrackingEnabled(false)`.
    protected tokenTrackingEnabled = true;
    protected maxContextSize: number | null = null;
    protected tokenService: TikTokenService;
    protected currentUsage: TokenUsage | null = null;

    // Tool response truncation — cap is per individual call. Anything
    // larger gets persisted to ~/.synagent/logs/ (see
    // persistOrTruncateToolResponse) and the inline payload becomes a
    // head + tail + marker extract. 4 000 tokens × 3 chars/token ≈
    // 12 000 chars inline; on a 130K-window model with calibration ≈
    // 1.6×, that's about 5% of the budget per tool call, so several
    // tool calls per state still leave room for prior history.
    protected maxToolResponseTokens: number = 4000;

    /**
     * Which input modalities this executor's model accepts, set from the
     * connection's probed `modalities`. `undefined` = not probed (assume
     * yes); an explicit `false` strips that content from a user turn and
     * appends a note, so the model is told rather than silently blinded.
     */
    private modalities: ConnectionModalities | undefined;

    /**
     * Record the probed input modalities (see {@link LLMExecutor.setModalities}).
     */
    setModalities(modalities: ConnectionModalities | undefined): void {
        this.modalities = modalities;
    }

    /**
     * Apply the modality gate to a user turn: content the model cannot
     * accept is dropped and a note appended to the prompt, so neither the
     * provider 400s nor the model silently misses an attachment.
     */
    protected applyModalityGate(
        prompt: string,
        attachments: MessageAttachments | undefined,
    ): { prompt: string; attachments: MessageAttachments | undefined } {
        if (!attachments) return { prompt, attachments };
        const notes: string[] = [];
        let { images, audio } = attachments;
        if (images && images.length > 0 && this.modalities?.image === false) {
            notes.push(
                `[${images.length} image(s) were attached but this model does not support image input — they were not sent.]`,
            );
            images = undefined;
        }
        if (audio && audio.length > 0 && this.modalities?.audio === false) {
            notes.push(
                `[${audio.length} audio clip(s) were attached but this model does not support audio input — they were not sent.]`,
            );
            audio = undefined;
        }
        const kept: MessageAttachments | undefined =
            images || audio
                ? { ...(images && images.length > 0 ? { images } : {}), ...(audio && audio.length > 0 ? { audio } : {}) }
                : undefined;
        const gatedPrompt =
            notes.length > 0 ? `${prompt}${prompt ? "\n\n" : ""}${notes.join("\n")}` : prompt;
        return { prompt: gatedPrompt, attachments: kept };
    }
    /** See {@link setRetryPolicy}. */
    protected retryPolicy: RetryPolicy = { ...DEFAULT_PROVIDER_RETRY_POLICY };

    /**
     * Calibration: maps our TikToken estimate to the provider's
     * actual prompt token count. Necessary because most non-OpenAI
     * models (Llama / Qwen / Mistral ...) use tokenisers
     * TikToken can't reproduce, and the raw estimate undershoots by
     * 1.2× – 1.8× — exactly the gap that lets the 75% compaction
     * trigger fire too late. The shared store persists across
     * processes via ~/.synagent/token-calibration.json.
     */
    protected calibrationStore: TokenCalibrationStore = getSharedTokenCalibrationStore();
    /**
     * Last pre-send prompt estimate, captured by `checkContextLimit`
     * (or the executor's own send path). Paired with the provider's
     * `usage.prompt_tokens` on the next response to update the
     * calibration ratio.
     */
    protected lastPromptEstimateTokens: number | null = null;

    constructor() {
        this.tokenService = new TikTokenService();
        // Fire-and-forget: a missing/malformed file just leaves the
        // store empty and the ratio defaults to 1.0 until samples
        // accumulate.
        this.calibrationStore.load().catch(() => {});
    }

    // File management methods
    async addFile(name: string, content: string | Buffer): Promise<void> {
        if (name.endsWith('.docx') || name.endsWith('.pdf') || name.endsWith('.xlsx')) {
            const bufferContent = typeof content === 'string' ? Buffer.from(content) : content;
            const textContent = await convertToMarkdown(name, bufferContent);
            this.files[name] = textContent;
        } else {
            this.files[name] = content.toString();
        }
        this.instrumentation?.emit({ 
            type: InstrumentationEventType.FileAdded, 
            data: { name, length: content.length }, emitter: this.getName()
        });
    }

    removeFile(name: string): void {
        delete this.files[name];
        this.instrumentation?.emit({ 
            type: InstrumentationEventType.FileRemoved, 
            data: { name }, emitter: this.getName()
        });
    }

    listFiles(): string[] {
        return Object.keys(this.files);
    }

    setFiles(files: Record<string, string>): void {
        this.files = { ...files };
        this.instrumentation?.emit({ 
            type: InstrumentationEventType.FilesReplaced, 
            data: Object.entries(files).map(([key, value]) => { 
                return { name: key, length: value.length }
            }),
            emitter: this.getName()
        });
    }

    clearFiles(): void {
        this.files = {};
    }

    setToolUseFilter(filter: (toolCall: ToolCall) => ToolFilterResponse): void {
        this.toolUseFilter = filter;
    }

    /**
     * Interrupt the current execution
     * @param reason Optional reason for the interruption
     */
    interrupt(reason?: string): void {
        this.isInterrupted = true;
        this.interruptReason = reason || "Execution interrupted by user";

        // Abort any in-flight requests. Until clearInterrupt, getAbortSignal
        // hands out an aborted signal, so nothing new goes out either.
        if (this.abortController) {
            this.abortController.abort(this.interruptError());
            this.abortController = null;
        }
        // And any tool call still running: the model request is not the only
        // thing a turn waits on, and a command left running keeps working
        // after the session reads idle.
        for (const controller of this.toolCallAborts) {
            controller.abort(new Error(this.interruptReason));
        }

        this.instrumentation?.emit({
            type: InstrumentationEventType.PromptExecutionError,
            data: { error: this.interruptReason },
            emitter: this.getName()
        });
    }

    /**
     * Clear the interrupt flag and reason
     */
    clearInterrupt(): void {
        this.isInterrupted = false;
        this.interruptReason = null;
        // Create a new abort controller for future requests
        this.abortController = new AbortController();
    }

    /**
     * Check if execution has been interrupted
     * @returns true if interrupted, false otherwise
     */
    isExecutionInterrupted(): boolean {
        return this.isInterrupted;
    }

    /**
     * Get the reason for interruption
     * @returns the interrupt reason or null
     */
    getInterruptReason(): string | null {
        return this.interruptReason;
    }

    /**
     * Check if execution should be interrupted and throw if so
     * This can be called periodically during long operations
     */
    checkForInterruption(): void {
        if (this.isInterrupted) throw this.interruptError();
    }

    /** The error a stopped turn ends with: the reason the interrupt gave. */
    protected interruptError(): Error {
        return new Error(this.interruptReason || "Execution interrupted by user");
    }

    setParams(params: LLMParams): void {
        this.params = { ...this.params, ...params };
    }

    getParams() {
        return this.params;
    }

    setModel(model: string) {
        this.setParams({
            model: model
        });
    }

    getModel() {
        return this.params?.model ?? null;
    }

    addMessage(message: Message): void {
        this.messages.push(message);
    }

    canUseTools(): boolean {
        return true;
    }

    addTool(tool: Tool): void {
        this.tools.push(tool);
    }

    removeTool(name: string): boolean {
        const before = this.tools.length;
        this.tools = this.tools.filter((t) => t.name !== name);
        return this.tools.length < before;
    }

    getTools(): Tool[] {
        return this.tools;
    }

    clearTools(): void {
        this.tools = [];
    }

    setAutoPerformTool(perform: boolean): void {
        this.autoPerformTool = perform;
    }

    getAutoPerformTool(): boolean {
        return this.autoPerformTool;
    }

    /**
     * Bound recursive provider -> tool -> provider follow-ups. The counter is
     * reset only when a caller installs a new limit, so a persona subagent's
     * budget spans every execute() call in that delegated run.
     */
    setAutoToolRoundLimit(limit: number | null): void {
        this.autoToolRoundLimit = limit === null
            ? null
            : Math.max(0, Math.floor(limit));
        this.autoToolRoundCount = 0;
    }

    getAutoToolRoundState(): AutoToolRoundState {
        return { limit: this.autoToolRoundLimit, count: this.autoToolRoundCount };
    }

    restoreAutoToolRoundState(state: AutoToolRoundState): void {
        this.autoToolRoundLimit = state.limit;
        this.autoToolRoundCount = Math.max(0, Math.floor(state.count));
    }

    /**
     * Claim one automatic tool round, or close every pending tool-call slot
     * with a synthetic result and return the terminal response. Keeping the
     * history structurally valid matters when an executor is inspected or
     * reused after its budget is exhausted: provider APIs reject an assistant
     * tool-call message that has no corresponding tool result.
     */
    protected beginAutoToolRound(toolCalls: ToolCall[] = []): Response | null {
        const terminationOnly = toolCalls.length > 0 && toolCalls.every(
            (call) => call.name === 'finalize' || call.name === 'give_up',
        );
        if (terminationOnly) return null;
        if (
            this.autoToolRoundLimit !== null &&
            this.autoToolRoundCount >= this.autoToolRoundLimit
        ) {
            const reason =
                `[AUTO_TOOL_LIMIT] Stopped after ${this.autoToolRoundLimit} automatic ` +
                'tool round(s). Return the partial result instead of issuing more tools.';
            this.notice('round_limit', `Stopped the agent after ${this.autoToolRoundLimit} automatic tool rounds; it was asked to return its partial result.`);
            for (const toolCall of toolCalls) {
                this.instrumentation?.emit({
                    type: InstrumentationEventType.ToolUseFiltered,
                    data: { toolCall, agentName: this.getName(), reason },
                    emitter: this.getName(),
                });
                this.recordToolResult(toolCall.id, reason);
            }
            return {
                content: reason,
                tool_calls: undefined,
                autoToolRoundLimitReached: true,
            };
        }
        this.autoToolRoundCount += 1;
        return null;
    }

    setSystemPrompt(prompt: string): void {
        this.systemPrompt = prompt;
    }

    getSystemPrompt(): string | null {
        let prompt = this.systemPrompt;
        if (this.alternateToolProvider && this.tools.length > 0) {
            prompt = (prompt ?? "") + "\n" + this.alternateToolProvider.toolsToPromptInstructions(this.tools);
        }
        
        // Append file contents to system prompt
        if (Object.keys(this.files).length > 0) {
            prompt += "\n\nAttached files:";
            for (const [name, content] of Object.entries(this.files)) {
                prompt += `\n\n*** File: ${name} ***\n${content}`;
            }
        }
        return prompt;
    }

    setStructuredOutput(schema: Record<string, unknown>): void {
        this.structuredOutput = schema;
    }

    getStructuredOutput(): Record<string, unknown> | null {
        return this.structuredOutput
    }
    
    getMessages(): Message[] {
        return this.messages;
    }

    clearMessages(): void {
        this.messages = [];
    }

    /**
     * The signal for the next provider request. While the executor is
     * interrupted it is already aborted: a follow-up or a retry asked for
     * after Stop must not go out on a fresh signal.
     */
    protected getAbortSignal(): AbortSignal {
        if (this.isInterrupted) return AbortSignal.abort(this.interruptError());
        if (!this.abortController) {
            this.abortController = new AbortController();
        }
        return this.abortController.signal;
    }

    /**
     * Reset abort controller (call after successful completion)
     */
    protected resetAbortController(): void {
        if (this.abortController) {
            this.abortController = null;
        }
    }

    /** An abort an SDK raised, as the interrupt it stands for; any other error unchanged. */
    protected asInterruptError(error: unknown): unknown {
        return error instanceof Error && error.name === 'AbortError'
            ? new Error(this.interruptReason || 'Execution aborted')
            : error;
    }

    setInstrumentation(instrumentation: Instrumentation | null): void {
        this.instrumentation = instrumentation;
    }

    getInstrumentation(): Instrumentation | null {
        return this.instrumentation;
    }

    /**
     * How a failed provider request is retried. Retries are per request,
     * inside the provider's own loop ({@link sendWithRetry}), never of a
     * whole turn: a turn re-run from its prompt would run its tools again.
     */
    setRetryPolicy(policy: RetryPolicy): void {
        this.retryPolicy = {
            maxRetries: Math.max(0, Math.floor(policy.maxRetries)),
            initialDelay: Math.max(0, policy.initialDelay),
            maxDelay: Math.max(Math.max(0, policy.initialDelay), policy.maxDelay),
            backoffMultiplier: Math.max(1, policy.backoffMultiplier),
            useJitter: policy.useJitter !== false,
        };
    }

    /**
     * Send one provider request, retrying it per the connection's policy.
     *
     * - An interrupt ends it at once, as the interrupt's own error; nothing is
     *   retried after Stop, and the backoff wait is cut short by it.
     * - `recoverFromRequestError` may ask again straight away (a dropped
     *   optional setting) without spending a retry.
     * - A context overflow is compacted for and sent again, twice at most;
     *   a compaction that shrinks nothing ends it with the provider's error.
     * - A transient failure (lib/provider-errors) is waited out and sent
     *   again, unless `canRetry` says the reply had already begun.
     */
    protected async sendWithRetry<T>(attempt: (signal: AbortSignal) => Promise<T>, options: SendOptions = {}): Promise<T> {
        let retry = 0;
        let compactions = 0;
        let attempts = 0;
        for (;;) {
            if (this.isInterrupted) throw this.interruptError();
            await this.noteRequestEstimate();
            await this.preparePrefillWindow(attempts++ > 0);
            try {
                return await attempt(this.getAbortSignal());
            } catch (error) {
                if (this.isInterrupted) throw this.interruptError();
                if (error instanceof Error && error.name === 'AbortError') throw error;
                if (this.recoverFromRequestError(error)) continue;
                // Overflow wins over the transient branch even when the
                // provider sent a 5xx (llama.cpp server's "Context size has
                // been exceeded."): waiting cannot make an over-long payload
                // fit. Once the two compaction passes are spent, surface the
                // error instead of retrying the same payload as a 5xx.
                if (options.canRetry?.() !== false && await this.looksLikeContextOverflow(error)) {
                    if (compactions >= 2) throw error;
                    compactions++;
                    if (!(await this.compactAfterOverflow(error))) throw error;
                    options.afterCompaction?.();
                    continue;
                }
                // Its fallback answers sooner than a retry would.
                if (this.failFast && isConnectionUnavailable(error)) throw error;
                const rateLimited = options.waitOutRateLimits === true && isRateLimitError(error);
                const policy = this.retryPolicy;
                const allowed = rateLimited ? Math.max(policy.maxRetries, RATE_LIMIT_POLICY.maxRetries) : policy.maxRetries;
                if (retry >= allowed || !isTransientProviderError(error) || options.canRetry?.() === false) throw error;
                const delay = backoffDelay(
                    rateLimited ? { ...RATE_LIMIT_POLICY, useJitter: policy.useJitter } : policy,
                    retry,
                    options.jitter,
                );
                retry++;
                this.instrumentation?.emit({
                    type: InstrumentationEventType.PromptExecutionError,
                    data: `${options.label ?? 'Provider request'} failed (${error instanceof Error ? error.message : String(error)}), ` +
                        `retrying in ${Math.round(delay)}ms... (attempt ${retry}/${allowed})`,
                    emitter: this.getName(),
                });
                try {
                    await sleep(delay, this.getAbortSignal());
                } catch {
                    throw this.interruptError();
                }
            } finally {
                this.pendingPrefill = null;
            }
        }
    }

    private failover: FailoverSource | null = null;
    /** The fallback's executor, kept while the fallback and its settings stay the same. */
    private fallback: { version: string; executor: BaseLLMExecutor } | null = null;
    /** Name of the fallback answering this conversation, once the user has been told. */
    private answeredBy: string | null = null;
    /** Set for a request whose failure a fallback takes over: no retries here. */
    private failFast = false;

    setFailover(source: FailoverSource | null): void {
        this.failover = source;
    }

    /**
     * One request for the next assistant turn, from the history as it stands:
     * retried, read into a Response, not recorded. Each provider implements it.
     */
    protected async sendRequest(_chunkHandler: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        throw new Error(`${this.getName()} does not implement single requests.`);
    }

    /**
     * The next assistant turn, from this connection or, while it is out, from
     * its fallback. Only the request moves: the history, the tools, the loop
     * guards and Stop stay with this executor. `first` is the request when the
     * caller has already built its payload.
     */
    protected async nextReply(
        chunkHandler: ((chunk: StreamingChunk) => void) | null,
        first: (chunkHandler: ((chunk: StreamingChunk) => void) | null) => Promise<Response> = (handler) => this.sendRequest(handler),
    ): Promise<Response> {
        if (!this.failover) return first(chunkHandler);
        const stream = chunkHandler ? this.resettableHandler(chunkHandler) : null;
        const handler = stream?.handler ?? null;
        let request = first;
        return this.withFailover({
            send: async (failFast) => {
                this.failFast = failFast;
                try {
                    return await request(handler);
                } finally {
                    this.failFast = false;
                    // The fallback may compact the history: a later attempt builds its payload anew.
                    request = (next) => this.sendRequest(next);
                }
            },
            hand: (fallback) => fallback.replyFor(this, handler),
            reset: () => stream?.reset(),
            stopped: () => this.isInterrupted,
            announce: true,
        });
    }

    /**
     * Ask this connection, and its fallback once this one fails. After that the
     * fallback is asked straight away until a background test finds this
     * connection answering (lib/connection-outages). When the fallback fails as
     * well, this connection gets the request with its usual retries.
     */
    private async withFailover<T>(ask: {
        send: (failFast: boolean) => Promise<T>;
        hand: (fallback: BaseLLMExecutor) => Promise<T>;
        reset?: () => void;
        stopped: () => boolean;
        announce?: boolean;
    }): Promise<T> {
        const source = this.failover;
        const route = await source?.route().catch(() => null);
        if (!source || !route) return ask.send(false);
        const key = outageKey(source.id, this.getModel());
        const probe = (signal: AbortSignal) => this.oneShot('This is an automated connectivity check.', 'Reply with just the word: OK', 512, signal);
        const answered = () => {
            if (ask.announce && this.answeredBy) this.notice('connection_restored', `"${source.name}" answers again and is back in use.`);
            if (ask.announce) this.answeredBy = null;
        };

        let cause: unknown;
        if (!route.inactive && !isOut(key)) {
            try {
                const reply = await ask.send(true);
                answered();
                return reply;
            } catch (error) {
                if (ask.stopped() || !isConnectionUnavailable(error)) throw error;
                cause = error;
                reportOutage(key, probe);
            }
        } else if (!route.inactive) {
            noteOutageUse(key, probe);
        }

        ask.reset?.();
        try {
            if (this.fallback?.version !== route.version) this.fallback = { version: route.version, executor: await route.build() };
            if (ask.announce && this.answeredBy !== route.name) {
                this.answeredBy = route.name;
                const why = cause ? ` (${errorText(cause).replace(/\s+/g, ' ').slice(0, 200)})` : '';
                this.notice('connection_fallback', route.inactive
                    ? `"${source.name}" is deactivated: its fallback "${route.name}" answers.`
                    : `"${source.name}" is not available${why}: its fallback "${route.name}" answers until it is back.`);
            }
            return await ask.hand(this.fallback.executor);
        } catch (fallbackError) {
            if (route.inactive || ask.stopped()) throw fallbackError;
            ask.reset?.();
            try {
                const reply = await ask.send(false);
                endOutage(key);
                answered();
                return reply;
            } catch (error) {
                if (ask.stopped() || !isConnectionUnavailable(error)) throw error;
                const { status, code, type } = (error ?? {}) as { status?: unknown; code?: unknown; type?: unknown };
                throw Object.assign(
                    new Error(`${errorText(error)} (its fallback "${route.name}" failed too: ${errorText(fallbackError)})`, { cause: error }),
                    { ...(status !== undefined ? { status } : {}), ...(code !== undefined ? { code } : {}), ...(type !== undefined ? { type } : {}) },
                );
            }
        }
    }

    /** The turn of the executor last answered for, which bounds this one's compaction attempts. */
    private servedTurn: TurnState | null = null;

    /**
     * Answer one request of another executor, whose connection is out: on its
     * history, prompt and tools, with this connection's model and settings. A
     * history too long for this window is compacted, in the owner's too.
     */
    private async replyFor(owner: BaseLLMExecutor, chunkHandler: ((chunk: StreamingChunk) => void) | null): Promise<Response> {
        const original = new Map<Message, Message>();
        const view = owner.messages.map((message) => {
            const fitted = this.fitted(message);
            if (fitted !== message) original.set(fitted, message);
            return fitted;
        });
        this.messages = view;
        this.tools = owner.tools;
        this.systemPrompt = owner.systemPrompt;
        this.structuredOutput = owner.structuredOutput;
        this.alternateToolProvider = owner.alternateToolProvider;
        this.instrumentation = owner.instrumentation;
        this.historyArchivePath = owner.historyArchiveFile();
        // One controller, so the owner's Stop reaches this request.
        owner.getAbortSignal();
        this.abortController = owner.abortController;
        if (this.servedTurn !== owner.turnState) {
            this.servedTurn = owner.turnState;
            this.turnState = BaseLLMExecutor.freshTurnState();
        }
        try {
            await this.compactBeforeFollowUp();
            const { rawApiResponse, providerReasoning: _sealed, ...reply } = await this.nextReply(chunkHandler);
            await this.updateTokenUsageFromApiResponse(rawApiResponse);
            if (this.currentUsage) owner.currentUsage = this.currentUsage;
            return reply;
        } finally {
            if (this.messages !== view) {
                const compacted = this.messages.map((message) => original.get(message) ?? message);
                owner.keepTurnStart(owner.messages, compacted);
                owner.messages = compacted;
            }
            // The estimate was of a request this connection answered, not the owner's.
            owner.lastPromptEstimateTokens = null;
            this.messages = [];
            this.instrumentation = null;
            this.abortController = null;
        }
    }

    /** A message as this connection can take it: without media its model refuses, or reasoning only its author can open. */
    private fitted(message: Message): Message {
        const { images, audio, providerReasoning } = message as { images?: unknown[]; audio?: unknown[]; providerReasoning?: unknown };
        const noImages = !!images?.length && this.modalities?.image === false;
        const noAudio = !!audio?.length && this.modalities?.audio === false;
        if (!noImages && !noAudio && providerReasoning === undefined) return message;
        const copy = { ...message } as Record<string, unknown>;
        delete copy.providerReasoning;
        if (noImages) delete copy.images;
        if (noAudio) delete copy.audio;
        if (noImages || noAudio) copy.content = `${copy.content ?? ''}\n[An attachment is left out: this model cannot read it.]`;
        return copy as unknown as Message;
    }

    /**
     * A failed request this executor can fix at once by asking differently
     * (dropping an optional setting the endpoint refused): true sends it again
     * straight away, without spending a retry.
     */
    protected recoverFromRequestError(_error: unknown): boolean {
        return false;
    }

    /**
     * Record the raw estimate of the request about to go out, so the usage
     * its answer reports is paired with exactly this request (see
     * {@link recordCalibrationSampleFromUsage}). Only with a known window:
     * calibration exists for the compaction trigger.
     */
    protected async noteRequestEstimate(): Promise<void> {
        if (!this.maxContextSize || !this.tokenTrackingEnabled) return;
        try {
            const model = this.getModel() || 'gpt-3.5-turbo';
            this.lastPromptEstimateTokens = await this.requestOverheadTokens(model) + await this.estimateTokensForMessages(this.messages);
        } catch {
            this.lastPromptEstimateTokens = null;
        }
    }

    /**
     * Stall watchdog windows for streamed requests. Nothing in the HTTP stack
     * times out an in-flight streamed body: once headers arrive, a stream that
     * goes quiet (a remote stall, a proxy that stops forwarding) would block
     * `for await` for ever. The first chunk gets a longer allowance than the
     * gaps after it, sized by where the endpoint is (lib/endpoint-locality): a
     * local model may prefill for minutes, a hosted one that has sent nothing
     * for two minutes is down. A connection may declare its own
     * `stallTimeout` (setStreamStallTimeout), which both windows derive from.
     * A local request's allowance also grows with the prompt the server must
     * read ({@link preparePrefillWindow}).
     */
    static readonly LOCAL_FIRST_CHUNK_FLOOR_MS = 600_000;
    static readonly REMOTE_FIRST_CHUNK_FLOOR_MS = 120_000;
    /**
     * A local server reads the whole prompt before its first token, and a long
     * prompt can take longer than the floor. So a local request's first-chunk
     * allowance also grows with the tokens the server must read: all of them
     * when its cache is likely cold, only the new messages while it is warm.
     * The rate is a slow model at depth, so the allowance errs long.
     */
    static readonly LOCAL_PREFILL_TOKENS_PER_SECOND = 100;
    /** Added to a cold request's reading time: the server may first have to load the model. */
    static readonly LOCAL_COLD_START_MS = 120_000;
    /** A local cache older than this is not counted on: other sessions share the server, and some servers unload an idle model. */
    static readonly LOCAL_CACHE_IDLE_MS = 300_000;
    /** No prompt makes the first token worth waiting longer than this for. */
    static readonly LOCAL_FIRST_CHUNK_CEILING_MS = 3_600_000;
    protected streamStallTimeoutMs = 120_000;
    protected streamFirstChunkTimeoutMs = BaseLLMExecutor.LOCAL_FIRST_CHUNK_FLOOR_MS;
    /** What the last local request that got an answer sent, and when it ended: what the server likely still has cached. */
    private prefillMark: { messages: Message[]; overhead: object | null; at: number } | null = null;
    /** The request being sent: its first-chunk window, and what it sends (the next mark). */
    private pendingPrefill: { firstChunkMs: number; messages: Message[]; overhead: object | null } | null = null;
    /** Cadence of `streaming_progress` liveness heartbeats mid-stream. */
    private static readonly STREAM_HEARTBEAT_MS = 30_000;

    /** The endpoint requests go to, for the watchdog's first-chunk allowance. */
    protected endpointUrl(): string | undefined {
        return undefined;
    }

    /**
     * Derive the watchdog from a connection's `timeout` (ms) and, when the
     * connection declares one, its `stallTimeout` (ms). An explicit stall
     * timeout is taken as given — it is the parameter the user chose for the
     * watchdog, which may be longer than the connect timeout. A `timeout`-only
     * connection keeps the 60 s floor, so an aggressive connect timeout does
     * not kill slow but live generations. Either way the first-chunk allowance
     * scales with the stall window but never drops below the floor for the
     * endpoint's locality.
     */
    setStreamStallTimeout(timeoutMs: number | undefined, stallTimeoutMs?: number): void {
        if (typeof stallTimeoutMs === 'number' && Number.isFinite(stallTimeoutMs) && stallTimeoutMs > 0) {
            this.streamStallTimeoutMs = stallTimeoutMs;
        } else if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
            this.streamStallTimeoutMs = Math.max(timeoutMs, 60_000);
        }
        this.streamFirstChunkTimeoutMs = this.firstChunkAllowance(this.streamStallTimeoutMs);
    }

    private firstChunkAllowance(stallMs: number): number {
        return isLocalEndpoint(this.endpointUrl())
            ? Math.max(stallMs * 5, BaseLLMExecutor.LOCAL_FIRST_CHUNK_FLOOR_MS)
            : Math.max(stallMs * 2, BaseLLMExecutor.REMOTE_FIRST_CHUNK_FLOOR_MS);
    }

    /** Current watchdog windows (ms), for callers that want to explain a stall. */
    getStreamStallWindows(): { stallMs: number; firstChunkMs: number } {
        return { stallMs: this.streamStallTimeoutMs, firstChunkMs: this.streamFirstChunkTimeoutMs };
    }

    /**
     * The first-chunk window of the local request about to go out (see
     * LOCAL_PREFILL_TOKENS_PER_SECOND). The cache counts as warm only when the
     * last answered request ended less than LOCAL_CACHE_IDLE_MS ago, sent the
     * same system prompt and tools, and its messages open this history; a
     * retry never counts on it. A hosted endpoint keeps the configured window.
     */
    private async preparePrefillWindow(retry: boolean): Promise<void> {
        this.pendingPrefill = null;
        if (!isLocalEndpoint(this.endpointUrl())) return;
        try {
            const model = this.getModel() || 'gpt-3.5-turbo';
            const overheadTokens = await this.requestOverheadTokens(model);
            // The memo is replaced only when the system prompt, the tools or the model change.
            const overhead = this.overheadMemo;
            const messages = this.messages.slice();
            const mark = this.prefillMark;
            const warm = !retry && mark !== null &&
                Date.now() - mark.at < BaseLLMExecutor.LOCAL_CACHE_IDLE_MS &&
                mark.overhead === overhead &&
                mark.messages.length <= messages.length &&
                mark.messages.every((message, i) => messages[i] === message);
            const raw = warm
                ? await this.estimateTokensForMessages(messages.slice(mark.messages.length))
                : overheadTokens + await this.estimateTokensForMessages(messages);
            const tokens = raw * (this.calibrationStore.getRatio(model) || 1);
            const prefillMs = (warm ? 0 : BaseLLMExecutor.LOCAL_COLD_START_MS) +
                (tokens / BaseLLMExecutor.LOCAL_PREFILL_TOKENS_PER_SECOND) * 1000;
            const base = this.streamFirstChunkTimeoutMs;
            const firstChunkMs = Math.max(base, Math.min(Math.ceil(prefillMs), BaseLLMExecutor.LOCAL_FIRST_CHUNK_CEILING_MS));
            this.pendingPrefill = { firstChunkMs, messages, overhead };
        } catch {
            // A count that failed leaves the configured window.
        }
    }

    /**
     * Read one streamed request under the stall watchdog. `open` starts it on
     * the signal given; `onChunk` folds each chunk in. A stream that goes
     * quiet is aborted and reported as `[STREAM_STALL]` (a transient error,
     * so {@link sendWithRetry} sends it again); an interrupt ends it as the
     * interrupt's error. The SDKs end their iterator without throwing when
     * the signal they were given aborts, so the end of the loop is checked.
     */
    protected async readStream<T>(
        signal: AbortSignal,
        open: (signal: AbortSignal) => Promise<AsyncIterable<T>>,
        onChunk: (chunk: T) => void,
        progress: () => { contentChars: number; thinkingChars: number; toolCallCount: number },
    ): Promise<void> {
        const watchdog = new AbortController();
        const onUpstreamAbort = () => watchdog.abort(signal.reason);
        if (signal.aborted) watchdog.abort(signal.reason);
        else signal.addEventListener('abort', onUpstreamAbort, { once: true });

        let stalled = false;
        let sawChunk = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const prefill = this.pendingPrefill;
        const firstChunkMs = prefill?.firstChunkMs ?? this.streamFirstChunkTimeoutMs;
        const arm = () => {
            if (timer) clearTimeout(timer);
            const ms = sawChunk ? this.streamStallTimeoutMs : firstChunkMs;
            timer = setTimeout(() => { stalled = true; watchdog.abort(); }, ms);
        };
        const startedAt = Date.now();
        let lastHeartbeat = startedAt;
        try {
            arm();
            const stream = await open(watchdog.signal);
            for await (const chunk of stream) {
                if (this.isInterrupted) throw this.interruptError();
                sawChunk = true;
                arm();
                onChunk(chunk);
                const now = Date.now();
                if (now - lastHeartbeat >= BaseLLMExecutor.STREAM_HEARTBEAT_MS) {
                    lastHeartbeat = now;
                    this.instrumentation?.emit({
                        type: InstrumentationEventType.StreamingProgress,
                        data: { elapsedMs: now - startedAt, ...progress() },
                        emitter: this.getName(),
                    });
                }
            }
            if (this.isInterrupted) throw this.interruptError();
            if (signal.aborted || stalled) throw BaseLLMExecutor.abortedError();
        } catch (error) {
            if (this.isInterrupted) throw this.interruptError();
            if (signal.aborted) throw BaseLLMExecutor.abortedError();
            if (!stalled) throw error;
            const window = sawChunk ? this.streamStallTimeoutMs : firstChunkMs;
            const seen = progress();
            throw new Error(
                `[STREAM_STALL] No data received from provider for ${Math.round(window / 1000)}s ` +
                `(${seen.contentChars + seen.thinkingChars} chars received before the stall, ` +
                `${Math.round((Date.now() - startedAt) / 1000)}s into the request) — ` +
                `stalled stream / connection timeout`,
            );
        } finally {
            if (timer) clearTimeout(timer);
            signal.removeEventListener('abort', onUpstreamAbort);
            // A first chunk means the server read the whole prompt.
            if (sawChunk && prefill) this.prefillMark = { messages: prefill.messages, overhead: prefill.overhead, at: Date.now() };
        }
    }

    /** The error an SDK would have thrown for an abort, had it not swallowed it. */
    private static abortedError(): Error {
        const err = new Error('Request was aborted.');
        err.name = 'AbortError';
        return err;
    }

    /**
     * A chunk handler that remembers whether it has passed anything on, so a
     * request sent again after a reply had begun can first tell the consumer
     * to drop what the failed one streamed (`StreamingChunk.reset`).
     */
    protected resettableHandler(chunkHandler: (chunk: StreamingChunk) => void): {
        handler: (chunk: StreamingChunk) => void;
        reset: () => void;
        sent: () => boolean;
    } {
        let sent = false;
        return {
            handler: (chunk) => {
                if (chunk.delta || chunk.reasoning_delta) sent = true;
                chunkHandler(chunk);
            },
            reset: () => {
                if (!sent) return;
                sent = false;
                chunkHandler({ delta: '', reasoning_delta: '', finishReason: null, reset: true });
            },
            sent: () => sent,
        };
    }

    /**
     * Loop guard. Keyed by tool name + arguments, it tracks how many times IN A
     * ROW a call has returned the identical result. A confused agent — a
     * research phase with no clear stop condition was the motivating case — can
     * fall into re-running an already-answered call forever, burning turns on a
     * deterministic result that advances nothing. Once the same call yields the
     * same result `REPEAT_NUDGE_AT` times we append a nudge to the result so the
     * agent breaks out instead of looping until it's interrupted.
     *
     * The nudge is advisory, and a model that is already stuck can ignore it —
     * one did, re-writing the same file twelve times with an identical `ok`
     * result, because the write "succeeded" at a path its typo had invented and
     * it kept not finding the file afterwards. So past `REPEAT_REFUSE_AT` the
     * call stops being executed at all and comes back as an error: that both
     * bounds the waste and, for a tool with side effects, stops repeating them.
     *
     * "In a row" is enforced by `REPEAT_WINDOW`: a repeat only counts when the
     * identical call recurs within that many tool calls of its last occurrence.
     * Without it the counter was per-key and never reset, so ANY call made three
     * times in a whole run tripped the guard however much work sat in between —
     * a planner reading a 20K-line file in blocks and cycling back over ~20 of
     * them (median gap: 20 calls) was told it had called each "3 times in a row"
     * on more than half its reads. Genuine loops recur immediately, so a small
     * window separates the two cleanly: it catches a strict A,A,A repeat and a
     * tight A,B,A,B alternation, while a revisit later in the run starts over.
     */
    private readonly repeatGuard = new Map<string, { hash: string; count: number; at: number }>();
    /** How many guarded call keys are remembered; entries past the window are dropped first. */
    private static readonly REPEAT_GUARD_CAP = 2_000;
    private static readonly REPEAT_NUDGE_AT = 3;
    private static readonly REPEAT_REFUSE_AT = 6;
    /** Max distance, in tool calls, for a recurrence to still count as "in a row". */
    private static readonly REPEAT_WINDOW = 4;
    /**
     * How many times in a row one call may be refused before it is let through
     * again. Without a cap a refusal is permanent (a refused call performs no
     * work, so nothing advances past it), which can pin a workflow whose only
     * exit is the refused tool.
     */
    private static readonly REPEAT_REFUSE_STREAK = 2;
    /**
     * How many times a refused call is let through again before the guard
     * ends the turn instead. Letting it through without limit makes the guard
     * a cycle (six runs, two refusals, repeat) that a stuck model can ride
     * for hours. Ending the turn pins nothing: the caller gets control back,
     * and the call's count starts over, so it can run again in a later turn.
     */
    private static readonly REPEAT_RELEASES = 1;
    /**
     * Monotonic count of tool calls, so the guard can measure that distance.
     * Advanced for EVERY dispatch — including refusals and calls that throw —
     * so "distance" means tool activity, not just successful activity.
     */
    private repeatClock = 0;
    /** Consecutive refusals per call key, for REPEAT_REFUSE_STREAK. */
    private readonly repeatRefusals = new Map<string, number>();
    /** Times each call key was let through again after refusals, for REPEAT_RELEASES. */
    private readonly repeatReleases = new Map<string, number>();
    /** Last successful state-changing call, used to recognise real progress. */
    private lastMutationKey: string | undefined;

    private repeatKey(toolCall: ToolCall): string {
        const args: Record<string, unknown> = { ...((toolCall.arguments as Record<string, unknown> | undefined) ?? {}) };
        // `wfDescription` is per-turn narration injected by descriptive mode, not
        // part of what the call actually does — ignore it when matching.
        delete args.wfDescription;
        let argStr: string;
        try {
            argStr = JSON.stringify(BaseLLMExecutor.canonicalJson(args));
        } catch {
            argStr = String(args);
        }
        return JSON.stringify([toolCall.name, argStr]);
    }

    private static canonicalJson(value: unknown): unknown {
        if (Array.isArray(value)) return value.map((item) => this.canonicalJson(item));
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([key, item]) => [key, this.canonicalJson(item)]),
        );
    }

    /** Calls whose identical result is an expected wait/poll contract. */
    private static isRepeatExempt(toolName: string): boolean {
        // The hardware queue's documented retry contract is another wait: it
        // answers "still queued at position N" and asks to be called again.
        if (toolName === 'hardware_queue') return true;
        return /(?:^|_)(?:poll|wait|status|ready)(?:$|_)/i.test(toolName);
    }

    /**
     * Successful calls that constitute progress between verify attempts. A
     * shell command can edit files too, so a different one counts; the same
     * command repeated does not.
     */
    /** The file tools whose success answer only names the file written. */
    private static isFileWrite(toolName: string): boolean {
        return /^fs_(?:write|edit)$/i.test(toolName);
    }

    private static isMutationTool(toolName: string): boolean {
        return /^(?:fs_(?:write|edit)|shell_exec$|(?:create|update|delete|save|apply|patch)_|transition_to_)/i.test(toolName);
    }

    /**
     * The result text the guard compares: the raw text, or for a tool that
     * declares {@link Tool.volatileResultFields}, its JSON object without
     * them, so a timing that differs on every run cannot make identical
     * results look new.
     */
    private static comparableResult(tool: Tool, rawText: string): string {
        const fields = tool.volatileResultFields;
        if (!fields || fields.length === 0) return rawText;
        let parsed: unknown;
        try {
            parsed = JSON.parse(rawText);
        } catch {
            return rawText;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return rawText;
        const stable: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
        for (const field of fields) delete stable[field];
        return JSON.stringify(BaseLLMExecutor.canonicalJson(stable));
    }

    private static hashResult(s: string): string {
        // Small, fast, non-cryptographic djb2 — collisions are harmless here.
        let h = 5381;
        for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
        return `${h}:${s.length}`;
    }

    /**
     * Record a call's result and return how many times in a row this exact
     * call has produced this exact result (1 = first time / not a repeat).
     * Hashes the result before truncation, so a per-call log marker in the
     * truncated text can't mask a genuine repeat, and without the fields the
     * tool declares volatile ({@link comparableResult}).
     */
    private noteRepeat(toolCall: ToolCall, comparable: string): number {
        if (BaseLLMExecutor.isRepeatExempt(toolCall.name)) return 1;
        // The map outlives a turn, and a key carries the call's whole arguments
        // (a file body included). Entries older than the window can never match
        // again, so they go once there are more of them than any run needs.
        if (this.repeatGuard.size >= BaseLLMExecutor.REPEAT_GUARD_CAP) {
            for (const [key, entry] of this.repeatGuard) {
                if (this.repeatClock - entry.at > BaseLLMExecutor.REPEAT_WINDOW) this.repeatGuard.delete(key);
            }
            if (this.repeatGuard.size >= BaseLLMExecutor.REPEAT_GUARD_CAP) this.repeatGuard.clear();
        }
        const key = this.repeatKey(toolCall);
        const hash = BaseLLMExecutor.hashResult(comparable);
        const now = this.repeatClock;
        const prev = this.repeatGuard.get(key);
        const consecutive =
            prev !== undefined &&
            prev.hash === hash &&
            now - prev.at <= BaseLLMExecutor.REPEAT_WINDOW;
        const count = consecutive ? prev.count + 1 : 1;
        this.repeatGuard.set(key, { hash, count, at: now });
        return count;
    }

    /**
     * Whether this exact call has already repeated enough that running it again
     * is refused, or, once it has been refused and let through again
     * REPEAT_RELEASES times, that the turn ends instead. Checked BEFORE
     * dispatch, so a tool with side effects does not perform them one more time
     * on the way to being told to stop.
     */
    private repeatVerdict(toolCall: ToolCall): 'run' | 'refuse' | 'stop' {
        if (BaseLLMExecutor.isRepeatExempt(toolCall.name)) return 'run';
        const key = this.repeatKey(toolCall);
        const prev = this.repeatGuard.get(key);
        if (prev === undefined || prev.count < BaseLLMExecutor.REPEAT_REFUSE_AT) return 'run';
        // Same window as the counter: a run that stalled long ago must not
        // permanently bar a call the agent has legitimately come back to.
        if (this.repeatClock - prev.at > BaseLLMExecutor.REPEAT_WINDOW) return 'run';
        // A refusal must never be able to PIN a run. Some tools are the only
        // way out of where the agent is — a StateMachineAgent's transition
        // tools are ordinary executor-dispatched tools, so refusing one
        // forever leaves the workflow stuck in the state it was trying to
        // leave, and a verify tool refused mid edit-verify loop leaves the
        // agent unable to check its own work. So refuse at most
        // REPEAT_REFUSE_STREAK times in a row, then let the call through and
        // start its counter over: the brake still bounds a runaway, but
        // forward progress is always eventually possible.
        const streak = (this.repeatRefusals.get(key) ?? 0) + 1;
        if (streak > BaseLLMExecutor.REPEAT_REFUSE_STREAK) {
            const releases = this.repeatReleases.get(key) ?? 0;
            this.repeatRefusals.delete(key);
            this.repeatGuard.delete(key);
            if (releases >= BaseLLMExecutor.REPEAT_RELEASES) return 'stop';
            this.repeatReleases.set(key, releases + 1);
            return 'run';
        }
        this.repeatRefusals.set(key, streak);
        return 'refuse';
    }

    /** Tell the user the executor stepped in (see InstrumentationEventType.ExecutorNotice). */
    protected notice(kind: string, message: string): void {
        this.instrumentation?.emit({
            type: InstrumentationEventType.ExecutorNotice,
            data: { kind, message },
            emitter: this.getName(),
        });
    }

    /** What the agent gets back instead of running a refused call again. */
    private repeatRefusal(toolCall: ToolCall): string {
        return (
            `[loop guard] Refusing to run \`${toolCall.name}\` again. You have already ` +
            `called it with these exact arguments ${BaseLLMExecutor.REPEAT_REFUSE_AT} times ` +
            `and gotten an identical result every time, so it was not executed. If you are ` +
            `repeating this call because the result is not what you expected, the arguments ` +
            `are wrong — re-read the result you already have (it reports what actually ` +
            `happened, including any path it resolved) and change them, take a genuinely ` +
            `different action, or finish this step (call its terminator/finalize).`
        );
    }

    /** The loop-breaking nudge to append, or '' when the call isn't repeating. */
    private loopNudge(toolCall: ToolCall, count: number): string {
        if (count < BaseLLMExecutor.REPEAT_NUDGE_AT) return '';
        return (
            `\n\n[loop guard] You have called \`${toolCall.name}\` with these exact ` +
            `arguments ${count} times in a row and gotten an identical result every ` +
            `time — re-running it cannot produce anything new. Stop repeating this ` +
            `call: use the results you already have, take a genuinely different ` +
            `action, or finish this step (call its terminator/finalize).`
        );
    }

    /**
     * The provider's actual completion call. Implemented per provider; callers
     * go through `execute`/`executeStreaming`, which add the empty-response
     * retry around it.
     */
    protected async performExecute(_prompt: string, _attachments?: MessageAttachments): Promise<Response> {
        throw new Error(`${this.getName()} does not implement non-streaming execution.`);
    }

    protected async performExecuteStreaming(
        _prompt: string,
        _chunkHandler: (chunk: StreamingChunk) => void,
        _attachments?: MessageAttachments,
    ): Promise<Response> {
        throw new Error(`${this.getName()} does not implement streaming execution.`);
    }

    /**
     * A completion that carries neither text nor tool calls. The agent loop has
     * nothing to act on, so left alone it would end the turn silently, with no
     * output and no error anywhere.
     *
     * Reasoning alone still counts as empty: the model thought but produced
     * nothing to say or do, so there is no way to continue from it.
     */
    protected isEmptyResponse(response: Response | undefined | null): boolean {
        if (!response) return true;
        if (response.tool_calls && response.tool_calls.length > 0) return false;
        return !(response.content ?? '').trim();
    }

    async execute(prompt: string, attachments?: MessageAttachments): Promise<Response> {
        const gated = this.applyModalityGate(prompt, attachments);
        return this.runTurn((resume) =>
            resume === undefined ? this.performExecute(gated.prompt, gated.attachments) : this.performExecute(resume),
        );
    }

    async executeStreaming(
        prompt: string,
        chunkHandler: (chunk: StreamingChunk) => void,
        attachments?: MessageAttachments,
    ): Promise<Response> {
        const gated = this.applyModalityGate(prompt, attachments);
        const stream = this.resettableHandler(chunkHandler);
        return this.runTurn((resume) => {
            // A retried turn starts by telling the consumer to drop what the empty attempt streamed.
            stream.reset();
            return resume === undefined
                ? this.performExecuteStreaming(gated.prompt, stream.handler, gated.attachments)
                : this.performExecuteStreaming(resume, stream.handler);
        });
    }

    /**
     * One turn: its own per-turn bookkeeping (see {@link TurnState}), put back
     * when it ends. A workflow run on this executor inside a tool call
     * (run_adhoc_workflow, delegate) is a turn of its own, and must not clear
     * what the enclosing turn's batch recorded, such as a tool that ended it.
     */
    private async runTurn(attempt: (resume?: string) => Promise<Response>): Promise<Response> {
        const nested = this.turnStarts.length > 0;
        const outer = this.turnState;
        this.turnState = BaseLLMExecutor.freshTurnState();
        try {
            return await this.withEmptyResponseRetry(attempt);
        } finally {
            if (nested) this.turnState = outer;
            // An estimate no answer was paired with must not pair with a later one.
            this.lastPromptEstimateTokens = null;
        }
    }

    /**
     * Run a completion, retrying while the provider returns nothing.
     *
     * Each attempt appends its own assistant message, so a failed attempt is
     * rolled back before retrying — otherwise the retry would be conditioned
     * on the empty turn it is trying to replace, and the history would
     * accumulate blank assistant turns.
     *
     * The rollback stops at the turn's last answered tool round, and the
     * retry continues from there with a note saying so (lib/turn-recovery).
     * Only a turn without one starts over from its prompt. The attempt count
     * is the same either way.
     */
    private async withEmptyResponseRetry(attempt: (resume?: string) => Promise<Response>): Promise<Response> {
        const depth = this.turnStarts.push(this.messages.length) - 1;
        try {
            let resume: string | undefined;
            for (let tries = 1; tries <= EMPTY_RESPONSE_ATTEMPTS; tries++) {
                const response = await attempt(resume);
                if (!this.isEmptyResponse(response)) return response;
                // Interruption looks like an empty turn; that is a stop, not a fault.
                if (this.isInterrupted) return response;

                const start = this.turnStarts[depth];
                const kept = resumePoint(this.messages, start);
                this.messages.length = Math.min(this.messages.length, kept);
                resume = kept > start ? recoveryPrompt(this.messages, start, kept) : undefined;
                const notice =
                    `Provider returned an empty response (attempt ${tries}/${EMPTY_RESPONSE_ATTEMPTS})` +
                    (tries === EMPTY_RESPONSE_ATTEMPTS
                        ? '.'
                        : resume
                            ? '; continuing from the last completed tool results.'
                            : '; retrying from the previous message.');
                console.warn(`[${this.getName()}] ${notice}`);
                // The retry has to be visible where the user is looking, not
                // only in a console line. The failure itself is reported by the
                // throw below, so only the retries are announced here.
                if (tries < EMPTY_RESPONSE_ATTEMPTS) {
                    this.instrumentation?.emit({
                        type: InstrumentationEventType.PromptExecutionError,
                        data: notice,
                        emitter: this.getName(),
                    });
                    if (resume) await this.compactBeforeFollowUp();
                }
            }
            throw new EmptyResponseError(EMPTY_RESPONSE_ATTEMPTS);
        } finally {
            this.turnStarts.length = depth;
        }
    }

    /**
     * Where each running turn's own messages begin in `messages`, innermost
     * last: a workflow can run on this executor inside one of its tool calls.
     * Compaction keeps the innermost one pointing at the same message.
     */
    private readonly turnStarts: number[] = [];

    /**
     * Point the innermost running turn's start into a rebuilt history: at its
     * opening message if that was kept, else at the summary that took it in.
     */
    private keepTurnStart(previous: readonly Message[], next: readonly Message[]): void {
        const top = this.turnStarts.length - 1;
        if (top < 0) return;
        const start = this.turnStarts[top];
        if (start >= previous.length) {
            this.turnStarts[top] = next.length;
            return;
        }
        const kept = next.indexOf(previous[start]);
        if (kept >= 0) {
            this.turnStarts[top] = kept;
            return;
        }
        const before = new Set(previous);
        const summary = next.findIndex((message) => !before.has(message));
        this.turnStarts[top] = summary >= 0 ? summary : next.length;
    }

    async executeTool(toolCall: ToolCall): Promise<string | ToolExecutionResult> {
        // Check for interruption before executing tool
        if (this.isInterrupted) {
            throw new Error(this.interruptReason || "Execution interrupted by user");
        }

        const eventToolCall: ToolCall = {
            ...toolCall,
            id: `tool_event_${Date.now().toString(36)}_${++this.toolEventIdCounter}_${Math.random().toString(36).slice(2, 8)}`,
        };
        this.instrumentation?.emit({ type: InstrumentationEventType.ToolCallRequested, data: eventToolCall, emitter: this.getName() });
        try {
            // Every dispatch advances the clock, including unknown, refused and
            // throwing calls, so distance reflects actual tool activity.
            this.repeatClock += 1;
            const tool = this.tools.find(t => t.name === toolCall.name);
            if (!tool) {
                throw new Error(`Tool '${toolCall.name}' not found.`);
            }
            // Arguments that did not parse (see parseToolArguments) are not
            // dispatched: the tool would fail on missing fields and the model
            // would not learn why, so it tends to send the same call again.
            if (!BaseLLMExecutor.isArgumentObject(toolCall.arguments)) {
                throw new Error(
                    `the arguments for \`${toolCall.name}\` were not a valid JSON object, so it was not run ` +
                    '(a call cut off part-way is the usual cause). Send the call again with complete JSON arguments.',
                );
            }
            // Returned as a normal result, not thrown: the agent has to READ this
            // to act on it, and a throw would end its turn instead.
            const verdict = this.repeatVerdict(toolCall);
            if (verdict === 'stop') {
                const stop =
                    `[loop guard] Ending this turn. \`${toolCall.name}\` was refused, let through, and called ` +
                    'with the same arguments again until it was refused again, so it was not executed. Do not ' +
                    'repeat it: use the results you already have, or report what you could not do.';
                this.notice('loop_guard', `Ended the turn: \`${toolCall.name}\` kept being called with the same arguments after it had been refused.`);
                this.turnState.endRequestedBy = toolCall.name;
                this.turnState.loopStoppedBy = toolCall.name;
                this.turnState.loopStopReason = 'repeat';
                this.instrumentation?.emit({ type: InstrumentationEventType.ToolCallFinished, data: { toolCall: eventToolCall, result: stop }, emitter: this.getName() });
                return stop;
            }
            if (verdict === 'refuse') {
                this.noteBlocked();
                const stalled = this.stallStop(toolCall);
                const refusal = stalled ?? this.withSteers(this.repeatRefusal(toolCall), toolCall.name, false);
                this.notice('loop_guard', `Refused to run \`${toolCall.name}\` again: it had been called with the same arguments ${BaseLLMExecutor.REPEAT_REFUSE_AT} times, with the same result each time.`);
                this.instrumentation?.emit({ type: InstrumentationEventType.ToolCallFinished, data: { toolCall: eventToolCall, result: refusal }, emitter: this.getName() });
                return refusal;
            }
            this.repeatRefusals.delete(this.repeatKey(toolCall));
            const dispatch = await this.runAbortable(async () => {
                // Review and dispatch use the same snapshot, even if the caller changes its object while waiting.
                const call = structuredClone(toolCall);
                const permission = await authorizeToolCall(call, tool, getToolAbortSignal());
                getToolAbortSignal()?.throwIfAborted();
                if (!permission.allowed) return { denied: permission.reason ?? 'Tool call denied by permissions.' };
                return { raw: await tool.executor(call.arguments) };
            });
            if ('denied' in dispatch) {
                const denial = `[permissions] ${dispatch.denied}`;
                const repeats = this.noteRepeat(toolCall, denial);
                this.noteBlocked();
                const result = this.stallStop(toolCall) ?? this.withSteers(denial + this.loopNudge(toolCall, repeats), toolCall.name, false);
                this.instrumentation?.emit({ type: InstrumentationEventType.ToolCallFinished, data: { toolCall: eventToolCall, result }, emitter: this.getName() });
                return result;
            }
            const raw = dispatch.raw;
            const endsTurn = BaseLLMExecutor.endsTurn(tool, raw);
            if (endsTurn) this.turnState.endRequestedBy = toolCall.name;
            const key = this.repeatKey(toolCall);
            if (BaseLLMExecutor.isMutationTool(toolCall.name)) {
                // A DIFFERENT successful edit/transition between two verify
                // calls is evidence that state changed. Reset the stale repeat
                // evidence so an edit→build→edit→build loop can keep iterating,
                // while the exact same write repeated without progress remains
                // guarded.
                if (this.lastMutationKey && this.lastMutationKey !== key) {
                    this.repeatGuard.clear();
                    this.repeatRefusals.clear();
                    this.repeatReleases.clear();
                }
                this.lastMutationKey = key;
            }
            const rawText = typeof raw === 'string' ? raw : (raw.content ?? '');
            const repeats = this.noteRepeat(toolCall, BaseLLMExecutor.comparableResult(tool, rawText));
            const repeatNudge = this.loopNudge(toolCall, repeats);
            const streakNudge = this.noteStreak(toolCall, rawText);
            this.noteProgress(toolCall, key, BaseLLMExecutor.comparableResult(tool, rawText));
            // The call ran, but it brought nothing new, so its result is no loss.
            const stalled = this.stallStop(toolCall);
            if (stalled) {
                this.instrumentation?.emit({ type: InstrumentationEventType.ToolCallFinished, data: { toolCall: eventToolCall, result: stalled }, emitter: this.getName() });
                return stalled;
            }
            const idleNudge = this.idleNudge(toolCall);
            const nudges = repeatNudge + streakNudge + idleNudge;
            if (repeatNudge) {
                this.notice('loop_guard', `Warned the agent: \`${toolCall.name}\` was called ${repeats} times in a row with the same arguments and the same result.`);
            }
            if (streakNudge) {
                this.notice('streak', `Warned the agent: \`${toolCall.name}\` was called ${this.turnState.streak.count} times in a row, each answered with only a short acknowledgement — it may be waiting on a tool that is not available.`);
            }

            // Cap oversized tool responses so a single fat result
            // can't blow the LLM's context window. Two-stage: the new
            // path persists the full output to ~/.synagent/logs/ and
            // returns head + tail + marker so the LLM still gets the
            // most informative slices (errors at the end, headers at
            // the start). Falls back to the legacy head-only
            // truncation if persistence fails for any reason.
            //
            // Only the TEXT half is truncated. A structured result's
            // images are passed through untouched — they are vision
            // content, not part of the character budget, and the
            // provider sizes them itself.
            if (typeof raw === 'string') {
                const result = this.withSteers(await this.persistOrTruncateToolResponse(raw, toolCall.name) + nudges, toolCall.name, endsTurn);
                this.instrumentation?.emit({ type: InstrumentationEventType.ToolCallFinished, data: { toolCall: eventToolCall, result }, emitter: this.getName() });
                return result;
            }
            const text = this.withSteers(await this.persistOrTruncateToolResponse(raw.content ?? '', toolCall.name) + nudges, toolCall.name, endsTurn);
            const out: ToolExecutionResult = raw.images && raw.images.length > 0
                ? { content: text, images: raw.images }
                : { content: text };
            if (raw.metadata) out.metadata = raw.metadata;
            this.instrumentation?.emit({
                type: InstrumentationEventType.ToolCallFinished,
                data: { toolCall: eventToolCall, result: out.images ? `${text}\n[+${out.images.length} image(s)]` : text, ...(raw.metadata ? { metadata: raw.metadata } : {}) },
                emitter: this.getName(),
            });
            return out;
        } catch (error) {
            // The message, not the Error: an Error serializes to `{}`, which is
            // all the transcript showed of a call to a tool that does not exist.
            const message = error instanceof Error ? error.message : String(error);
            this.instrumentation?.emit({ type: InstrumentationEventType.ToolCallFinished, data: { toolCall: eventToolCall, error: message }, emitter: this.getName() });
            // A stop or interrupt is not the tool failing. The thrown text
            // cannot carry the stop, so the turn ends once its batch is answered.
            if (!this.isInterrupted) {
                this.turnState.progress.failures += 1;
                this.stallStop(toolCall);
            }
            throw error;
        }
    }

    private static isArgumentObject(value: unknown): value is Record<string, unknown> {
        return !!value && typeof value === 'object' && !Array.isArray(value);
    }

    /**
     * A tool call's arguments as the object a tool takes. Empty or absent
     * means no arguments (`{}`). Text that is not a JSON object is reported
     * and comes back `undefined`, which {@link executeTool} refuses to run.
     */
    protected parseToolArguments(name: string, id: string | null | undefined, raw: unknown): Record<string, unknown> {
        if (BaseLLMExecutor.isArgumentObject(raw)) return raw;
        if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) return {};
        let reason: string;
        try {
            const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (BaseLLMExecutor.isArgumentObject(parsed)) return parsed;
            reason = `expected a JSON object, got ${Array.isArray(parsed) ? 'an array' : typeof parsed}`;
        } catch (e) {
            reason = e instanceof Error ? e.message : String(e);
        }
        this.instrumentation?.emit({
            type: InstrumentationEventType.PromptExecutionError,
            data: {
                error: `Failed to parse tool call arguments for ${name} with id ${id ?? '?'}: ${reason}`,
                toolCall: { id, name, arguments: raw },
            },
            emitter: this.getName(),
        });
        return undefined as unknown as Record<string, unknown>;
    }

    /**
     * Run one tool call under a signal {@link interrupt} aborts. It is tied to
     * the enclosing call's signal too: a subagent's commands run inside its
     * parent's `run_subagent` call, so interrupting the parent reaches them
     * even where nothing forwards the interrupt to the child's executor.
     */
    private async runAbortable<T>(fn: () => Promise<T>): Promise<T> {
        const controller = new AbortController();
        const enclosing = getToolAbortSignal();
        const signal = enclosing ? AbortSignal.any([enclosing, controller.signal]) : controller.signal;
        this.toolCallAborts.add(controller);
        try {
            return await runWithToolAbortSignal(signal, () => runAsToolCaller(this.toolCallerId, fn));
        } finally {
            this.toolCallAborts.delete(controller);
        }
    }

    /** Whether this call's success ends the turn: the result's say wins over the tool's default. */
    private static endsTurn(tool: Tool, result: string | ToolExecutionResult): boolean {
        if (typeof result !== 'string' && typeof result.endsTurn === 'boolean') return result.endsTurn;
        return tool.endsTurn === true;
    }

    /**
     * The tool that asked to end the turn since the last check, clearing the
     * request. Provider tool loops call this once the batch is answered and
     * hand back {@link turnEndedResponse} instead of a follow-up completion.
     */
    protected consumeTurnEnd(): string | null {
        const by = this.turnState.endRequestedBy;
        this.turnState.endRequestedBy = null;
        return by;
    }

    /**
     * What a turn ended by a tool returns to the caller: this round's own
     * content and calls, tagged with the tool that ended it. The calls stay
     * on the response so the empty-response retry does not mistake a pure
     * tool-call round for a blank turn and roll it back.
     */
    protected turnEndedResponse(parsedResponse: Response, endedBy: string): Response {
        const loopGuardStopped = this.turnState.loopStoppedBy ?? undefined;
        const loopGuardReason = this.turnState.loopStopReason ?? 'repeat';
        this.turnState.loopStoppedBy = null;
        this.turnState.loopStopReason = null;
        // The turn is over: what it had seen does not count against the next.
        this.forgetProgress();
        this.turnState.progress.failures = 0;
        return {
            ...(loopGuardStopped ? { loopGuardStopped, loopGuardReason } : {}),
            content: parsedResponse.content ?? '',
            thinking: parsedResponse.thinking,
            thinkingSignature: parsedResponse.thinkingSignature,
            providerReasoning: parsedResponse.providerReasoning,
            tool_calls: parsedResponse.tool_calls,
            rawApiResponse: parsedResponse.rawApiResponse,
            turnEndedBy: endedBy,
        };
    }

    /**
     * The no-progress watchdog. A turn may run as many tool rounds as it needs,
     * so there is no count to hit; what ends one is going round in circles. A
     * call is new when this turn has not yet seen that call with that result.
     * Anything new wipes the slate. While nothing is, each pair that comes
     * back is counted, and one that has come back many times ends the turn.
     * That sees a cycle of any length (A,B,C,D,E,A,B,C,D,E…), which the
     * exact-repeat guard's short window cannot, and leaves alone a planner
     * that goes back over twenty blocks of a file two or three times: each
     * block has returned only twice.
     *
     * Failures are counted on their own: a model calling a tool that does not
     * exist, or one that keeps failing, with different arguments each time,
     * brings nothing for the first count to compare. A tool that answers
     * `{"ok":false,…}` failed too — the executor cannot throw on its behalf.
     *
     * A third count covers the loop the first one cannot see: an edit with
     * different arguments every round, followed by the same build printing the
     * same error. Every call there is new, so the pair memory wipes itself each
     * round; the long results themselves do not change, and the same long
     * result coming back this many times in one turn ends it. Terse answers are
     * left out: twenty `{"ok":true}` from twenty different calls is work.
     */
    private static readonly REVISIT_NUDGE_AT = 6;
    private static readonly REVISIT_NUDGE_EVERY = 3;
    private static readonly REVISIT_STOP_AT = 12;
    private static readonly FAILURE_STOP_AT = 25;
    /** The same long result text coming back this often in one turn ends it. */
    private static readonly RESULT_REPEAT_STOP_AT = 12;
    /** Results shorter than this are information or acknowledgements, not a loop signature. */
    private static readonly RESULT_REPEAT_MIN_CHARS = 200;
    /** Tool rounds between the notices that a long turn is still going. */
    private static readonly LONG_TURN_NOTICE_EVERY = 100;
    /** Bound on remembered pairs; the memory starts over past it. */
    private static readonly PROGRESS_SEEN_CAP = 20_000;
    /** Bound on remembered result texts, well under the pair cap: each is a whole result. */
    private static readonly PROGRESS_RESULT_CAP = 2_000;

    /** A tool's own failure answer (`toolFailure`), which is a result, not a throw. */
    private static isFailureResult(comparable: string): boolean {
        return comparable.length < 4_000 && /"ok"\s*:\s*false/.test(comparable);
    }

    /** Record a call that ran and returned: a new pair wipes the slate, a seen one is counted. */
    private noteProgress(toolCall: ToolCall, key: string, comparable: string): void {
        const progress = this.turnState.progress;
        // A tool that answered "this failed" brought nothing, whatever its arguments.
        if (BaseLLMExecutor.isFailureResult(comparable)) {
            progress.failures += 1;
            return;
        }
        progress.failures = 0;
        progress.lastResultRepeat = 0;
        // The same long answer, whatever call produced it: see RESULT_REPEAT_STOP_AT.
        // A file write's answer is the same for every edit to one file, so it is not counted.
        if (comparable.length >= BaseLLMExecutor.RESULT_REPEAT_MIN_CHARS && !BaseLLMExecutor.isFileWrite(toolCall.name)) {
            const hash = BaseLLMExecutor.hashResult(comparable);
            const count = (progress.results.get(hash) ?? 0) + 1;
            if (progress.results.size >= BaseLLMExecutor.PROGRESS_RESULT_CAP && !progress.results.has(hash)) progress.results.clear();
            progress.results.set(hash, count);
            progress.lastResultRepeat = count > 1 ? count : 0;
        }
        if (BaseLLMExecutor.isRepeatExempt(toolCall.name)) return;
        const pair = `${BaseLLMExecutor.hashResult(key)}|${BaseLLMExecutor.hashResult(comparable)}`;
        if (progress.seen.has(pair)) {
            progress.lastRevisits = (progress.revisits.get(pair) ?? 0) + 1;
            progress.revisits.set(pair, progress.lastRevisits);
            return;
        }
        if (progress.seen.size >= BaseLLMExecutor.PROGRESS_SEEN_CAP) progress.seen.clear();
        progress.seen.add(pair);
        progress.revisits.clear();
        progress.lastRevisits = 0;
    }

    /** Record a call that was refused or denied: it ran nothing and brought nothing. */
    private noteBlocked(): void {
        this.turnState.progress.failures += 1;
    }

    /**
     * Drop what the turn has seen; after a compaction the agent has lost it too.
     * `keepResults` keeps the count of repeated long answers: a turn that keeps
     * compacting has lost the messages, not the evidence that nothing new is
     * coming back (a compaction every lap made every pair look new).
     */
    private forgetProgress(keepResults = false): void {
        const progress = this.turnState.progress;
        progress.seen.clear();
        progress.revisits.clear();
        progress.lastRevisits = 0;
        if (keepResults) return;
        progress.results.clear();
        progress.lastResultRepeat = 0;
    }

    private noteToolRound(): void {
        const progress = this.turnState.progress;
        progress.rounds += 1;
        if (progress.rounds % BaseLLMExecutor.LONG_TURN_NOTICE_EVERY === 0) {
            this.notice('long_turn', `This turn has run ${progress.rounds} tool rounds so far.`);
        }
    }

    /**
     * When the turn has gone round in circles long enough, ask for it to end
     * and return what the agent is told instead of the call's result. Null
     * while there is no cause to stop. A throwing call has no result to
     * replace: its turn ends once the batch is answered.
     */
    private stallStop(toolCall: ToolCall): string | null {
        const { lastRevisits, lastResultRepeat, failures } = this.turnState.progress;
        let reason: LoopGuardReason;
        let told: string;
        let shown: string;
        if (lastRevisits >= BaseLLMExecutor.REVISIT_STOP_AT) {
            const times = lastRevisits + 1;
            reason = 'no_progress';
            told =
                `[loop guard] Ending this turn. \`${toolCall.name}\` has now returned the same result for the same ` +
                `arguments ${times} times, with nothing new in between: you are going round in circles. ` +
                'Do not repeat these calls: use the results you already have, or report what you could not do.';
            shown = `Ended the turn: \`${toolCall.name}\` returned the same result ${times} times with nothing new in between.`;
        } else if (lastResultRepeat >= BaseLLMExecutor.RESULT_REPEAT_STOP_AT) {
            reason = 'no_progress';
            told =
                `[loop guard] Ending this turn. The same result has come back ${lastResultRepeat} times in this ` +
                'turn, with the calls between it changing nothing that shows: the change you keep making does ' +
                'not affect what you keep checking. Do not make it again: read the result carefully, change ' +
                'something that the result depends on, or report what you could not do.';
            shown = `Ended the turn: the same result came back ${lastResultRepeat} times while the calls between it kept changing.`;
        } else if (failures >= BaseLLMExecutor.FAILURE_STOP_AT) {
            reason = 'failures';
            told =
                `[loop guard] Ending this turn. The last ${failures} tool calls all failed or were refused. ` +
                'Do not retry them: use what you already have, or report what you could not do.';
            shown = `Ended the turn: the last ${failures} tool calls all failed or were refused.`;
        } else {
            return null;
        }
        this.notice('loop_guard', shown);
        this.turnState.endRequestedBy = toolCall.name;
        this.turnState.loopStoppedBy = toolCall.name;
        this.turnState.loopStopReason = reason;
        this.forgetProgress();
        this.turnState.progress.failures = 0;
        return told;
    }

    /** The warning to append while the turn is going round in circles, or ''. */
    private idleNudge(toolCall: ToolCall): string {
        const { lastRevisits } = this.turnState.progress;
        const at = BaseLLMExecutor.REVISIT_NUDGE_AT;
        if (lastRevisits < at || (lastRevisits - at) % BaseLLMExecutor.REVISIT_NUDGE_EVERY !== 0) return '';
        const times = lastRevisits + 1;
        this.notice('loop_guard', `Warned the agent: \`${toolCall.name}\` returned the same result ${times} times with nothing new in between.`);
        return (
            `\n\n[loop guard] You have now made this \`${toolCall.name}\` call ${times} times with the same ` +
            'result, and nothing new has come in since the first. Re-running calls cannot produce anything ' +
            'new: use what you already have, try something genuinely different, or finish and report what is ' +
            `missing. This turn ends if it goes on to ${BaseLLMExecutor.REVISIT_STOP_AT + 1} times.`
        );
    }

    /**
     * The other loop signature: one tool, called over and over with DIFFERENT
     * arguments, each call answered with nothing but a short acknowledgement.
     * The exact-repeat guard above cannot see it (the arguments keep
     * changing), yet it is what a model does when a call it believes it is
     * making — a tool that does not exist in this context, or one written out
     * as text — never produces a result: it keeps "trying" with the one tool
     * that does answer, hundreds of times. Long results reset the streak, and tools that
     * READ are left alone entirely: a model reading forty file slices or
     * trying twenty search patterns is working, not looping, even when each
     * answer is short.
     */
    private static readonly STREAK_NUDGE_AT = 10;
    private static readonly STREAK_NUDGE_EVERY = 10;
    private static readonly STREAK_SHORT_RESULT_CHARS = 400;

    /** Tools whose short answers are information, not acknowledgements. */
    private static isStreakExempt(toolName: string): boolean {
        return (
            BaseLLMExecutor.isRepeatExempt(toolName) ||
            /(?:^|_)(?:read|search|grep|glob|list|find|get|show|fetch|query|lookup|symbols?|structure|contents?|diff|log|status)(?:$|_)/i.test(toolName)
        );
    }

    /** Record this call in the same-tool streak and return the nudge to append, or ''. */
    private noteStreak(toolCall: ToolCall, rawText: string): string {
        if (BaseLLMExecutor.isStreakExempt(toolCall.name)) {
            this.turnState.streak = { name: '', count: 0 };
            return '';
        }
        const short = rawText.length <= BaseLLMExecutor.STREAK_SHORT_RESULT_CHARS;
        if (!short || toolCall.name !== this.turnState.streak.name) {
            this.turnState.streak = { name: toolCall.name, count: short ? 1 : 0 };
            return '';
        }
        this.turnState.streak.count += 1;
        const n = this.turnState.streak.count;
        if (n < BaseLLMExecutor.STREAK_NUDGE_AT || (n - BaseLLMExecutor.STREAK_NUDGE_AT) % BaseLLMExecutor.STREAK_NUDGE_EVERY !== 0) {
            return '';
        }
        const names = this.tools.map((t) => `\`${t.name}\``).join(', ');
        return (
            `\n\n[loop guard] You have now called \`${toolCall.name}\` ${n} times in a row with no other ` +
            `tool in between, and every one of those calls returned only a short acknowledgement. ` +
            `If you are waiting for some OTHER tool call to take effect, it is not being executed: ` +
            `the only tools that exist right now are ${names}. A tool that is not in that list cannot ` +
            `be called from here, no matter how the call is written. Do something genuinely ` +
            `different — use what you already have, call a transition or terminator tool if one is ` +
            `listed, or finish with a plain-text answer.`
        );
    }

    /**
     * Answer one round of tool calls, then make the follow-up request unless
     * the turn ends here. Every call of the round is answered in the history
     * before anything else goes out, as every provider requires. Reads
     * (`Tool.readOnly`) overlap, a few at a time; any other call runs alone,
     * in order; results are recorded in call order as they become available,
     * so a long command does not hold back the reads before it.
     *
     * No follow-up is made when the round budget is spent, when the turn was
     * stopped (before the round, by a filter's interrupt sentinel, during a
     * call, or during the compaction before the follow-up), or when a tool
     * ended the turn.
     */
    protected async runToolRound(response: Response, followUp: () => Promise<Response>): Promise<Response> {
        const calls = response.tool_calls;
        if (!calls || calls.length === 0) return response;
        const limited = this.beginAutoToolRound(calls);
        if (limited) return limited;
        this.noteToolRound();

        const stopped = () => `[INTERRUPTED] ${this.interruptReason ?? 'Execution interrupted by user'}`;
        if (this.isInterrupted) {
            for (const toolCall of calls) {
                this.instrumentation?.emit({
                    type: InstrumentationEventType.ToolUseFiltered,
                    data: { toolCall, agentName: this.getName(), reason: this.interruptReason },
                    emitter: this.getName(),
                });
                this.recordToolResult(toolCall.id, stopped());
            }
            return this.interruptedResponse();
        }

        // A filter answering `response: undefined` is the interrupt sentinel:
        // the rest of the batch is still answered, and no follow-up is made.
        let filterInterrupted = false;
        let interruptionReason: string | null = null;
        const runCall = async (toolCall: ToolCall): Promise<string | ToolExecutionResult> => {
            try {
                if (!toolCall.name || toolCall.name.trim().length === 0) {
                    const answer = '[TOOL_ERROR] No tool name provided. Re-emit the tool call with a name field, or call a different tool.';
                    // Answered without dispatch, so it would otherwise bypass
                    // every guard: a provider that drops the name every round
                    // repeats this answer for ever.
                    const repeats = this.noteRepeat(toolCall, answer);
                    this.noteBlocked();
                    return this.stallStop(toolCall) ?? answer + this.loopNudge(toolCall, repeats);
                }
                const allowToolUse = this.toolUseFilter(toolCall);
                if (allowToolUse.allowUse !== true) {
                    this.instrumentation?.emit({
                        type: InstrumentationEventType.ToolUseFiltered,
                        data: { toolCall, agentName: this.getName(), reason: allowToolUse.response || 'Tool use filtered' },
                        emitter: this.getName(),
                    });
                    if (allowToolUse.response === undefined) {
                        filterInterrupted = true;
                        interruptionReason = this.interruptReason ?? interruptionReason;
                        return stopped();
                    }
                    const filtered = `[FILTERED] ${allowToolUse.response}`;
                    // A filter that keeps answering without a dispatch is a loop like any other.
                    const repeats = this.noteRepeat(toolCall, filtered);
                    this.noteBlocked();
                    return this.stallStop(toolCall) ?? filtered + this.loopNudge(toolCall, repeats);
                }
                this.instrumentation?.emit({
                    type: InstrumentationEventType.ToolUseAllowed,
                    data: { toolCall },
                    emitter: this.getName(),
                });
                try {
                    return await this.executeTool(toolCall);
                } catch (error) {
                    return `[TOOL_ERROR] ${toolCall.name} failed: ${error instanceof Error ? error.message : String(error)}`;
                }
            } catch (error) {
                this.instrumentation?.emit({
                    type: InstrumentationEventType.PromptExecutionError,
                    data: { toolCall, agentName: this.getName(), error: error instanceof Error ? error.message : String(error) },
                    emitter: this.getName(),
                });
                return `[TOOL_ERROR] ${toolCall.name}: ${error instanceof Error ? error.message : String(error)}`;
            }
        };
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
                this.recordToolResult(ready.id, completed.get(ready)!);
                completed.delete(ready);
            }
            return result;
        });

        if (filterInterrupted) return this.interruptedResponse(interruptionReason);
        // Stop pressed while a call ran: its result says so, and the model is not asked to go on.
        if (this.isInterrupted) return this.interruptedResponse();
        const endedBy = this.consumeTurnEnd();
        if (endedBy) return this.turnEndedResponse(response, endedBy);

        this.instrumentation?.emit({
            type: InstrumentationEventType.PromptExecutionStarted,
            data: { followUp: true, toolResults: calls.length },
            emitter: this.getName(),
        });
        await this.compactBeforeFollowUp();
        if (this.isInterrupted) return this.interruptedResponse();
        return followUp();
    }

    /** What a turn stopped in a tool round returns: the reason, no calls. */
    private interruptedResponse(reason?: string | null): Response {
        return {
            content: reason || this.interruptReason || 'Execution interrupted by user',
            thinking: undefined,
            tool_calls: undefined,
        };
    }

    /**
     * Put one call's result into the history: a `tool` message with its
     * images, or, when an alternate tool provider writes calls as text, a
     * user message carrying it (there is no native call to answer).
     */
    protected recordToolResult(toolCallId: string | undefined, result: string | ToolExecutionResult): void {
        const content = this.toolResultText(result);
        const images = this.toolResultImages(result);
        if (this.alternateToolProvider) {
            const wrapped = "Here is the return data from the operation: \n\n" + content;
            this.messages.push(images ? { role: 'user', content: wrapped, images } : { role: 'user', content: wrapped });
            return;
        }
        this.messages.push(
            images
                ? { role: 'tool', content, tool_call_id: toolCallId ?? '', images }
                : { role: 'tool', content, tool_call_id: toolCallId ?? '' },
        );
    }

    /** What a request carries: the system prompt, then the history without stray system messages. */
    protected prepareMessageHistory(): Message[] {
        const system = this.getSystemPrompt();
        return [...(system ? [{ role: 'system', content: system }] : []), ...this.getDispatchableMessages()];
    }

    /** The user message for a prompt and its attachments. */
    protected userTurnMessage(prompt: string, attachments?: MessageAttachments): NormalMessage {
        return {
            role: 'user',
            content: prompt,
            ...(attachments?.images?.length ? { images: attachments.images } : {}),
            ...(attachments?.audio?.length ? { audio: attachments.audio } : {}),
        };
    }

    /**
     * Put the model's reply into the history. Its calls go with it unless an
     * alternate tool provider read them out of the text; its reasoning, and
     * what a provider needs to receive that reasoning back, go too.
     */
    protected recordAssistantTurn(response: Response): void {
        const extras = {
            thinking: response.thinking || undefined,
            ...(response.thinkingSignature ? { thinkingSignature: response.thinkingSignature } : {}),
            ...(response.providerReasoning ? { providerReasoning: response.providerReasoning } : {}),
        };
        if (response.tool_calls?.length && !this.alternateToolProvider) {
            this.messages.push({ role: 'assistant', tool_calls: response.tool_calls, content: response.content || undefined, ...extras });
        } else {
            this.messages.push({ role: 'assistant', content: response.content, ...extras });
        }
    }

    /** Text half of a tool result (a bare string IS the text). */
    protected toolResultText(result: string | ToolExecutionResult): string {
        return typeof result === 'string' ? result : (result.content ?? '');
    }

    /** Images a tool result carried, or undefined for a plain string. */
    protected toolResultImages(result: string | ToolExecutionResult): MessageImage[] | undefined {
        if (typeof result === 'string') return undefined;
        return result.images && result.images.length > 0 ? result.images : undefined;
    }

    /**
     * Set the maximum token budget for a single tool response.
     * Responses exceeding this limit are truncated with a summary note.
     * @param tokens Max tokens allowed per tool response (field default 4000;
     *   ConnectionService.createExecutor sets 15000). Pass 0 to disable.
     */
    setToolResponseLimit(tokens: number): void {
        this.maxToolResponseTokens = tokens;
    }

    /**
     * Cap a tool response and persist the full output to disk. Returns
     * the inline payload that should actually flow into the messages
     * list (either the original `result` unchanged, or a
     * head + tail + marker extract pointing at the persisted log file).
     *
     * Goes through `LongOutputStore.captureIfTooLong` so a 500 KB
     * profiler dump or a 50 K-line cmake log becomes a ~60 K-char
     * head + tail with the full content saved at
     * `~/.synagent/logs/<id>.log`. The LLM keeps the most useful
     * slices and a path it can `fs_read` if it ever needs the middle.
     */
    async persistOrTruncateToolResponse(result: string, toolName: string): Promise<string> {
        if (this.maxToolResponseTokens <= 0) return result;

        // Rough character budget — ~3 chars/token is the conservative
        // ratio the legacy path used. Matches the magnitude of
        // setToolResponseLimit's token budget.
        const maxChars = Math.max(1024, Math.floor(this.maxToolResponseTokens * 3));
        if (result.length <= maxChars) return result;

        try {
            const { captureToolResult } = await import('../services/LongOutputStore.js');
            // captureToolResult is structure-aware: a JSON tool result is
            // replaced by a *valid* JSON envelope (full doc persisted to
            // disk) instead of a head+tail+marker that would corrupt it and
            // break downstream JSON.parse. Plain-text results still get the
            // head+tail treatment. `truncated` (without a fullPath) is enough
            // to return here — the envelope is always a safe payload, so we
            // must not fall through to the JSON-breaking substring path.
            // Spill inside the tool root. The file-system tools resolve paths
            // against getEffectiveWorkingDirectory() and refuse anything
            // outside it, so a spill under ~/.synagent/logs (the fallback when
            // no directory is passed) would be named by the hint but not
            // readable. getEffectiveWorkingDirectory() falls back to
            // process.cwd() — the same root the tools use when no working
            // directory has been published — so the spill is reachable.
            // LongOutputStore falls back to ~/.synagent/logs when this
            // directory is not writable (read-only tree, packaged app, or
            // <cwd>/.synagent existing as a file), so an unwritable tool root
            // degrades to a payload a shell can still recover rather than
            // losing it.
            const cwd = getEffectiveWorkingDirectory();
            const captured = await captureToolResult(result, {
                maxChars,
                label: toolName,
                directory: path.join(cwd, '.synagent', 'logs'),
            });
            if (captured.truncated) {
                const estimatedTokens = Math.ceil(result.length / 4);
                this.instrumentation?.emit({
                    type: InstrumentationEventType.ToolResponseTruncated,
                    data: {
                        toolName,
                        originalEstimatedTokens: estimatedTokens,
                        originalLength: result.length,
                        maxTokens: this.maxToolResponseTokens,
                        truncatedLength: captured.text.length,
                        persistedTo: captured.fullPath,
                    },
                    emitter: this.getName(),
                });
                return captured.text;
            }
            // Capture failed silently (read-only fs, etc) — fall
            // through to the legacy head-only path so we still trim
            // the inline payload to a safe size.
        } catch (err) {
            console.warn(
                '[BaseLLMExecutor] captureIfTooLong failed for tool response; falling back to legacy truncate:',
                err instanceof Error ? err.message : err,
            );
        }
        return this.truncateToolResponseIfNeeded(result, toolName);
    }

    /**
     * Truncate a tool response if it exceeds the configured token budget.
     * Uses a fast character-based estimate (~4 chars per token) for performance.
     */
    truncateToolResponseIfNeeded(result: string, toolName: string): string {
        if (this.maxToolResponseTokens <= 0) {
            return result;
        }

        // Fast character-based estimate: ~4 chars per token (conservative for JSON)
        const estimatedTokens = Math.ceil(result.length / 4);
        if (estimatedTokens <= this.maxToolResponseTokens) {
            return result;
        }

        // Truncate to roughly the token budget (conservative: 3 chars per token for truncated portion)
        const maxChars = Math.floor(this.maxToolResponseTokens * 3);
        const truncated = result.substring(0, maxChars);
        const truncationNote = `\n\n[Response truncated: ${estimatedTokens.toLocaleString()} estimated tokens exceeded limit of ${this.maxToolResponseTokens.toLocaleString()} for tool '${toolName}'. Showing first ${maxChars.toLocaleString()} chars of ${result.length.toLocaleString()} total.]`;

        this.instrumentation?.emit({
            type: InstrumentationEventType.ToolResponseTruncated,
            data: {
                toolName,
                originalEstimatedTokens: estimatedTokens,
                originalLength: result.length,
                maxTokens: this.maxToolResponseTokens,
                truncatedLength: truncated.length + truncationNote.length
            },
            emitter: this.getName()
        });

        return truncated + truncationNote;
    }

    getTool(name: string): Tool | undefined {
        return this.tools.find(t => t.name === name);
    }
    
    /** A copy: a caller that saves it and restores it later must not see later additions. */
    listTools(): Tool[] {
        return [...this.tools];
    }

    setAlternateToolProvider(provider: AlternateToolProvider): void {
        this.alternateToolProvider = provider;
    }
    
    getAlternateToolProvider(): AlternateToolProvider | null {
        return this.alternateToolProvider;
    }

    getName(): string {
        return this.name;
    }

    setName(name: string): void {
        this.name = name;
    }

    // Real-time monitoring implementation
    getCurrentTokenUsage(): TokenUsage | null {
        return this.currentUsage;
    }

    /** `total` as a share of the window, 0–100; undefined without a window. */
    private percentOfWindow(total: number): number | undefined {
        if (!this.maxContextSize || this.maxContextSize <= 0 || total < 0) return undefined;
        return Math.min(100, Math.max(0, (total / this.maxContextSize) * 100));
    }

    /**
     * Emit the `TokenUsageUpdated` event in the shape consumed by the
     * desktop UI's session-view reducer (`kind: 'usage_update'`,
     * top-level `usage` / `maxContextSize` / `usagePercent` fields).
     *
     * Centralised so all three update paths
     * (`updateTokenUsageFromApiResponse`, `updateTokenUsageFromMessages`,
     * `updateUsageFromHistory`) deliver an identically-shaped event;
     * previously only the history-based path emitted, so providers
     * that update via the API-response or messages-fallback paths
     * (Anthropic, Mistral, etc.) silently left the desktop badge
     * unrendered for the entire session.
     *
     * `method` is plumbed through for diagnostics — the UI ignores it
     * but it's useful in logs when several update paths fire in quick
     * succession on the same tick.
     */
    private emitUsageUpdateEvent(
        usage: TokenUsage,
        method: 'api-response' | 'messages-fallback' | 'history-based',
    ): void {
        const maxContextSize = this.maxContextSize ?? null;
        const total = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
        const usagePercent = total > 0 ? this.percentOfWindow(total) ?? null : null;
        this.instrumentation?.emit({
            type: InstrumentationEventType.TokenUsageUpdated,
            data: {
                kind: 'usage_update',
                usage,
                maxContextSize,
                usagePercent,
                executor: this.getName(),
                method,
            },
            emitter: this.getName(),
        });
    }

    /**
     * Update currentUsage from a provider API response, if token tracking is enabled.
     * Uses provider-specific extractTokenUsage implementation when available.
     */
    protected async updateTokenUsageFromApiResponse(apiResponse: unknown): Promise<void> {
        if (!this.tokenTrackingEnabled) {
            return;
        }

        const usage = this.extractTokenUsage(apiResponse);
        if (!usage) {
            return;
        }

        const totalTokens = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);

        this.currentUsage = {
            ...usage,
            totalTokens,
            percentageOfMax: this.percentOfWindow(totalTokens),
            timestamp: usage.timestamp ?? new Date(),
            model: usage.model ?? this.getModel() ?? undefined
        };

        // Pair the provider's prompt count with the estimate of the same
        // request (noteRequestEstimate) so the next checkContextLimit
        // reflects this provider's tokeniser.
        this.recordCalibrationSampleFromUsage(usage);
        this.emitUsageUpdateEvent(this.currentUsage, 'api-response');
    }

    /**
     * Record a calibration sample from a parsed provider usage
     * record. Pulled out of `updateTokenUsageFromApiResponse` so the
     * history-tracking path (`updateUsageFromHistory`) can hit the
     * same calibration logic without duplicating the EMA / sanity
     * checks.
     */
    protected recordCalibrationSampleFromUsage(usage: TokenUsage): void {
        const real = usage.inputTokens;
        const estimate = this.lastPromptEstimateTokens;
        const model = usage.model ?? this.getModel();
        if (
            typeof real === 'number' && real > 0 &&
            typeof estimate === 'number' && estimate > 0 &&
            typeof model === 'string' && model.length > 0
        ) {
            const ratio = this.calibrationStore.recordSample(model, estimate, real);
            if (ratio !== null) {
                this.instrumentation?.emit({
                    type: InstrumentationEventType.TokenUsageUpdated,
                    data: {
                        kind: 'calibration_sample',
                        model,
                        estimatedPromptTokens: estimate,
                        realPromptTokens: real,
                        newRatio: ratio,
                        executor: this.getName(),
                    },
                    emitter: this.getName(),
                });
            }
        }
        // One-shot consumption: a sample is paired with exactly the
        // most recent checkContextLimit, never replayed on later
        // responses (which would double-count if multiple responses
        // came in for the same estimate, e.g. retries).
        this.lastPromptEstimateTokens = null;
    }

    /**
     * Fallback: estimate usage purely from messages when provider does not return usage.
     * Uses TikTokenService and respects maxContextSize for percentage calculation.
     */
    protected async updateTokenUsageFromMessages(messages: Message[], responseContent?: string): Promise<void> {
        if (!this.tokenTrackingEnabled) {
            return;
        }

        console.log(`[BaseLLMExecutor] Starting token usage update for ${messages.length} messages`);
        
        const model = this.getModel() || 'gpt-3.5-turbo';
        const inputTokens = await this.tokenService.countTokensForMessages(messages, model);
        
        // Estimate output tokens if response content is provided
        let outputTokens = 0;
        if (responseContent) {
            outputTokens = await this.tokenService.countTokens(responseContent, model);
        }

        const totalTokens = inputTokens + outputTokens;

        console.log(`[BaseLLMExecutor] Updated token usage from messages:`, {
            inputTokens,
            outputTokens,
            totalTokens,
            messageCount: messages.length,
            hasResponseContent: !!responseContent
        });

        this.currentUsage = {
            inputTokens,
            outputTokens,
            totalTokens,
            percentageOfMax: this.percentOfWindow(totalTokens),
            timestamp: new Date(),
            model
        };

        // Same notification the api-response path emits — without it
        // the legacy "no usage in response" fallback would never refresh
        // the desktop badge either.
        this.emitUsageUpdateEvent(this.currentUsage, 'messages-fallback');

        console.log(`[BaseLLMExecutor] Token usage update completed`);
    }

    /**
     * Counts of messages already counted, so the context check before every
     * follow-up request counts only the new ones: recounting a near-full
     * 1M-token history blocked the event loop for 2–3 s a round. Keyed by the
     * message object; the shape catches one edited in place.
     */
    private readonly messageTokens = new WeakMap<Message, { model: string; shape: string; tokens: number }>();

    private static messageShape(message: Message): string {
        const m = message as { role: string; content?: unknown; thinking?: unknown; tool_calls?: unknown };
        return JSON.stringify([m.role, m.content, m.thinking, m.tool_calls]);
    }

    async estimateTokensForMessages(messages: Message[]): Promise<number> {
        try {
            const model = this.getModel() || 'gpt-3.5-turbo';
            let total = 0;
            for (const message of messages) {
                const shape = BaseLLMExecutor.messageShape(message);
                const known = this.messageTokens.get(message);
                if (known && known.model === model && known.shape === shape) {
                    total += known.tokens;
                    continue;
                }
                const tokens = await this.tokenService.countTokensForMessages([message], model);
                this.messageTokens.set(message, { model, shape, tokens });
                total += tokens;
            }
            return total;
        } catch (error) {
            console.warn('Token counting failed, using approximation:', error);
            // Fallback to character-based estimation
            return messages.reduce((total, msg) => {
                if ('content' in msg && msg.content) {
                    return total + msg.content.length;
                }
                return total;
            }, 0) / 4;
        }
    }

    // Context management implementation
    setMaxContextSize(size: number | null): void {
        this.maxContextSize = size;
        
        // Emit instrumentation event
        this.instrumentation?.emit({
            type: InstrumentationEventType.MaxContextSizeUpdated,
            data: {
                maxContextSize: size,
                executor: this.getName()
            },
            emitter: this.getName()
        });
    }

    getMaxContextSize(): number | null {
        return this.maxContextSize;
    }

    /** The last {@link requestOverheadTokens} count, keyed by the text it counted. */
    private overheadMemo: { model: string; system: string; tools: string; tokens: number } | null = null;

    /**
     * Tokens every request spends besides the history: the system prompt and
     * the tool definitions (none when an alternate tool provider writes the
     * tools into the system prompt instead). Tool schemas alone can be a
     * sizeable share of a small window.
     */
    protected async requestOverheadTokens(model: string): Promise<number> {
        const system = this.getSystemPrompt() ?? '';
        const definitions = this.alternateToolProvider ? [] : this.getTools();
        let tools = '';
        try {
            if (definitions.length) tools = JSON.stringify(definitions.map((tool) => BaseLLMExecutor.toolToOpenAIFormat(tool)));
        } catch {
            // A schema JSON cannot carry is left out of the count, not allowed to fail the check.
        }
        const memo = this.overheadMemo;
        if (memo && memo.model === model && memo.system === system && memo.tools === tools) return memo.tokens;
        const tokens = await this.tokenService.countTokens(system, model) + await this.tokenService.countTokens(tools, model);
        this.overheadMemo = { model, system, tools, tokens };
        return tokens;
    }

    /** Share of the window past which an automatic follow-up compacts first. */
    private static readonly FOLLOW_UP_COMPACT_AT = 0.75;

    /**
     * Before an automatic follow-up request (the next completion after a tool
     * round), compact when the request would fill three quarters of the
     * window, aiming at half: the rule chats and workflow states apply before
     * each prompt (ChatSession / StateMachineAgent `maybeCompactBeforeSend`).
     * Without it one long tool loop grows until the provider refuses it. A
     * compaction that cannot get under the trigger is not tried again this
     * turn; the reactive overflow path still stands behind it. Never throws.
     */
    protected async compactBeforeFollowUp(): Promise<void> {
        const window = this.maxContextSize;
        if (!window || window <= 0 || this.turnState.followUpCompactionStuck) return;
        try {
            const trigger = window * BaseLLMExecutor.FOLLOW_UP_COMPACT_AT;
            const check = await this.checkContextLimit();
            if (check.estimatedTokens < trigger) return;
            const result = await this.condenseContextIfNeeded('', { targetTokenLimit: Math.max(1024, Math.floor(window * 0.5)) });
            if (result.condensingApplied && result.condensedTokens >= trigger) this.turnState.followUpCompactionStuck = true;
        } catch (error) {
            console.warn(
                `[${this.getName()}] compaction before a follow-up request failed:`,
                error instanceof Error ? error.message : error,
            );
        }
    }

    async checkContextLimit(prompt?: string): Promise<ContextLimitCheck> {
        return this.checkAgainst(this.maxContextSize, prompt);
    }

    /** {@link checkContextLimit} against `budget` instead of the window (a compaction's target). */
    private async checkAgainst(budget: number | null, prompt?: string): Promise<ContextLimitCheck> {
        if (!budget) {
            return {
                willExceedLimit: false,
                estimatedTokens: 0,
                maxContextSize: 0,
                availableTokens: Number.MAX_SAFE_INTEGER,
                condensingRequired: false
            };
        }

        const messages = prompt ?
            [...this.messages, { role: 'user', content: prompt }] :
            this.messages;

        const model = this.getModel() || 'gpt-3.5-turbo';
        const fixed = await this.requestOverheadTokens(model);
        const rawEstimate = fixed + await this.estimateTokensForMessages(messages);

        // Apply the per-model calibration ratio so the trigger is
        // measured against the provider's real prompt size rather
        // than our TikToken approximation. See TokenCalibrationStore
        // for why this exists (non-TikToken tokenisers like Llama /
        // Qwen routinely produce 1.2× – 1.8× the count we estimate,
        // which would make the 75% compaction trigger fire too late).
        const calibrationRatio = this.calibrationStore.getRatio(model);
        const estimatedTokens = Math.ceil(rawEstimate * calibrationRatio);
        // Stash the *raw* estimate (not the calibrated one) for the
        // next post-response sample. The provider's usage.prompt_tokens
        // is the calibrated target — we want sample = real / raw, not
        // real / (raw * ratio).
        this.lastPromptEstimateTokens = rawEstimate;

        const willExceedLimit = estimatedTokens > budget;
        // The budget is in the provider's tokens; the plan is cut in ours, so
        // it is converted by the calibration ratio first (planned against the
        // raw budget, the kept tail is too large by that ratio). The history
        // gets what the per-request text leaves.
        const condensingPlan = willExceedLimit ?
            await this.tokenService.estimateWithCondensing(
                this.messages,
                prompt || '',
                model,
                Math.max(0, Math.floor(budget / (calibrationRatio > 0 ? calibrationRatio : 1)) - fixed),
            ) :
            undefined;

        return {
            willExceedLimit,
            estimatedTokens,
            maxContextSize: budget,
            availableTokens: Math.max(0, budget - estimatedTokens),
            condensingRequired: willExceedLimit,
            condensingPlan: condensingPlan?.condensingPlan
        };
    }

    /** Where compactions record the messages they move out of context; see {@link historyArchiveFile}. */
    private historyArchivePath: string | null = null;
    private readonly historyArchiveSuffix = randomBytes(4).toString('hex');

    /**
     * Name the file compactions write the summarised messages to. A chat sets
     * one per session, so its file runs on across resumes; unset, an executor
     * uses its own under the working directory.
     */
    setHistoryArchivePath(file: string | null): void {
        this.historyArchivePath = file;
    }

    /**
     * Under the working directory (`.synagent/history/`), beside the spilled
     * tool results, so the agent's own file tools can read it.
     * `SYNDATIS_HISTORY_DIR` overrides the directory (the test configs set it).
     */
    protected historyArchiveFile(): string {
        if (this.historyArchivePath) return this.historyArchivePath;
        const session = (getSessionContext()?.sessionId ?? 'run').replace(/[^\w.-]+/g, '_');
        const dir = process.env.SYNDATIS_HISTORY_DIR || path.join(getEffectiveWorkingDirectory(), '.synagent', 'history');
        return path.join(dir, `${session}-${this.historyArchiveSuffix}.md`);
    }

    async condenseContextIfNeeded(
        prompt: string,
        options?: { targetTokenLimit?: number },
    ): Promise<ContextCondensationResult> {
        // Preemptive callers (e.g. StateMachineAgent.maybeCompactBeforeSend
        // at 75% of the window) plan against a smaller target; without one
        // the plan is against the window itself (reactive overflow).
        const forcedBudget =
            options?.targetTokenLimit && options.targetTokenLimit > 0
                ? options.targetTokenLimit
                : null;
        // Stop pressed during the compaction ends it. One left over from a
        // turn stopped earlier (the flag stays set until the next turn) does
        // not: the compact button works on a stopped chat.
        const outerSignal = this.compactionSignal;
        this.compactionSignal = this.isInterrupted ? undefined : this.getAbortSignal();
        try {
            return await this.condense(prompt, forcedBudget);
        } finally {
            this.compactionSignal = outerSignal;
        }
    }

    /** The signal summary requests of the running compaction go out under; see condenseContextIfNeeded. */
    private compactionSignal: AbortSignal | undefined;

    private compactionStopped(): boolean {
        return this.compactionSignal?.aborted === true;
    }

    private async condense(prompt: string, forcedBudget: number | null): Promise<ContextCondensationResult> {
        const check = await this.checkAgainst(forcedBudget ?? this.maxContextSize, prompt);

        if (!check.condensingRequired || !check.condensingPlan) {
            return {
                originalTokens: check.estimatedTokens,
                condensedTokens: check.estimatedTokens,
                condensingApplied: false,
                strategy: 'none',
                preservedMessageCount: this.messages.length,
                condensedMessageCount: 0
            };
        }

        const plan = check.condensingPlan;
        const anchorMessages = plan.anchorMessages ?? [];
        // Nothing between the opening and the kept turns: there is nothing
        // to summarise, and reporting a compaction would claim a change.
        if (plan.summarizeMessages.length === 0) {
            return {
                originalTokens: check.estimatedTokens,
                condensedTokens: check.estimatedTokens,
                condensingApplied: false,
                strategy: 'none',
                preservedMessageCount: this.messages.length,
                condensedMessageCount: 0
            };
        }

        // Assemble anchor -> replacement-for-the-middle -> tail, in that
        // order. The condensed history has to read oldest to newest: a
        // summary opens by restating the current goal, so appending it
        // after the newest turns makes it the last thing the model reads
        // and it starts the task over.
        const condensedMessages: Message[] = [...anchorMessages];

        if (plan.summarizeMessages.length > 0) {
            // The full text goes to the history file first, so the summary
            // can say where to read what it leaves out. An earlier summary
            // in the middle is not recorded again: its messages already are.
            const archived = await appendHistory(
                this.historyArchiveFile(),
                plan.summarizeMessages.filter((m) => !isCompactionSummary(m)),
                anchorMessages,
                path.join(FileService.getSynagentDir(), 'logs', 'history'),
            );
            // Summarising is the only way the middle is ever replaced.
            // `summarizeMessages` falls back to deterministic truncation
            // when the provider call fails, so this always yields
            // something rather than dropping the middle on the floor.
            condensedMessages.push(
                await this.summarizeMessages(plan.summarizeMessages, plan.strategy, archived),
            );
        }

        condensedMessages.push(...plan.preserveMessages);

        // Invariant: `this.messages` MUST NOT contain any
        // role:'system' entries. The genuine system prompt lives
        // on `this.systemPrompt` and is prepended at dispatch
        // time. A second system message anywhere in `messages`
        // lands mid-list on the wire and trips Jinja's "System
        // message must be at the beginning" guard (llama.cpp /
        // most chat templates). Scrub here as a hard backstop —
        // even if a strategy or provider override regresses and
        // emits role:'system', this strips it before it can
        // reach the wire.
        const scrubbed = condensedMessages.filter((m) => m.role !== 'system');
        if (scrubbed.length !== condensedMessages.length) {
            console.warn(
                `[BaseLLMExecutor] Scrubbed ${condensedMessages.length - scrubbed.length} stray system message(s) from condensed history.`,
            );
        }
        this.keepTurnStart(this.messages, scrubbed);
        this.messages = scrubbed;
        // The agent no longer remembers what it read, so reading it again is not
        // a loop. The count of identical long answers survives: this turn has
        // lost the messages, not the evidence that nothing new is coming back.
        this.forgetProgress(true);

        // Measure the result the SAME way `checkContextLimit` measured the
        // input — calibrated. Reporting a calibrated `originalTokens`
        // against a raw `condensedTokens` invents a reduction out of the
        // calibration ratio alone: a compaction that removed nothing at
        // all still looked like it had halved the context, which is
        // exactly how a no-op stayed invisible.
        const model = this.getModel() || 'gpt-3.5-turbo';
        const condensedRaw = await this.requestOverheadTokens(model) + await this.estimateTokensForMessages(this.messages);
        const condensedTokens = Math.ceil(condensedRaw * this.calibrationStore.getRatio(model));
        // The estimate taken before the compaction no longer describes what goes out next.
        this.lastPromptEstimateTokens = condensedRaw;

        // Emit instrumentation event
        this.instrumentation?.emit({
            type: InstrumentationEventType.ContextCondensed,
            data: {
                originalTokens: check.estimatedTokens,
                condensedTokens,
                strategy: plan.strategy,
                executor: this.getName(),
                targetTokenLimit: forcedBudget ?? undefined,
            },
            emitter: this.getName()
        });

        return {
            originalTokens: check.estimatedTokens,
            condensedTokens,
            condensingApplied: true,
            strategy: plan.strategy,
            preservedMessageCount: anchorMessages.length + plan.preserveMessages.length,
            condensedMessageCount: plan.summarizeMessages.length
        };
    }

    /**
     * Does this provider error mean "the request payload exceeded the
     * model's context window"? Matched on message text (and OpenAI's
     * error code) because every server words it differently — OpenAI
     * ("maximum context length"), llama.cpp ("exceeds the available
     * context size"), Anthropic ("input is too long"), etc.
     */
    protected isContextOverflowError(err: unknown): boolean {
        const e = err as { code?: unknown; error?: { code?: unknown }; message?: unknown } | null;
        const code = e?.code ?? e?.error?.code;
        if (code === 'context_length_exceeded') return true;
        return isContextOverflowMessage(e?.message ?? err);
    }

    /**
     * Should a failed request be compacted for? When the provider says the
     * input is too long in words we know, or when it refuses the request
     * outright (HTTP 400) and our own estimate already exceeds the window:
     * some providers answer an over-long request with a bare "400 The input
     * you provided is invalid".
     */
    protected async looksLikeContextOverflow(err: unknown): Promise<boolean> {
        if (this.isContextOverflowError(err)) return true;
        const status = (err as { status?: unknown } | null)?.status;
        if (status !== 400 || !this.maxContextSize) return false;
        try {
            const check = await this.checkContextLimit();
            return check.estimatedTokens > this.maxContextSize;
        } catch {
            return false;
        }
    }

    /**
     * Compute a compaction target (in OUR estimated tokens) after a
     * context-overflow rejection. Prefers the hard limit the provider
     * states in the error ("maximum context length is N tokens") over
     * the configured `maxContextSize`; aims at HALF the window so the
     * retried turn has runway for the reply and follow-up tool rounds.
     * The margin also absorbs our estimator undershooting non-TikToken
     * tokenisers. Returns 0 when no limit can be determined.
     */
    protected overflowCompactionTarget(err: unknown): number {
        const msg = String((err as { message?: unknown } | null)?.message ?? err ?? '');
        const { ceiling, requested } = parseContextOverflowSizes(msg);
        // The provider's own ceiling is authoritative. Teach it to this
        // executor when the connection never declared one, so later turns
        // get preflight and follow-up compaction instead of failing again.
        if (ceiling && !this.maxContextSize) this.setMaxContextSize(ceiling);
        const limit = ceiling ?? this.maxContextSize ?? 0;
        if (limit > 0) return Math.max(1024, Math.floor(limit * 0.5));
        // No stated or configured limit — the request size is the only
        // number we have; halving it is the best available guess.
        if (requested) return Math.max(1024, Math.floor(requested * 0.5));
        return 0;
    }

    /**
     * Our own calibrated estimate of the request currently in `messages`.
     * `checkContextLimit` cannot supply it without a declared window: its
     * `checkAgainst(null)` short-circuits to zero. Used only on the reactive
     * overflow path, where the provider has told us the payload was too big
     * even though it gave us no number to aim at.
     */
    private async estimatedPromptTokens(): Promise<number> {
        try {
            const model = this.getModel() || 'gpt-3.5-turbo';
            const raw = await this.requestOverheadTokens(model) + await this.estimateTokensForMessages(this.messages);
            return Math.ceil(raw * this.calibrationStore.getRatio(model));
        } catch {
            return 0;
        }
    }

    /**
     * Reactive companion to `condenseContextIfNeeded`: called from a
     * provider-overflow catch block. Compacts the live history toward
     * the target derived from the error and reports whether anything
     * shrank (callers rebuild the request payload and retry only when
     * it did — retrying an identical payload would loop forever).
     *
     * A numberless error ("Context size has been exceeded.") has no stated
     * ceiling and no request size, so the target comes from halving our own
     * calibrated estimate of the refused payload. If that compaction cannot
     * shrink the history, the deterministic collapse is the last resort.
     */
    protected async compactAfterOverflow(err: unknown): Promise<boolean> {
        let target = this.overflowCompactionTarget(err);
        if (target <= 0) {
            const estimate = await this.estimatedPromptTokens();
            if (estimate > 0) target = Math.max(1024, Math.floor(estimate * 0.5));
        }
        if (target <= 0) return this.collapseAfterOverflow();
        this.instrumentation?.emit({
            type: InstrumentationEventType.PromptExecutionError,
            data: `Context overflow at provider — compacting history to ~${target} tokens and retrying`,
            emitter: this.getName(),
        });
        try {
            const result = await this.condenseContextIfNeeded('', { targetTokenLimit: target });
            if (!result.condensingApplied) return this.collapseAfterOverflow();
            // A strategy that reports success but leaves the payload the
            // same size has made no progress; try the deterministic path.
            if (
                typeof result.originalTokens === 'number' && typeof result.condensedTokens === 'number' &&
                result.condensedTokens >= result.originalTokens
            ) {
                return this.collapseAfterOverflow();
            }
            return true;
        } catch (condenseErr) {
            console.warn(
                `[${this.getName()}] overflow compaction failed:`,
                condenseErr instanceof Error ? condenseErr.message : condenseErr,
            );
            return this.collapseAfterOverflow();
        }
    }

    /**
     * Last-resort overflow recovery with no ceiling and no planner: render
     * the history into one capped user message, as StateMachineAgent does.
     * Returns true only when the payload actually got smaller, so the caller
     * never resends an identical request.
     */
    private async collapseAfterOverflow(): Promise<boolean> {
        if (this.messages.length === 0) return false;
        try {
            const result = await this.collapseHistoryToSingleUserMessage('Compacted on overflow recovery');
            // Fewer messages is not enough: the rendered roles and header can
            // make a short history longer. Only a smaller payload is progress.
            return result.collapsedChars < result.originalChars;
        } catch (collapseErr) {
            console.warn(
                `[${this.getName()}] overflow history collapse failed:`,
                collapseErr instanceof Error ? collapseErr.message : collapseErr,
            );
            return false;
        }
    }

    // Configuration methods
    setTokenTrackingEnabled(enabled: boolean): void {
        this.tokenTrackingEnabled = enabled;
        this.instrumentation?.emit({
            type: InstrumentationEventType.TokenTrackingEnabled,
            data: {
                enabled,
                executor: this.getName()
            },
            emitter: this.getName()
        });
    }

    // Abstract methods for provider-specific implementation
    protected extractTokenUsage(_apiResponse: unknown): TokenUsage | null {
        // Default implementation - providers should override
        return null;
    }

    /**
     * Replace the middle of a too-long history with one summary message.
     *
     * A middle larger than one summary request can carry is summarised in
     * parts sized to the window (`summaryChunkChars`), oldest first, and the
     * parts' summaries are then merged. Sent whole, the near-million-token
     * middle of a long chat overflowed the summariser as well, and the
     * fallback kept its first 2,000 characters: the agent read that as a new
     * task. A part that cannot be summarised keeps a short excerpt rather
     * than sinking the rest.
     */
    protected async summarizeMessages(messages: Message[], _strategy: string, archived?: ArchivedRange | null): Promise<Message> {
        // Text, and what each step called: a step that only called tools has
        // no text, and leaving it out hid from the summariser what was done.
        const lines = messages
            .map(msg => {
                const content = typeof (msg as any).content === 'string' ? (msg as any).content : '';
                const calls = ((msg as any).tool_calls ?? []) as Array<{ name: string; arguments: unknown }>;
                const called = calls.map(c => `  → ${c.name}(${JSON.stringify(c.arguments ?? {}).slice(0, 300)})`).join('\n');
                return content || called ? `${msg.role}: ${content}${called ? `\n${called}` : ''}` : '';
            })
            .filter(Boolean);
        const combinedContent = lines.join('\n');
        const pointer = archived
            ? `The full text of what this replaces — reasoning, tool calls and results included — is in ${archived.path}, ` +
              `messages #${archived.from}–#${archived.to} (#1 is the opening request${archived.from > 1 ? `; #1–#${archived.from - 1} are what earlier compactions moved there` : ''}). ` +
              `Read it with fs_read or search it with fs_search when you need a detail this summary leaves out.\n\n`
            : '';

        const truncateFallback = (note: string): Message => ({
            role: 'user',
            content:
                `${COMPACTION_SUMMARY_PREFIX} — ${note}]\n` + pointer +
                `${combinedContent.substring(0, 2000)}` +
                `${combinedContent.length > 2000 ? '\n…[transcript truncated]…' : ''}`,
        });

        if (combinedContent.trim().length === 0) return truncateFallback('empty transcript');

        try {
            const chunks = chunkTranscript(lines, this.summaryChunkChars());
            let summary: string | undefined;
            if (chunks.length === 1) {
                summary = (await this.requestCompactionSummary(chunks[0]))?.trim();
            } else {
                const parts: string[] = [];
                for (let i = 0; i < chunks.length; i++) {
                    const request = `[Part ${i + 1} of ${chunks.length} of one conversation, oldest first]\n${chunks[i]}`;
                    let part: string | undefined;
                    // One more try per part: a single 429 would otherwise cut a part to an excerpt.
                    for (let attempt = 1; attempt <= 2 && !part; attempt++) {
                        if (this.compactionStopped()) throw this.interruptError();
                        try {
                            part = (await this.requestCompactionSummary(request))?.trim();
                        } catch (error) {
                            if (this.compactionStopped()) throw this.interruptError();
                            console.warn(`[${this.getName()}] compaction summary of part ${i + 1}/${chunks.length} failed (attempt ${attempt}):`, error instanceof Error ? error.message : error);
                        }
                    }
                    parts.push(part || `(this part could not be summarised; it began:)\n${chunks[i].substring(0, 800)}`);
                }
                if (this.compactionStopped()) throw this.interruptError();
                const joined = parts.map((part, i) => `## Part ${i + 1} of ${parts.length}\n${part}`).join('\n\n');
                let merged: string | undefined;
                try {
                    merged = (await this.requestCompactionSummary(
                        `[Summaries of ${parts.length} consecutive parts of one conversation, oldest first. ` +
                            'Merge them into one summary of the whole conversation.]\n' + joined,
                    ))?.trim();
                } catch (error) {
                    if (this.compactionStopped()) throw this.interruptError();
                    console.warn(`[${this.getName()}] merging ${parts.length} compaction summaries failed:`, error instanceof Error ? error.message : error);
                }
                summary = merged || joined;
            }
            if (!summary) return truncateFallback('provider summary unavailable');
            return {
                role: 'user',
                content:
                    `${COMPACTION_SUMMARY_PREFIX} — LLM-generated summary of ${messages.length} prior message(s)` +
                    `${chunks.length > 1 ? `, summarised in ${chunks.length} parts` : ''}]\n` + pointer +
                    summary,
            };
        } catch (error) {
            // A stopped compaction leaves the history as it was rather than replace it with excerpts.
            if (this.compactionStopped()) throw this.interruptError();
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`[${this.getName()}] compaction summary failed (${message}); using deterministic truncation.`);
            return truncateFallback(`LLM summary failed: ${message}`);
        }
    }

    /**
     * The most transcript one summary request carries: half the model's real
     * window (the provider's tokens, converted to ours), at a conservative 3
     * characters a token, whatever target the compaction aims at. Unknown
     * window: 120K characters.
     */
    protected summaryChunkChars(): number {
        const window = this.maxContextSize;
        if (!window || window <= 0) return 120_000;
        const ratio = this.calibrationStore.getRatio(this.getModel() || 'gpt-3.5-turbo') || 1;
        return Math.max(8_000, Math.min(300_000, Math.floor((window / ratio) * 0.5 * 3)));
    }

    /** The compaction summary: an isolated one-shot request to this executor's model, which Stop aborts. */
    protected async requestCompactionSummary(transcript: string): Promise<string | undefined> {
        // The summary itself is asked to stay under 1,500 tokens; the rest is
        // room for a reasoning model's thinking, which counts against this cap.
        const signal = this.compactionSignal ?? (this.isInterrupted ? undefined : this.getAbortSignal());
        return this.requestOneShot(COMPACTION_SYSTEM_PROMPT, COMPACTION_USER_PROMPT_PREFIX + transcript, 8000, signal);
    }

    /**
     * One isolated request to this executor's model: a system prompt and one
     * user message, outside the conversation (its history, tools and
     * instrumentation are untouched). For small judgements made on the side,
     * like a compaction summary or which guidelines fit a delegation.
     * Undefined when the provider has none. While the connection is out, its
     * fallback answers.
     */
    async requestOneShot(system: string, user: string, maxTokens = 2000, signal?: AbortSignal): Promise<string | undefined> {
        return this.withFailover({
            send: () => this.oneShot(system, user, maxTokens, signal),
            hand: (fallback) => fallback.requestOneShot(system, user, maxTokens, signal),
            stopped: () => signal?.aborted === true,
        });
    }

    /** The provider's own one-shot request, on this connection only. */
    protected async oneShot(_system: string, _user: string, _maxTokens: number, _signal?: AbortSignal): Promise<string | undefined> {
        return undefined;
    }

    /**
     * Aggressive, template-safe history compaction. Replaces
     * `this.messages` with a single `user`-role message that contains
     * the entire prior conversation rendered as plaintext
     * (`role: content` per line).
     *
     * The genuine system prompt lives on `this.systemPrompt` (not in
     * `this.messages`), so it is automatically preserved at the
     * beginning of every dispatch — the issue this method addresses
     * is *strategy*-emitted synthetic system messages getting inserted
     * mid-list and tripping the Jinja "System message must be at the
     * beginning" guard in llama.cpp-server.
     *
     * Used by `StateMachineAgent.attemptContextCondensation` as the
     * primary recovery move when the wire-side provider has rejected
     * a request — predictable shape, single round-trip, no template
     * surprises.
     *
     * Returns the compacted token estimate so callers can decide
     * whether to apply additional measures (e.g. drop the system
     * prompt or reduce the per-tool cap further).
     */
    async collapseHistoryToSingleUserMessage(
        label = 'Compacted conversation history',
        options: { maxChars?: number } = {},
    ): Promise<{
        originalCount: number;
        collapsedCount: number;
        originalChars: number;
        collapsedChars: number;
        persistedTo?: string;
    }> {
        const before = this.messages;
        const originalChars = before.reduce(
            (acc, m) => acc + (typeof (m as any).content === 'string' ? (m as any).content.length : 0),
            0,
        );
        const renderedLines: string[] = [];
        for (const m of before) {
            const content = typeof (m as any).content === 'string' ? (m as any).content : '';
            const callPreview = (m as any).tool_calls
                ? ` [tool_calls: ${((m as any).tool_calls as Array<{ name?: string }>)
                    .map((tc) => tc.name ?? '?')
                    .join(', ')}]`
                : '';
            const callIdSuffix =
                m.role === 'tool' && (m as any).tool_call_id
                    ? ` (id=${(m as any).tool_call_id})`
                    : '';
            renderedLines.push(`${m.role}${callIdSuffix}${callPreview}: ${content}`);
        }
        let collapsedContent =
            `[${label} — ${before.length} message(s), ${originalChars.toLocaleString()} chars]\n\n` +
            renderedLines.join('\n');

        // Hard cap on the collapsed content. Without it, every
        // successive overflow recovery re-renders the previous
        // collapsed message *plus* new turns, and the payload grows
        // unbounded — three forced-overflows in a row was enough to
        // trip the stuck detector in the integration test. Default to
        // 20 K chars (≈ 5 K TikToken tokens ≈ 8 K real on a Llama
        // tokeniser) so even a tight 130 K wire ceiling leaves
        // ~120 K of headroom for the system prompt + tool definitions
        // + the next prompt + a few new tool turns + the model's
        // reply.
        const maxChars = options.maxChars ?? 20_000;
        let persistedTo: string | undefined;
        if (collapsedContent.length > maxChars) {
            try {
                const { captureIfTooLong } = await import('../services/LongOutputStore.js');
                const captured = await captureIfTooLong(collapsedContent, {
                    maxChars,
                    label: 'collapse-recovery',
                });
                if (captured.truncated) {
                    collapsedContent = captured.text;
                    persistedTo = captured.fullPath;
                }
            } catch (err) {
                // Best-effort — even the head substring is better
                // than the full unbounded text.
                collapsedContent = collapsedContent.slice(0, maxChars) +
                    `\n\n[... truncated to ${maxChars} chars during recovery ...]`;
                console.warn(
                    '[BaseLLMExecutor] collapseHistoryToSingleUserMessage capture failed:',
                    err instanceof Error ? err.message : err,
                );
            }
        }

        const collapsed: Message[] = [
            {
                role: 'user',
                content: collapsedContent,
            },
        ];
        this.messages = collapsed;

        this.instrumentation?.emit({
            type: InstrumentationEventType.ContextCondensed,
            data: {
                strategy: 'collapse-to-user',
                originalMessages: before.length,
                collapsedMessages: 1,
                originalChars,
                collapsedChars: collapsedContent.length,
                persistedTo,
                executor: this.getName(),
            },
            emitter: this.getName(),
        });

        return {
            originalCount: before.length,
            collapsedCount: 1,
            originalChars,
            collapsedChars: collapsedContent.length,
            persistedTo,
        };
    }

    // History-based token counting methods

    /**
     * Compute token usage from complete conversation history
     * This is the core method for the new history-based token counting algorithm
     */
    async computeTokenUsageFromHistory(input: HistoryTokenComputationInput): Promise<TokenUsage> {
        console.log(`[BaseLLMExecutor] Computing token usage from history for ${input.messages.length} messages`);
        
        const _mergeConfig: TokenMergeConfig = {
            ...DEFAULT_MERGE_CONFIG,
            tolerance: input.mergeTolerance ?? DEFAULT_MERGE_CONFIG.tolerance
        };

        // Count tokens by role-based segments
        const segmentCounts = await this.countTokensBySegments(
            input.systemPrompt,
            input.tools,
            input.messages,
            input.model
        );

        // Calculate total input and output tokens
        const inputTokens = segmentCounts.system + segmentCounts.tools +
                           segmentCounts.userMessages + segmentCounts.toolReplies;
        const outputTokens = segmentCounts.assistantMessages;
        const totalTokens = inputTokens + outputTokens;

        // Create base usage from estimation
        const baseUsage: TokenUsage = {
            inputTokens,
            outputTokens,
            totalTokens,
            timestamp: new Date(),
            model: input.model
        };

        // Apply provider hints if available
        if (input.providerUsageHint) {
            return this.applyProviderHintsToHistoryUsage(
                { inputTokens, outputTokens },
                input
            );
        }

        return {
            ...baseUsage,
            percentageOfMax: this.percentOfWindow(totalTokens),
        };
    }

    /**
     * Build history token computation input from current executor state
     */
    buildHistoryTokenComputationInput(providerUsageHint?: SegmentTokenHint): HistoryTokenComputationInput {
        return {
            systemPrompt: this.getSystemPrompt() || undefined,
            tools: this.getTools(),
            messages: this.getMessages(),
            model: this.getModel() || 'gpt-3.5-turbo',
            providerUsageHint,
            includeDetails: true,
            mergeTolerance: 0.25 // 25% tolerance
        };
    }

    /**
     * Count tokens for system prompt and tool definitions
     */
    async countTokensForSystemAndTools(
        systemPrompt: string | undefined,
        tools: Tool[],
        model: string
    ): Promise<{ systemTokens: number; toolsDefinitionTokens: number }> {
        let systemTokens = 0;
        let toolsDefinitionTokens = 0;

        // Count system prompt tokens
        if (systemPrompt) {
            systemTokens = await this.tokenService.countTokens(systemPrompt, model);
        }

        // Count tool definition tokens
        if (tools.length > 0) {
            // Convert tools to OpenAI format for accurate counting
            const toolsAsOpenAI = tools.map(tool => BaseLLMExecutor.toolToOpenAIFormat(tool));
            const toolsString = JSON.stringify(toolsAsOpenAI);
            toolsDefinitionTokens = await this.tokenService.countTokens(toolsString, model);
        }

        return { systemTokens, toolsDefinitionTokens };
    }

    /**
     * Count tokens for a subset of messages
     */
    async countTokensForMessagesSubset(messages: Message[], model: string): Promise<number> {
        if (messages.length === 0) return 0;
        
        try {
            return await this.tokenService.countTokensForMessages(messages, model);
        } catch (error) {
            console.warn('Failed to count tokens for message subset, using fallback:', error);
            // Fallback estimation
            return messages.reduce((total, msg) => {
                if ('content' in msg && msg.content) {
                    return total + Math.ceil(msg.content.length / 4);
                }
                return total;
            }, 0);
        }
    }

    /**
     * Apply provider hints to history-based usage with tolerance-based merging
     */
    applyProviderHintsToHistoryUsage(
        base: { inputTokens: number; outputTokens: number },
        input: HistoryTokenComputationInput
    ): TokenUsage {
        if (!input.providerUsageHint) {
            throw new Error('Provider usage hint is required for this method');
        }

        const providerHint = input.providerUsageHint;
        const tolerance = input.mergeTolerance ?? 0.25;
        const baseTotal = base.inputTokens + base.outputTokens;
        const providerTotal = providerHint.totalTokens;

        // Calculate difference percentage
        const difference = Math.abs(baseTotal - providerTotal);
        const differencePercentage = difference / Math.max(baseTotal, providerTotal);

        console.log(`[BaseLLMExecutor] Merging provider hints:`, {
            baseTotal,
            providerTotal,
            differencePercentage,
            tolerance
        });

        let finalInputTokens: number;
        let finalOutputTokens: number;

        if (differencePercentage <= tolerance) {
            // Provider hint is within tolerance, use it directly
            finalInputTokens = providerHint.inputTokens;
            finalOutputTokens = providerHint.outputTokens;
        } else if (providerHint.confidence === 'high' && differencePercentage <= tolerance * 2) {
            // High confidence but slightly outside tolerance, use weighted average
            const providerWeight = 0.7;
            const estimatorWeight = 0.3;
            finalInputTokens = Math.round(
                providerHint.inputTokens * providerWeight + base.inputTokens * estimatorWeight
            );
            finalOutputTokens = Math.round(
                providerHint.outputTokens * providerWeight + base.outputTokens * estimatorWeight
            );
        } else {
            // Outside tolerance or low confidence, stick with estimation
            finalInputTokens = base.inputTokens;
            finalOutputTokens = base.outputTokens;
        }

        const finalTotalTokens = finalInputTokens + finalOutputTokens;

        return {
            inputTokens: finalInputTokens,
            outputTokens: finalOutputTokens,
            totalTokens: finalTotalTokens,
            percentageOfMax: this.percentOfWindow(finalTotalTokens),
            timestamp: new Date(),
            model: input.model
        };
    }

    /**
     * Update usage from history - should be called once per completed turn
     */
    async updateUsageFromHistory(providerUsageHint?: SegmentTokenHint): Promise<void> {
        if (!this.tokenTrackingEnabled) {
            return;
        }

        console.log(`[BaseLLMExecutor] Updating usage from history with provider hint:`, !!providerUsageHint);

        try {
            const computationInput = this.buildHistoryTokenComputationInput(providerUsageHint);
            const usage = await this.computeTokenUsageFromHistory(computationInput);

            this.currentUsage = usage;

            console.log(`[BaseLLMExecutor] Updated token usage from history:`, {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                totalTokens: usage.totalTokens
            });

            // A sample needs the estimate of the request that was sent
            // (noteRequestEstimate); one re-derived from the history now
            // would be another request's, without the assistant turns.
            if (providerUsageHint && typeof providerUsageHint.inputTokens === 'number') {
                this.recordCalibrationSampleFromUsage({ ...usage, inputTokens: providerUsageHint.inputTokens });
            }
            this.emitUsageUpdateEvent(usage, 'history-based');

        } catch (error) {
            console.error('[BaseLLMExecutor] Failed to update usage from history:', error);
            // Fall back to existing method if history-based computation fails
            await this.updateTokenUsageFromMessages(this.getMessages());
        }
    }

    /**
     * Helper method to count tokens by role-based segments
     */
    private async countTokensBySegments(
        systemPrompt: string | undefined,
        tools: Tool[],
        messages: Message[],
        model: string
    ): Promise<{
        system: number;
        tools: number;
        userMessages: number;
        toolReplies: number;
        assistantMessages: number;
    }> {
        // Count system and tools
        const { systemTokens, toolsDefinitionTokens } = await this.countTokensForSystemAndTools(
            systemPrompt,
            tools,
            model
        );

        // Separate messages by role
        const userMessages = messages.filter(msg => msg.role === 'user');
        const toolReplies = messages.filter(msg => msg.role === 'tool');
        const assistantMessages = messages.filter(msg => msg.role === 'assistant');

        // Count tokens for each message type
        const [userMessagesTokens, toolRepliesTokens, assistantMessagesTokens] = await Promise.all([
            this.countTokensForMessagesSubset(userMessages, model),
            this.countTokensForMessagesSubset(toolReplies, model),
            this.countTokensForMessagesSubset(assistantMessages, model)
        ]);

        return {
            system: systemTokens,
            tools: toolsDefinitionTokens,
            userMessages: userMessagesTokens,
            toolReplies: toolRepliesTokens,
            assistantMessages: assistantMessagesTokens
        };
    }

    /** A tool as `OpenAILLMExecutor.toOpenAITool` sends it, for token counting. */
    private static toolToOpenAIFormat(tool: Tool): unknown {
        return {
            type: "function",
            function: { name: tool.name, description: tool.description, parameters: toolParametersSchema(tool) },
        };
    }

}
