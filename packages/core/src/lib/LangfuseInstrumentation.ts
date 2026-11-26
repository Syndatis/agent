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
    } | null = null;
    private sessionId: string | null = null;
    private readonly isEnabled: () => boolean;
    private readonly startRootObservation: NonNullable<LangfuseInstrumentationOptions['startObservation']>;
    private readonly flush: () => unknown;
    /**
     * "OpenTelemetry is not properly initialized" is logged once per
     * instance, then events are dropped silently: without Langfuse
     * configured (most installs) it would otherwise be logged for every
     * event. SYNDATIS_DEBUG_LANGFUSE=1 logs it every time.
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
                // Not traced: usage, streaming progress, notices and the like.
                break;
        }
    }

    /** A new observation: a child of the active one, or a root when there is none. */
    private startChild(name: string, event: InstrumentationEvent, asType: string): ObservationLike {
        const attributes = { input: event.data, metadata: { eventType: event.type, emitter: event.emitter } };
        return this.activeObservation
            ? this.activeObservation.observation.startObservation(name, attributes, { asType })
            : this.startRootObservation(name, attributes, { asType });
    }

    private handleAgentStart(event: InstrumentationEvent): void {
        const observation = this.startChild(`agent-${event.emitter || 'unknown'}`, event, 'agent');
        if (this.sessionId && !this.activeObservation) {
            observation.updateOtelSpanAttributes({ 'session.id': this.sessionId });
        }
        this.activeObservation = { observation, parent: this.activeObservation };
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

        // A failed update must not keep the observation open.
        void Promise.allSettled([outputPromise]).then(finishObservation);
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
        const observation = this.startChild(`prompt-execution-${event.emitter || 'unknown'}`, event, 'generation');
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
        const observation = this.startChild(`tool-call-${event.emitter || 'unknown'}`, event, 'tool');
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
