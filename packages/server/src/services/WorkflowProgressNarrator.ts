import type { LLMExecutor } from '@syndatis-agent/core/classes/LLMExecutor';
import type { InstrumentationEvent } from '@syndatis-agent/core/lib/instrumentation';
import { InstrumentationEventType } from '@syndatis-agent/core/lib/instrumentation';
import { ConnectionService } from '@syndatis-agent/core/services';

import type { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';

/**
 * Live progress narrator for ITERATIVE workflow sessions.
 *
 * While an iterative workflow runs (parallel explorers, edits, reviews),
 * the chat window would otherwise stay silent until the final answer. This
 * watches the execution's instrumentation stream and, on a cadence of
 * "every N tool calls OR every T seconds, whichever comes first", asks the
 * server's DEFAULT connection to write a one/two-sentence, plain-language
 * update of what the agents are doing right now — grounded in (a) the
 * workflow definition, (b) its parameters, and (c) the activity log since
 * the previous update. The result is pushed to the client as a
 * `progress_narration` SSE event and rendered as a distinct "live update"
 * bubble in the chat transcript.
 *
 * If no default connection is configured, the narrator is inert (never
 * constructed by the manager), so this feature is opt-in via starring a
 * default connection in the Connection Editor.
 */
export class WorkflowProgressNarrator {
  private static readonly TOOL_CALL_THRESHOLD = 10;
  private static readonly INTERVAL_MS = 60_000;
  private static readonly MAX_LOG_LINES = 50;
  private static readonly GENERATION_TIMEOUT_MS = 30_000;

  private readonly logLines: string[] = [];
  private toolCallsSinceSummary = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private generating = false;
  private stopped = false;
  private lastSummary: string | null = null;

  constructor(
    private readonly executionId: string,
    private readonly workflowConfig: any,
    private readonly params: Record<string, unknown>,
    private readonly sse: SSEStreamInstrumentation,
  ) {}

  start(): void {
    this.arm();
  }

  /** True once stopped: a stopped narrator never speaks again, so a resumed run needs a new one. */
  get isStopped(): boolean {
    return this.stopped;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Feed one instrumentation event. Accumulates a compact activity log and
   * fires an early summary once the tool-call threshold is reached. */
  onEvent(event: InstrumentationEvent): void {
    if (this.stopped) return;
    const line = this.describe(event);
    if (line) {
      this.logLines.push(line);
      if (this.logLines.length > WorkflowProgressNarrator.MAX_LOG_LINES) {
        this.logLines.splice(0, this.logLines.length - WorkflowProgressNarrator.MAX_LOG_LINES);
      }
    }
    if (event.type === InstrumentationEventType.ToolCallRequested) {
      this.toolCallsSinceSummary++;
      if (this.toolCallsSinceSummary >= WorkflowProgressNarrator.TOOL_CALL_THRESHOLD) {
        void this.summarize();
      }
    }
  }

  // Re-arm the periodic timer (used at start and after every summary).
  private arm(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.summarize();
    }, WorkflowProgressNarrator.INTERVAL_MS);
    // Don't keep the event loop alive just for narration.
    if (typeof this.timer === 'object' && this.timer && 'unref' in this.timer) {
      (this.timer as { unref: () => void }).unref();
    }
  }

  // Turn an instrumentation event into a one-line activity entry, or null
  // if it isn't worth narrating (streaming tokens, usage pings, …).
  private describe(event: InstrumentationEvent): string | null {
    const who = agentLabel((event as { emitter?: string }).emitter);
    const prefix = who ? `[${who}] ` : '';
    const data: any = event.data ?? {};
    switch (event.type) {
      case InstrumentationEventType.AgentProgress: {
        const to = data.toState ?? data.currentState;
        return to ? `${prefix}entered state "${to}"` : null;
      }
      case InstrumentationEventType.ToolCallRequested: {
        const name = data?.name ?? data?.toolCall?.name ?? 'tool';
        const args = data?.arguments ?? data?.toolCall?.arguments;
        return `${prefix}called ${name}${argPreview(args)}`;
      }
      case InstrumentationEventType.ToolCallFinished: {
        const name = data?.toolCall?.name ?? data?.name ?? 'tool';
        const failed = !!(data?.error ?? data?.toolCall?.error);
        return `${prefix}${name} ${failed ? 'failed' : 'returned'}`;
      }
      default:
        return null;
    }
  }

  private async summarize(): Promise<void> {
    if (this.stopped || this.generating) return;
    // Nothing new happened since the last update — skip and re-arm.
    if (this.logLines.length === 0) {
      this.arm();
      return;
    }
    this.generating = true;
    const snapshot = this.logLines.join('\n');
    // Reset the window now so activity during generation counts toward the
    // next update rather than being double-reported.
    this.logLines.length = 0;
    this.toolCallsSinceSummary = 0;

    try {
      if (!(await ConnectionService.getDefaultExecutorConnectionId())) {
        this.stop();
        return;
      }
      const executor = await ConnectionService.createDefaultExecutor();
      const text = await this.generate(executor, snapshot);
      if (text && !this.stopped) {
        this.lastSummary = text;
        // Broadcast, not keyed: the run's viewers register under the session id.
        this.sse.emitToAll({
          type: 'progress_narration',
          data: { content: text, timestamp: new Date().toISOString() },
        } as unknown as InstrumentationEvent);
      }
    } catch (err) {
      // Narration is best-effort background colour; never let it disrupt the
      // run. Log once and keep going.
      console.warn(`[Narrator ${this.executionId}] summary failed:`, err instanceof Error ? err.message : err);
    } finally {
      this.generating = false;
      this.arm();
    }
  }

  private async generate(executor: LLMExecutor, activity: string): Promise<string> {
    executor.setSystemPrompt(
      'You narrate, in real time, what an autonomous multi-agent workflow is doing, ' +
        'for a user watching a live chat. Reply with ONE or TWO short present-tense ' +
        'sentences in plain language. Be specific about the current step and which ' +
        'agent is acting (e.g. the primary/secondary/tertiary model, or the lead). ' +
        'Do NOT repeat your previous update — describe what is happening now. ' +
        'No markdown, no preamble, no bullet points.',
    );

    const paramsText = summariseParams(this.params);
    const prompt =
      `Workflow: ${this.workflowConfig?.name ?? 'workflow'}` +
      (this.workflowConfig?.description ? ` — ${this.workflowConfig.description}` : '') +
      `\n\nParameters:\n${paramsText}` +
      (this.lastSummary ? `\n\nYour previous update said: "${this.lastSummary}"` : '') +
      '\n\nActivity log since your previous update. Each line is prefixed with ' +
      'the acting agent in brackets (e.g. [primary], [secondary], [tertiary]); ' +
      'lines like `entered state "X"` mark which phase the workflow moved into. ' +
      'Read the WHOLE log, then describe only the LATEST thing happening — do not ' +
      "summarise the entire history:\n" +
      `${activity}\n\n` +
      'Write the next progress update (1-2 sentences, naming the agent and what it is doing now).';

    // A request that runs past the timeout is stopped, so it does not go on
    // generating (and costing) after its answer has been given up on.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try { executor.interrupt?.('narration timed out'); } catch { /* best effort */ }
        reject(new Error('narration timed out'));
      }, WorkflowProgressNarrator.GENERATION_TIMEOUT_MS);
    });
    try {
      const response = await Promise.race([executor.execute(prompt), timeout]);
      return ((response?.content ?? '').trim() || (response?.thinking ?? '').trim());
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Friendly agent label from an emitter id (`explore__primary` → `primary`). */
function agentLabel(emitter: string | undefined): string | null {
  if (!emitter) return null;
  const i = emitter.lastIndexOf('__');
  return i >= 0 ? emitter.slice(i + 2) : emitter;
}

/** Short, single-line preview of a tool call's most informative argument. */
function argPreview(args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const obj = args as Record<string, unknown>;
  const key = ['command', 'path', 'query', 'pattern', 'key', 'name'].find(
    (k) => typeof obj[k] === 'string' && (obj[k] as string).length > 0,
  );
  if (!key) return '';
  const v = String(obj[key]);
  return ` (${key}: ${v.length > 60 ? `${v.slice(0, 60)}…` : v})`;
}

/** Render workflow params as short `key: value` lines, skipping secrets. */
function summariseParams(params: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(params ?? {})) {
    if (/key|token|secret|password/i.test(k)) continue;
    if (v == null) continue;
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    lines.push(`- ${k}: ${s.length > 100 ? `${s.slice(0, 100)}…` : s}`);
  }
  return lines.length ? lines.join('\n') : '(none)';
}
