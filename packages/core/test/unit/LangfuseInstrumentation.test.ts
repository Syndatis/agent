import { beforeEach, describe, expect, it, vi } from 'vitest';

import { InstrumentationEventType } from '../../src/lib/instrumentation.js';
import {
    LangfuseInstrumentation,
    type LangfuseInstrumentationOptions,
} from '../../src/lib/LangfuseInstrumentation.js';

interface FakeObservation {
    name: string;
    metadata: Record<string, unknown>;
    children: FakeObservation[];
    updates: Array<Record<string, unknown>>;
    attributes: Array<Record<string, string>>;
    ended: boolean;
    startObservation(
        name: string,
        input: Record<string, unknown>,
        options: Record<string, unknown>,
    ): FakeObservation;
    update(input: Record<string, unknown>): Promise<void>;
    updateOtelSpanAttributes(attributes: Record<string, string>): void;
    end(): void;
}

function fakeObservation(
    name: string,
    input: Record<string, unknown>,
): FakeObservation {
    const metadata = (input.metadata ?? {}) as Record<string, unknown>;
    const observation = {
        name,
        metadata,
        children: [],
        updates: [],
        attributes: [],
        ended: false,
    } as unknown as FakeObservation;

    observation.startObservation = vi.fn((
        childName: string,
        childInput: Record<string, unknown>,
        _options: Record<string, unknown>,
    ) => {
        const child = fakeObservation(childName, childInput);
        observation.children.push(child);
        return child;
    });
    observation.update = vi.fn(async (update: Record<string, unknown>) => {
        observation.updates.push(update);
        if (update.metadata) {
            observation.metadata = update.metadata as Record<string, unknown>;
        }
    });
    observation.updateOtelSpanAttributes = vi.fn((attributes) => {
        observation.attributes.push(attributes);
    });
    observation.end = vi.fn(() => {
        observation.ended = true;
    });
    return observation;
}

function enabledHarness(): {
    instrumentation: LangfuseInstrumentation;
    roots: FakeObservation[];
    flush: ReturnType<typeof vi.fn>;
} {
    const roots: FakeObservation[] = [];
    const flush = vi.fn();
    const options: LangfuseInstrumentationOptions = {
        isEnabled: () => true,
        startObservation: (name, input) => {
            const root = fakeObservation(name, input);
            roots.push(root);
            return root;
        },
        flush,
    };
    return {
        instrumentation: new LangfuseInstrumentation(options),
        roots,
        flush,
    };
}

describe('LangfuseInstrumentation', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    it('warns only once when telemetry is disabled', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const instrumentation = new LangfuseInstrumentation({ isEnabled: () => false });

        instrumentation.emit({ type: InstrumentationEventType.AgentStart, data: {} });
        instrumentation.emit({ type: InstrumentationEventType.AgentProgress, data: {} });

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('telemetry events will be dropped'));
    });

    it('can emit every disabled-event warning when debug logging is requested', () => {
        vi.stubEnv('SYNDATIS_DEBUG_LANGFUSE', '1');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const instrumentation = new LangfuseInstrumentation({ isEnabled: () => false });

        instrumentation.emit({ type: InstrumentationEventType.AgentStart, data: {} });
        instrumentation.emit({ type: InstrumentationEventType.AgentProgress, data: {} });

        expect(warn).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenLastCalledWith(
            'OpenTelemetry is not properly initialized. Skipping event: ',
            InstrumentationEventType.AgentProgress,
        );
    });

    it('builds and closes the agent, prompt, and tool hierarchy', async () => {
        const { instrumentation, roots, flush } = enabledHarness();
        instrumentation.setSessionId('session-42');

        instrumentation.emit({
            type: InstrumentationEventType.AgentStart,
            emitter: 'planner',
            data: { task: 'plan' },
        });
        instrumentation.emit({
            type: InstrumentationEventType.AgentProgress,
            emitter: 'planner',
            data: { step: 1 },
        });
        instrumentation.emit({
            type: InstrumentationEventType.PromptExecutionStarted,
            emitter: 'planner',
            data: { prompt: 'inspect' },
        });
        instrumentation.emit({
            type: InstrumentationEventType.ToolCallRequested,
            emitter: 'planner',
            data: { toolName: 'read' },
        });
        instrumentation.emit({
            type: InstrumentationEventType.ToolCallFinished,
            emitter: 'planner',
            data: { result: 'ok' },
        });
        instrumentation.emit({
            type: InstrumentationEventType.PromptExecutionFinished,
            emitter: 'planner',
            data: { response: 'inspected' },
        });
        instrumentation.emit({
            type: InstrumentationEventType.AgentResponse,
            emitter: 'planner',
            data: { response: 'done' },
        });
        await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(1));

        expect(roots).toHaveLength(1);
        const agent = roots[0];
        const prompt = agent.children[0];
        const tool = prompt.children[0];
        expect(agent.name).toBe('agent-planner');
        expect(agent.attributes).toEqual([{ 'session.id': 'session-42' }]);
        expect(agent.updates[0]).toMatchObject({ metadata: { progress: { step: 1 } } });
        expect(prompt.name).toBe('prompt-execution-planner');
        expect(tool.name).toBe('tool-call-planner');
        expect(tool.updates.at(-1)).toMatchObject({ output: { result: 'ok' } });
        expect([tool.ended, prompt.ended, agent.ended]).toEqual([true, true, true]);
        expect(agent.updates.at(-1)).toMatchObject({ output: { response: 'done' } });
    });

    it('restores the parent after nested agents finish', async () => {
        const { instrumentation, roots, flush } = enabledHarness();
        instrumentation.emit({
            type: InstrumentationEventType.AgentStart,
            emitter: 'parent',
            data: {},
        });
        instrumentation.emit({
            type: InstrumentationEventType.AgentStart,
            emitter: 'child',
            data: {},
        });
        instrumentation.emit({
            type: InstrumentationEventType.AgentResponse,
            emitter: 'child',
            data: { response: 'child done' },
        });
        await vi.waitFor(() => expect(roots[0].children[0].ended).toBe(true));

        instrumentation.emit({
            type: InstrumentationEventType.AgentReset,
            emitter: 'parent',
            data: { reason: 'retry' },
        });
        instrumentation.emit({
            type: InstrumentationEventType.AgentResponse,
            emitter: 'parent',
            data: { response: 'parent done' },
        });
        await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(1));

        expect(roots).toHaveLength(1);
        expect(roots[0].children).toHaveLength(1);
        expect(roots[0].updates).toEqual(expect.arrayContaining([
            expect.objectContaining({ metadata: expect.objectContaining({ reset: true }) }),
        ]));
        expect(roots[0].ended).toBe(true);
    });

    it('ignores event types it does not trace, quietly and without corrupting the hierarchy', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { instrumentation, roots } = enabledHarness();

        for (const type of ['future_event', InstrumentationEventType.TokenUsageUpdated, InstrumentationEventType.StreamingProgress]) {
            instrumentation.emit({ type: type as InstrumentationEventType, data: {} });
        }

        expect(warn).not.toHaveBeenCalled();
        expect(roots).toHaveLength(0);
    });
});
