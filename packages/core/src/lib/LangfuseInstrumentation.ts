import { readFileSync } from 'fs';
import path from "path";

import { LangfuseSpanProcessor } from "@langfuse/otel";
import { startObservation } from '@langfuse/tracing';
import { NodeSDK } from "@opentelemetry/sdk-node";

import { FileService } from "../services/FileService.js";

import { Instrumentation, InstrumentationEvent, InstrumentationEventType } from "./instrumentation.js";

export let langfuseSpanProcessor: LangfuseSpanProcessor;

interface ObservationLike {
    metadata?: Record<string, unknown>;
    startObservation(
        name: string,
        input: Record<string, unknown>,
        options: Record<string, unknown>,
    ): ObservationLike;
    update(input: Record<string, unknown>): Promise<void>;
    updateOtelSpanAttributes(attributes: Record<string, string>): void;
    end(): void;
}

export interface LangfuseInstrumentationOptions {
    /** Test/embedder seam; production callers should use the default. */
    isEnabled?: () => boolean;
    /** Test/embedder seam; production callers should use the Langfuse default. */
    startObservation?: (
        name: string,
        input: Record<string, unknown>,
        options: Record<string, unknown>,
    ) => ObservationLike;
    /** Test/embedder seam used after a root observation completes. */
    flush?: () => unknown;
}

interface LangfuseConfig {
    local: {
        secretKey: string;
        publicKey: string;
        baseUrl?: string;
        projectId?: string;
    };
}

function loadLangfuseConfig(): LangfuseConfig | null {
    try {
        const configPath = path.join(FileService.getSynagentDir(), 'langfuse.json');
        const configContent = readFileSync(configPath, 'utf-8');
        return JSON.parse(configContent);
    } catch (error) {
        console.warn('Failed to load Langfuse config from ~/.synagent/langfuse.json:', error);
        return null;
    }
}

export function initializeOpenTelemetry(): boolean {
    if (langfuseSpanProcessor) {
        return true; // already initialized
    }
    // Vitest sets VITEST=true; under test we skip the real OTel exporter
    // so stray instrumentation events can't flush to Langfuse and surface
    // as unhandled 401 rejections.
    if (process.env.VITEST === 'true' || process.env.NODE_ENV === 'test') {
        return false;
    }
    const config = loadLangfuseConfig();
    if (!config) {
        return false;
    }

    try {
        const processorConfig: any = {
            publicKey: config.local.publicKey,
            secretKey: config.local.secretKey,
        };
        if (config.local.baseUrl) {
            processorConfig.baseUrl = config.local.baseUrl;
        }
        if (config.local.projectId) {
            processorConfig.projectId = config.local.projectId;
        }
        langfuseSpanProcessor = new LangfuseSpanProcessor(processorConfig);
        const sdk = new NodeSDK({
            spanProcessors: [langfuseSpanProcessor],
        });

        sdk.start();
        return true;
    } catch {
        return false;
    }
}

export function isOpenTelemetryEnabled(): boolean {
    return langfuseSpanProcessor !== undefined;
}

export class LangfuseInstrumentation implements Instrumentation {
    private activeObservation: {
        observation: ObservationLike;
        parent: LangfuseInstrumentation['activeObservation'];
        updatePromise?: Promise<void>;
    } | null = null;
    private sessionId: string | null = null;
    private readonly isEnabled: () => boolean;
    private readonly startRootObservation: NonNullable<LangfuseInstrumentationOptions['startObservation']>;
    private readonly flush: () => unknown;
    /**
     * One-shot warning suppressor. The old code logged
     * "OpenTelemetry is not properly initialized" on every single event
     * (state transitions, tool calls, prompt deltas), which absolutely
     * flooded the server log whenever Langfuse wasn't configured — the
     * default state for most installs. Log once per instance, then
     * silently no-op. Set SYNDATIS_DEBUG_LANGFUSE=1 to restore the
     * per-event noise when actually debugging.
     */
    private warnedAboutUninitialized = false;

    constructor(options: LangfuseInstrumentationOptions = {}) {
        this.isEnabled = options.isEnabled ?? isOpenTelemetryEnabled;
        this.startRootObservation = options.startObservation
            ?? (startObservation as unknown as NonNullable<LangfuseInstrumentationOptions['startObservation']>);
        this.flush = options.flush ?? (() => langfuseSpanProcessor?.forceFlush());
    }

    setSessionId(sessionId: string): void {
        this.sessionId = sessionId;
    }

    emit(event: InstrumentationEvent): void {
        if (!this.isEnabled()) {
            if (process.env.SYNDATIS_DEBUG_LANGFUSE === '1') {
                console.warn("OpenTelemetry is not properly initialized. Skipping event: ", event.type);
            } else if (!this.warnedAboutUninitialized) {
                this.warnedAboutUninitialized = true;
                console.warn(
                    "[LangfuseInstrumentation] OpenTelemetry is not initialized — telemetry events will be dropped silently. Set SYNDATIS_DEBUG_LANGFUSE=1 to log each skipped event.",
                );
            }
            return;
        }

        switch (event.type) {
            case InstrumentationEventType.AgentStart:
                this.handleAgentStart(event);
                break;
            case InstrumentationEventType.AgentProgress:
                this.handleAgentProgress(event);
                break;
            case InstrumentationEventType.AgentResponse:
                this.handleAgentResponse(event);
                break;
            case InstrumentationEventType.AgentReset:
                this.handleAgentReset(event);
                break;
            case InstrumentationEventType.PromptExecutionStarted:
                this.handlePromptExecutionStarted(event);
                break;
            case InstrumentationEventType.PromptExecutionFinished:
                this.handlePromptExecutionFinished(event);
                break;
            case InstrumentationEventType.ToolCallRequested:
                this.handleToolCallRequested(event);
                break;
            case InstrumentationEventType.ToolCallFinished:
                this.handleToolCallFinished(event);
                break;
            default:
                console.warn(`Unhandled instrumentation event type: ${event.type}`);
        }
    }

    private handleAgentStart(event: InstrumentationEvent): void {
        let observation;
        const baseOptions: any = { asType: 'agent' };

        if (this.activeObservation) {
            observation = this.activeObservation.observation.startObservation(
                `agent-${event.emitter || 'unknown'}`,
                {
                    input: event.data,
                    metadata: {
                        eventType: InstrumentationEventType.AgentStart,
                        emitter: event.emitter
                    }
                },
                baseOptions
            );
        } else {
            observation = this.startRootObservation(
                `agent-${event.emitter || 'unknown'}`,
                {
                    input: event.data,
                    metadata: {
                        eventType: InstrumentationEventType.AgentStart,
                        emitter: event.emitter
                    }
                },
                baseOptions
            );
        }

        if (this.sessionId && !this.activeObservation) {
            observation.updateOtelSpanAttributes({ 'session.id': this.sessionId });
            this.activeObservation = { observation, parent: this.activeObservation, updatePromise: undefined };
        } else {
            this.activeObservation = { observation, parent: this.activeObservation };
        }
    }

    private handleAgentProgress(event: InstrumentationEvent): void {
        if (this.activeObservation) {
            this.activeObservation.observation.update({
                metadata: {
                    ...this.activeObservation.observation.metadata,
                    progress: event.data
                }
            });
        }
    }

    private handleAgentResponse(event: InstrumentationEvent): void {
        if (!this.activeObservation) {
            return;
        }

        const activeObs = this.activeObservation;

        const finishObservation = () => {
            activeObs.observation.end();
            this.activeObservation = activeObs.parent;
            if (!this.activeObservation) {
                this.flush();
            }
        };

        const outputPromise = activeObs.observation.update({
            output: event.data,
            metadata: {
                ...activeObs.observation.metadata,
                eventType: InstrumentationEventType.AgentResponse
            }
        });

        const promises: Promise<void>[] = [outputPromise];
        if (activeObs.updatePromise) {
            promises.push(activeObs.updatePromise);
            activeObs.updatePromise = undefined;
        }

        Promise.allSettled(promises).then(results => {
            results.forEach((result) => {
                if (result.status === 'rejected') {
                    // Silently ignore errors to prevent disrupting the main flow
                }
            });
            finishObservation();
        });
    }

    private handleAgentReset(event: InstrumentationEvent): void {
        if (this.activeObservation) {
            this.activeObservation.observation.update({
                metadata: {
                    ...this.activeObservation.observation.metadata,
                    reset: true,
                    resetData: event.data
                }
            });
        }
    }

    private handlePromptExecutionStarted(event: InstrumentationEvent): void {
        let observation;
        if (this.activeObservation) {
            observation = this.activeObservation.observation.startObservation(
                `prompt-execution-${event.emitter || 'unknown'}`,
                {
                    input: event.data,
                    metadata: {
                        eventType: InstrumentationEventType.PromptExecutionStarted,
                        emitter: event.emitter
                    }
                },
                { asType: 'generation' }
            );
        } else {
            observation = this.startRootObservation(
                `prompt-execution-${event.emitter || 'unknown'}`,
                {
                    input: event.data,
                    metadata: {
                        eventType: InstrumentationEventType.PromptExecutionStarted,
                        emitter: event.emitter
                    }
                },
                { asType: 'generation' }
            );
        }

        this.activeObservation = { observation, parent: this.activeObservation };
    }

    private handlePromptExecutionFinished(event: InstrumentationEvent): void {
        if (this.activeObservation) {
            this.activeObservation.observation.update({
                output: event.data,
                metadata: {
                    ...this.activeObservation.observation.metadata,
                    eventType: InstrumentationEventType.PromptExecutionFinished
                }
            });
            this.activeObservation.observation.end();
            this.activeObservation = this.activeObservation.parent;
            if (!this.activeObservation) {
                this.flush();
            }
        }
    }

    private handleToolCallRequested(event: InstrumentationEvent): void {
        let observation;
        if (this.activeObservation) {
            observation = this.activeObservation.observation.startObservation(
                `tool-call-${event.emitter || 'unknown'}`,
                {
                    input: event.data,
                    metadata: {
                        eventType: InstrumentationEventType.ToolCallRequested,
                        emitter: event.emitter
                    }
                },
                { asType: 'tool' }
            );
        } else {
            observation = startObservation(
                `tool-call-${event.emitter || 'unknown'}`,
                {
                    input: event.data,
                    metadata: {
                        eventType: InstrumentationEventType.ToolCallRequested,
                        emitter: event.emitter
                    }
                },
                { asType: 'tool' }
            );
        }

        this.activeObservation = { observation, parent: this.activeObservation };
    }

    private handleToolCallFinished(event: InstrumentationEvent): void {
        if (this.activeObservation) {
            this.activeObservation.observation.update({
                output: event.data,
                metadata: {
                    ...this.activeObservation.observation.metadata,
                    eventType: InstrumentationEventType.ToolCallFinished
                }
            });
            this.activeObservation.observation.end();
            this.activeObservation = this.activeObservation.parent;
        }
    }
}
