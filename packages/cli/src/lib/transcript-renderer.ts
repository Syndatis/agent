/**
 * Terminal renderer for the shared session transcript.
 *
 * The counterpart to the webview's HTML renderer: both consume the SAME
 * `@syndatis-agent/session-view` model, so what you see here is what the GUI and
 * the plugin show — only the paint differs. That is what makes the TUI a usable
 * debugger for display problems.
 *
 * Rendering is append-only and incremental. A terminal has no DOM to diff, so
 * instead of re-painting the transcript on every token we track how much of each
 * entry has already been written and emit only the delta. Nested sub-workflow /
 * subagent steps become indented, labelled blocks — the terminal equivalent of
 * the webview's collapsible boxes.
 */
import { describeToolCall, isGroupVisible, stepMeter } from '@syndatis-agent/session-view';
import type { Entry, GroupPath, ToolCallEntry, ViewState } from '@syndatis-agent/session-view';
import chalk from 'chalk';

import { terminalSafe as safe } from './terminal-safe.js';


export interface TranscriptRendererOptions {
  /** Show reasoning/thinking segments. Off by default — they are verbose. */
  showReasoning?: boolean;
  /** Show each tool call's arguments and result, not just its label. */
  verbose?: boolean;
  /** Where to write. Defaults to stdout. */
  write?: (text: string) => void;
  /**
   * How to open a subagent run the outline replay folded (number `n`, 1-based
   * in the order printed), e.g. `/expand 2`. Without it the line only says the
   * run is folded.
   */
  expandHint?: (n: number) => string;
  /** How to read a tool result the outline cut short, by its event seq. */
  fullHint?: (seq: number) => string;
}

/** A subagent run the outline replay left closed. */
export type CollapsedRun = Extract<Entry, { kind: 'collapsed' }>;

const INDENT = '  ';

export class TranscriptRenderer {
  private showReasoning: boolean;
  private verbose: boolean;
  private readonly write: (text: string) => void;
  private readonly expandHint?: (n: number) => string;
  private readonly fullHint?: (seq: number) => string;
  /** Folded runs in the order they were printed; `/expand n` reads `n - 1`. */
  private readonly folded: CollapsedRun[] = [];

  /** Characters of each entry already emitted, so we can print only deltas. */
  private readonly printed = new Map<string, number>();
  /** Group paths whose header has been printed. */
  private readonly announced = new Set<string>();
  /** Tool calls already reported as finished. */
  private readonly settled = new Set<string>();
  /** Entry ids whose role header has been printed. */
  private readonly headed = new Set<string>();
  private lastPathKey = '';
  /**
   * True when the last thing written was a streamed text delta that did not end
   * in a newline. Streaming arrives one token at a time, so a delta must NOT be
   * newline-terminated (that printed "P\nONG"); instead the next writer that
   * needs to start on a fresh line closes the line first.
   */
  private openLine = false;
  /** The segment the open streamed line belongs to; another segment starts a line of its own. */
  private streamKey = '';
  /** The box of the entry being rendered: its path key, and the marker naming it. */
  private entryBox: { key: string; marker?: string } | undefined;
  /** The box the last printed entry line came from. */
  private lastPrintedKey = '';
  /** Last foreach progress printed per step, so only changes are emitted. */
  private readonly progress = new Map<string, string>();

  constructor(opts: TranscriptRendererOptions = {}) {
    this.showReasoning = opts.showReasoning ?? false;
    this.verbose = opts.verbose ?? false;
    this.write = opts.write ?? ((t) => process.stdout.write(t));
    this.expandHint = opts.expandHint;
    this.fullHint = opts.fullHint;
  }

  /** True while `skip` records what is there as printed without writing it. */
  private muted = false;

  private out(text: string): void {
    if (!this.muted) this.write(text);
  }

  /**
   * Take everything in `state` as already printed, writing nothing: the next
   * `render` prints only what comes after. For opening a session without
   * its history.
   */
  skip(state: ViewState): void {
    this.muted = true;
    try {
      this.render(state);
    } finally {
      this.muted = false;
      this.openLine = false;
    }
  }

  /** Show or hide reasoning from now on (what is already printed stays). */
  setShowReasoning(on: boolean): void {
    this.showReasoning = on;
  }

  /** Show tool-call arguments and results from now on. */
  setVerbose(on: boolean): void {
    this.verbose = on;
  }

  get reasoningShown(): boolean {
    return this.showReasoning;
  }

  get verboseShown(): boolean {
    return this.verbose;
  }

  /** The `n`th folded run printed so far (1-based), if there is one. */
  foldedRun(n: number): CollapsedRun | undefined {
    return this.folded[n - 1];
  }

  get foldedCount(): number {
    return this.folded.length;
  }

  /** Emit whatever is new in `state` since the last call. */
  render(state: ViewState): void {
    for (const entry of state.entries) {
      if (state.dismissed.has(entry.id)) continue;
      this.renderEntry(state, entry);
    }
    this.renderProgress(state);
  }

  /**
   * Report foreach progress as it advances. A group header is printed once, when
   * the step opens and the meter still reads zero, so a long sweep would
   * otherwise show no movement at all — a terminal cannot repaint the header the
   * way the GUI re-renders its badge. Only actual changes are emitted.
   */
  private renderProgress(state: ViewState): void {
    for (const [key, info] of Object.entries(state.stepInfo)) {
      if (info.total === undefined) continue;
      const shown = `${info.completed ?? 0}/${info.total}`;
      if (this.progress.get(key) === shown) continue;
      this.progress.set(key, shown);
      const label = safe(state.groupLabels[key] ?? info.state);
      this.line(`${chalk.dim(`  ${label}: ${shown}`)}\n`);
    }
  }

  /** Close a streamed line left open, so whatever is written next starts on a line of its own. */
  finishLine(): void {
    if (this.openLine) {
      this.out('\n');
      this.openLine = false;
    }
  }

  /** Write a block that must own its line(s), closing any open streamed line. */
  private line(text: string): void {
    if (this.openLine) {
      this.out('\n');
      this.openLine = false;
    }
    this.markBox();
    this.out(text);
  }

  /**
   * Before an entry prints a line from a box other than the one the last
   * line came from, name the box: runs at one depth take turns, and the
   * header that named them may be far above.
   */
  private markBox(): void {
    const box = this.entryBox;
    if (!box || box.key === this.lastPrintedKey) return;
    this.lastPrintedKey = box.key;
    if (box.marker) this.out(box.marker);
  }

  /**
   * Write a streamed delta. The pad goes before the first character of each
   * line, so every line is indented to match the block and a delta ending in a
   * newline leaves no pad behind for the next block to double. No trailing
   * newline is added: the stream may resume mid-line. `paint` styles the text
   * only, so whether a line is open is read from the text itself.
   */
  private stream(delta: string, pad: string, key: string, paint: (s: string) => string = (s) => s): void {
    if (this.openLine && (key !== this.streamKey || this.entryBox?.key !== this.lastPrintedKey)) this.finishLine();
    this.streamKey = key;
    if (delta) this.markBox();
    delta.split('\n').forEach((part, i) => {
      if (i > 0) {
        this.out('\n');
        this.openLine = false;
      }
      if (!part) return;
      if (!this.openLine) this.out(pad);
      this.out(paint(part));
      this.openLine = true;
    });
  }

  /** A final summary line once the run settles. */
  renderFooter(state: ViewState): void {
    const bits: string[] = [chalk.dim(`status: ${state.status}`)];
    if (state.currentState) bits.push(chalk.dim(`state: ${state.currentState}`));
    const total = state.usage?.totalTokens;
    if (total != null) bits.push(chalk.dim(`tokens: ${formatCount(total)}`));
    if (state.error) bits.push(chalk.red(safe(state.error)));
    this.line(`\n${bits.join(chalk.dim(' · '))}\n`);
    if (state.workflowOutput) this.renderOutput(state.workflowOutput);
  }

  /** A finished workflow's output (its End state's parameters), printed whole. */
  renderOutput(output: string): void {
    this.line(`${chalk.bold.cyan('output')}\n${safe(output).trimEnd()}\n`);
  }

  private renderEntry(state: ViewState, entry: Entry): void {
    // A lone-iteration wrapper is chrome the model marks invisible; drop it so
    // the terminal does not indent for a box the GUI would not draw either.
    const path = ((entry as { path?: GroupPath }).path ?? []).filter((k) =>
      isGroupVisible(state, k),
    );
    this.announceGroups(state, path);
    const pad = INDENT.repeat(path.length);
    const innermost = path[path.length - 1];
    this.entryBox = {
      key: path.join('/'),
      marker: innermost ? `${INDENT.repeat(path.length - 1)}${chalk.dim(`↳ ${safe(state.groupLabels[innermost] ?? innermost)}`)}\n` : undefined,
    };
    try {
      this.renderEntryBody(state, entry, path, pad);
    } finally {
      this.entryBox = undefined;
    }
  }

  private renderEntryBody(state: ViewState, entry: Entry, path: GroupPath, pad: string): void {
    switch (entry.kind) {
      case 'user': {
        if (this.printed.has(entry.id)) return;
        this.printed.set(entry.id, 1);
        const files = attachedFiles(entry.images?.length ?? 0, entry.audio?.length ?? 0);
        this.line(`\n${pad}${chalk.bold.cyan('you')} ${safe(entry.content)}${files ? chalk.dim(` [${files}]`) : ''}\n`);
        return;
      }

      case 'assistant': {
        this.renderAssistant(entry, pad);
        return;
      }

      case 'transition': {
        if (this.printed.has(entry.id)) return;
        this.printed.set(entry.id, 1);
        const from = entry.from ? `${safe(entry.from)} → ` : '';
        const via = entry.transition ? chalk.dim(` (${safe(entry.transition)})`) : '';
        const who = entry.emitter ? chalk.magenta(`[${safe(entry.emitter)}] `) : '';
        this.line(`${pad}${who}${from}${chalk.bold(safe(entry.to))}${via}\n`);
        return;
      }

      case 'narration': {
        if (this.printed.has(entry.id)) return;
        this.printed.set(entry.id, 1);
        this.line(`${pad}${chalk.dim(`… ${safe(entry.content)}`)}\n`);
        return;
      }

      case 'notice': {
        if (this.printed.has(entry.id)) return;
        this.printed.set(entry.id, 1);
        // An error is marked so it stands out when scrolling a long run — its
        // position in the flow is the information, so it has to be findable.
        if (entry.level === 'error') {
          this.line(`${pad}${chalk.red.bold('✗ error')} ${chalk.red(safe(entry.content))}\n`);
        } else {
          this.line(`${pad}${chalk.dim(safe(entry.content))}\n`);
        }
        return;
      }

      case 'compaction': {
        if (this.printed.has(entry.id)) return;
        this.printed.set(entry.id, 1);
        this.line(`${pad}${chalk.dim('— context compacted —')}\n`);
        return;
      }

      case 'collapsed': {
        if (this.printed.has(entry.id)) return;
        this.printed.set(entry.id, 1);
        this.folded.push(entry);
        const n = this.folded.length;
        const how = this.expandHint ? `: ${this.expandHint(n)}` : '';
        // Its box header may be far above by now, so the line names the run itself.
        const key = path[path.length - 1];
        const label = safe((key && state.groupLabels[key]) || entry.personaId || 'subagent');
        this.line(`${pad}${INDENT}${chalk.dim(`… ${label}: finished, its steps folded${how}`)}\n`);
        return;
      }
    }
  }

  /**
   * Print an assistant turn's segments in order, so reasoning, tool calls and
   * answer text interleave exactly as they ran — the same ordering the webview
   * renders. Only the unprinted tail of each text run is emitted.
   */
  private renderAssistant(entry: Extract<Entry, { kind: 'assistant' }>, pad: string): void {
    if (!this.headed.has(entry.id)) {
      this.headed.add(entry.id);
      const who = safe(entry.source ?? 'assistant');
      this.line(`\n${pad}${chalk.bold.green(who)}\n`);
    }

    // Segments carry the true ordering; fall back to the flat fields for
    // restored turns that predate segments.
    const segments = entry.segments.length
      ? entry.segments
      : [
          ...(entry.thinking ? [{ kind: 'thinking' as const, text: entry.thinking }] : []),
          ...(entry.content ? [{ kind: 'text' as const, text: entry.content }] : []),
          ...(entry.tools.length ? [{ kind: 'tools' as const, ids: entry.tools.map((t) => t.id) }] : []),
        ];

    for (const [i, seg] of segments.entries()) {
      const key = `${entry.id}#${i}`;
      if (seg.kind === 'tools') {
        for (const id of seg.ids) {
          const call = entry.tools.find((t) => t.id === id);
          if (call) this.renderTool(call, pad);
        }
        continue;
      }
      if (seg.kind === 'thinking' && !this.showReasoning) continue;
      const already = this.printed.get(key) ?? 0;
      const delta = seg.text.slice(already);
      if (!delta) continue;
      this.printed.set(key, seg.text.length);
      const paint = seg.kind === 'thinking' ? (s: string) => chalk.dim(s) : (s: string) => s;
      this.stream(safe(delta), pad, key, paint);
    }
  }

  /** One tool call: a status glyph, its label, and (verbose) args/result. */
  private renderTool(call: ToolCallEntry, pad: string): void {
    const pending = call.status === 'pending';
    if (!pending && this.settled.has(call.id)) return;
    if (pending && this.printed.has(`tool:${call.id}`)) return;
    if (pending) this.printed.set(`tool:${call.id}`, 1);
    else this.settled.add(call.id);

    const glyph = pending ? chalk.blue('⋯') : call.status === 'error' ? chalk.red('✗') : chalk.green('✓');
    // The label the other surfaces show: the model's own wfDescription, or one
    // built from the arguments (a command, a path, a TODO change by title),
    // else the bare tool name.
    const label = safe(describeToolCall(call.name, call.args, { result: call.result }) ?? call.name);
    const suffix = label === call.name ? '' : chalk.dim(` (${safe(call.name)})`);
    this.line(`${pad}${INDENT}${glyph} ${label}${suffix}\n`);

    if (!this.verbose) return;
    const args = safe(stringifyArgs(call.args));
    if (args) this.line(indentBlock(chalk.dim(args), `${pad}${INDENT}${INDENT}`));
    const detail = call.status === 'error' ? call.error : call.result;
    if (detail !== undefined && detail !== null) {
      this.line(indentBlock(chalk.dim(truncate(safe(stringify(detail)), 2000)), `${pad}${INDENT}${INDENT}`));
    }
    if (call.truncated) {
      const how = this.fullHint ? `: ${this.fullHint(call.truncated.seq)}` : '';
      this.line(`${pad}${INDENT}${INDENT}${chalk.dim(`(cut short; ${call.truncated.length} characters in all${how})`)}\n`);
    }
  }

  /**
   * Print a header for any group in `path` not yet announced — the terminal
   * stand-in for the webview's collapsible box, since a stream cannot be folded
   * after the fact.
   */
  private announceGroups(state: ViewState, path: GroupPath): void {
    const key = path.join('/');
    if (key === this.lastPathKey) return;
    this.lastPathKey = key;
    for (let depth = 0; depth < path.length; depth++) {
      const groupKey = path[depth];
      if (this.announced.has(groupKey)) continue;
      this.announced.add(groupKey);
      const label = safe(state.groupLabels[groupKey] ?? groupKey);
      const pad = INDENT.repeat(depth);
      // A looped state shows the engine's X of Y (or the iterations seen), the
      // terminal counterpart of the GUI's meter badge.
      const meter = stepMeter(state, groupKey);
      const tally = meter
        ? chalk.dim(meter.total !== undefined ? `  ${meter.completed}/${meter.total}` : `  ×${meter.completed}`)
        : '';
      this.line(`\n${pad}${chalk.bold.yellow(`▸ ${label}`)}${tally}\n`);
      // The header names the box its lines come from.
      if (depth === path.length - 1) this.lastPrintedKey = key;
    }
  }
}

/** "2 images, 1 audio clip", or '' when nothing was attached. */
function attachedFiles(images: number, audio: number): string {
  const parts: string[] = [];
  if (images) parts.push(`${images} image${images === 1 ? '' : 's'}`);
  if (audio) parts.push(`${audio} audio clip${audio === 1 ? '' : 's'}`);
  return parts.join(', ');
}

function stringifyArgs(args: unknown): string {
  if (args == null) return '';
  if (typeof args !== 'object') return stringify(args);
  const rest = { ...(args as Record<string, unknown>) };
  delete rest.wfDescription;
  return Object.keys(rest).length === 0 ? '' : stringify(rest);
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Indent every line of a block, preserving a trailing newline. */
function indentBlock(text: string, pad: string): string {
  const lines = text.split('\n');
  const out = lines.map((l) => (l ? `${pad}${l}` : l)).join('\n');
  return out.endsWith('\n') ? out : `${out}\n`;
}

function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}
