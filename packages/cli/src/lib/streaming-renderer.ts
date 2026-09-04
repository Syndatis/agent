import type { LLMExecutor, StreamingChunk, Tool, ToolCall } from '@syndatis-agent/core/classes/LLMExecutor';
import {
  type Instrumentation,
  InstrumentationEventType,
  type InstrumentationEvent,
} from '@syndatis-agent/core/lib/instrumentation';
import chalkDefault from 'chalk';

const chalk = chalkDefault;

/**
 * Read the persisted "show reasoning" CLI preference. Mirrors the
 * desktop hook but file-system backed so the TUI and the desktop app
 * stay configured independently. The env var
 * `SYNDATIS_HIDE_REASONING=1` overrides for the current process and
 * also wins over the persisted file. CLI flags (--hide-reasoning) set
 * the env var via the wrapper before `read()` is called.
 */
let reasoningVisibilityOverride: boolean | undefined;

export function setReasoningVisibility(show: boolean): void {
  reasoningVisibilityOverride = show;
}

export function shouldShowReasoning(): boolean {
  if (reasoningVisibilityOverride !== undefined) return reasoningVisibilityOverride;
  if (process.env.SYNDATIS_HIDE_REASONING === '1') return false;
  return true;
}

export interface StreamingRendererOptions {
  /** Sink for rendered lines (defaults to process.stdout). */
  write?: (text: string) => void;
  /** When false, reasoning text is suppressed; a thinking pulse still shows. */
  showReasoning?: boolean;
  /** Print tool call + result lines as instrumentation events fire. */
  showToolCalls?: boolean;
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/**
 * Render a streaming chat turn to a terminal in a way that mirrors the
 * desktop chat surface: reasoning shown in dim italics (or replaced by a
 * "thinking…" pulse when hidden), agent text in normal weight, and tool
 * call lifecycle interleaved through the executor's instrumentation.
 *
 * Use as a drop-in around `executor.executeStreaming(...)`:
 *
 *   const renderer = new StreamingRenderer(executor, { showReasoning });
 *   const response = await renderer.run(prompt);
 *
 * Restores any prior instrumentation on the executor when finished so
 * the caller can keep reusing it.
 */
export class StreamingRenderer {
  private readonly executor: LLMExecutor;
  private readonly write: (text: string) => void;
  private readonly showReasoning: boolean;
  private readonly showToolCalls: boolean;

  private mode: 'idle' | 'reasoning' | 'content' = 'idle';
  private spinnerTimer: NodeJS.Timeout | null = null;
  private spinnerFrame = 0;
  private spinnerActive = false;
  private printedAnyContent = false;

  constructor(executor: LLMExecutor, options: StreamingRendererOptions = {}) {
    this.executor = executor;
    this.write = options.write ?? ((s: string) => process.stdout.write(s));
    this.showReasoning = options.showReasoning ?? shouldShowReasoning();
    this.showToolCalls = options.showToolCalls ?? true;
  }

  async run(prompt: string): Promise<{ content: string; thinking?: string; tool_calls?: ToolCall[] }> {
    const previous = (this.executor as any).instrumentation as Instrumentation | null;
    const showToolCalls = this.showToolCalls;
    const write = this.write;
    const endLine = () => this.endLineIfNeeded();
    const bridge: Instrumentation = {
      emit(event: InstrumentationEvent): void {
        previous?.emit(event);
        if (!showToolCalls) return;
        if (event.type === InstrumentationEventType.ToolCallRequested) {
          const tc = event.data as ToolCall;
          endLine();
          write(chalk.cyan(`  🔧 ${tc.name}`));
          if (tc.arguments && Object.keys(tc.arguments).length > 0) {
            const args = JSON.stringify(tc.arguments);
            write((` ${args.slice(0, 200)}${args.length > 200 ? '…' : ''}`));
          }
          write('\n');
        } else if (event.type === InstrumentationEventType.ToolCallFinished) {
          const data = event.data as { toolCall: ToolCall; result?: string; error?: unknown };
          if (data.error) {
            write(chalk.red(`  ✗ ${data.toolCall?.name}: ${String(data.error).slice(0, 200)}\n`));
          } else {
            const r = typeof data.result === 'string' ? data.result : JSON.stringify(data.result ?? '');
            write((`  ↳ ${r.slice(0, 160).replace(/\n/g, ' ')}${r.length > 160 ? '…' : ''}\n`));
          }
        }
      },
    };
    this.executor.setInstrumentation(bridge);

    try {
      const response = await this.executor.executeStreaming(prompt, (chunk) => this.handleChunk(chunk));
      this.endLineIfNeeded();
      return response;
    } finally {
      this.stopSpinner();
      this.executor.setInstrumentation(previous);
    }
  }

  private handleChunk(chunk: StreamingChunk): void {
    if (chunk.reasoning_delta) {
      if (this.showReasoning) {
        this.enterReasoningMode();
        // Italic per chunk so styling survives mid-stream reflows; the
        // ANSI italic SGR (CSI 3 m) renders in any modern terminal and
        // visually separates reasoning from the agent's actual reply.
        this.write(chalk.italic(chunk.reasoning_delta));
      } else if (this.mode !== 'reasoning') {
        this.startSpinner();
        this.mode = 'reasoning';
      }
    }
    if (chunk.delta) {
      this.enterContentMode();
      this.write(chunk.delta);
      this.printedAnyContent = true;
    }
  }

  private enterReasoningMode(): void {
    if (this.mode === 'reasoning') return;
    this.stopSpinner();
    if (this.mode === 'content') this.write('\n');
    this.write(chalk.italic('  💭 '));
    this.mode = 'reasoning';
  }

  private enterContentMode(): void {
    if (this.mode === 'content') return;
    this.stopSpinner();
    if (this.mode === 'reasoning') this.write('\n');
    this.mode = 'content';
  }

  private endLineIfNeeded(): void {
    this.stopSpinner();
    if (this.mode !== 'idle') {
      this.write('\n');
      this.mode = 'idle';
    }
  }

  private startSpinner(): void {
    if (this.spinnerActive) return;
    this.spinnerActive = true;
    this.write(chalk.italic('  💭 thinking '));
    this.spinnerTimer = setInterval(() => {
      const frame = SPINNER_FRAMES[this.spinnerFrame % SPINNER_FRAMES.length];
      this.spinnerFrame++;
      this.write(chalk.italic(`\b${frame}`));
    }, 90);
  }

  private stopSpinner(): void {
    if (!this.spinnerActive) return;
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    this.write('\b \n');
    this.spinnerActive = false;
  }

  hasPrintedContent(): boolean {
    return this.printedAnyContent;
  }
}

export type { Tool };
