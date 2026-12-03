/**
 * The interactive half of `session`: a server session in the terminal, turn
 * by turn, with slash commands for what the desktop puts in buttons and side
 * panels (TODO, goal, compaction, connection, attachments, …).
 *
 * One stream, opened in outline (`?outline=1`, as the desktop does), is read
 * for the whole REPL and folded through the shared session-view reducer. The
 * terminal alternates between two modes:
 *
 *  - following a turn: the transcript is printed as it streams. Ctrl-C
 *    interrupts the session; a second Ctrl-C stops waiting and returns to
 *    the prompt while the session carries on on the server.
 *  - at the prompt: nothing is printed (it would tear the line being typed).
 *    When the session starts a turn on its own (a goal reminder, background
 *    work waking a coding agent, another client's message) the prompt is
 *    withdrawn, what was typed is kept for the next one, and the turn is
 *    followed.
 *
 * Leaving (`/quit`, Ctrl-D, Ctrl-C at an empty prompt) never stops the
 * session: it stays on the server, as closing a desktop window leaves it.
 */
import { createInterface } from 'node:readline';

import {
  applyEvent,
  initialState,
  projectRun,
  type HumanInputRequest,
  type SessionEventLike,
  type SessionSnapshot,
  type ViewState,
} from '@syndatis-agent/session-view';
import chalk from 'chalk';

import { loadAttachments, toWireAttachments, formatBytes, type LoadedAttachment } from './attachments.js';
import { parseParamValue } from './prompts.js';
import type { ServerClient } from './server-client.js';
import {
  artifactsAction,
  compactAction,
  connectionAction,
  cwdAction,
  deliverablesAction,
  effortAction,
  goalAction,
  modelAction,
  parseTodoArgs,
  sessionMeta,
  splitArgs,
  splitConnectionArgs,
  statusText,
  titleAction,
  todoAction,
  type SessionActionClient,
} from './session-actions.js';
import { terminalSafe, terminalSafeStyled } from './terminal-safe.js';
import { todoCountsLine } from './todo-view.js';
import { TranscriptRenderer } from './transcript-renderer.js';

// ---- terminal I/O ----

export type ReadResult =
  | { kind: 'line'; text: string }
  | { kind: 'eof' }
  | { kind: 'aborted'; partial: string };

/** What the REPL needs from a terminal; tests pass a scripted one. */
export interface ReplIO {
  write(text: string): void;
  /** Read one line. `signal` withdraws the prompt; `initial` pre-fills it. */
  read(prompt: string, options?: { signal?: AbortSignal; initial?: string }): Promise<ReadResult>;
  /** Who Ctrl-C goes to from now on; `undefined` leaves the REPL. */
  setInterruptHandler(handler: (() => void) | undefined): void;
  close(): void;
}

/**
 * The real terminal: ONE readline interface for the whole REPL. Lines that
 * arrive while no prompt is up (typed ahead during a turn, or piped in) are
 * queued for the next prompt rather than lost, which a fresh interface per
 * prompt would do with piped input.
 */
export function createTerminalIO(): ReplIO {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: interactive, historySize: 200 });
  const queue: string[] = [];
  let waiting: ((result: ReadResult) => void) | undefined;
  let closed = false;
  let onInterrupt: (() => void) | undefined;

  rl.on('line', (line) => {
    const wake = waiting;
    if (wake) {
      waiting = undefined;
      wake({ kind: 'line', text: line });
    } else {
      queue.push(line);
    }
  });
  rl.on('close', () => {
    closed = true;
    const wake = waiting;
    waiting = undefined;
    wake?.({ kind: 'eof' });
  });
  const sigint = () => {
    if (onInterrupt) onInterrupt();
    else rl.close();
  };
  rl.on('SIGINT', sigint);
  process.on('SIGINT', sigint);

  return {
    write: (text) => {
      process.stdout.write(text);
    },
    read(prompt, options = {}) {
      const queued = queue.shift();
      if (queued !== undefined) {
        // Piped input: show what was read, so the output reads as a session.
        if (!interactive) process.stdout.write(`${prompt}${queued}\n`);
        return Promise.resolve({ kind: 'line', text: queued });
      }
      if (closed) return Promise.resolve({ kind: 'eof' });
      return new Promise<ReadResult>((resolveRead) => {
        const finish = (result: ReadResult) => {
          options.signal?.removeEventListener('abort', onAbort);
          resolveRead(result);
        };
        const onAbort = () => {
          if (waiting !== finish) return;
          waiting = undefined;
          const partial = (rl as unknown as { line?: string }).line ?? '';
          if (interactive) {
            rl.write(null, { ctrl: true, name: 'e' });
            rl.write(null, { ctrl: true, name: 'u' });
            process.stdout.write('\n');
          }
          finish({ kind: 'aborted', partial });
        };
        waiting = finish;
        options.signal?.addEventListener('abort', onAbort, { once: true });
        rl.setPrompt(prompt);
        rl.prompt();
        if (options.initial && interactive) rl.write(options.initial);
        if (options.signal?.aborted) onAbort();
      });
    },
    setInterruptHandler(handler) {
      onInterrupt = handler;
    },
    close() {
      process.removeListener('SIGINT', sigint);
      rl.close();
    },
  };
}

// ---- the REPL ----

export type ReplClient = SessionActionClient &
  Pick<
    ServerClient,
    'getRunEvents' | 'getSessionEvent' | 'interrupt' | 'provideInput' | 'resumeWorkflow' | 'sendMessage' | 'streamSession'
  >;

export interface SessionReplOptions {
  client: ReplClient;
  sessionId: string;
  io: ReplIO;
  showReasoning?: boolean;
  verbose?: boolean;
  /** Sent once the stream is open. */
  initialMessage?: string;
  initialAttachments?: LoadedAttachment[];
  /** Open in outline (default) or replay every event. */
  outline?: boolean;
  /** Relative paths (`/attach`, `/cwd`) resolve against this. */
  cwd?: string;
  /** How long a sent message may go without any sign of a turn before the snapshot is asked. */
  startTimeoutMs?: number;
  /** Print only what happens from now on, not the session's history. */
  skipHistory?: boolean;
}

/** Events after which the turn in progress is over. */
const TURN_END_EVENTS = new Set(['done', 'turn_ended', 'workflow_completed', 'workflow_failed', 'workflow_interrupted']);

export const REPL_HELP = `Commands:
  /status                      the session: connection, model, directory, goal, tokens
  /todo [task|project] [--notes] [--all]
                               the TODO list (the session's own by default); notes folded unless --notes
  /goal [text]                 show the goal, or set it (/goal set <text> for a goal that is one word)
  /goal pause|resume|off|done|abort
                               (Claude Code: its own /goal, set and off only; Codex: its thread goal, no abort;
                                Antigravity and Mistral Agents: no goal)
  /compact                    compact the chat's context now
  /connection [id|name [note]] list connections, or move the chat to one
  /model [id|default [effort]] the model (a coding agent: its catalog)
  /effort [effort|default]     the reasoning effort
  /attach <file…>              attach images or audio to the next message (/attach lists, /attach --clear empties)
  /interrupt                   stop the running turn
  /resume                      resume an interrupted workflow
  /cwd [dir]                   the working directory, or move it
  /title [text]                rename the session, or have the model title it
  /deliverables                files this session published
  /artifacts                   artifacts of its project and global ones
  /output                      a workflow's output
  /expand <n>                  print the steps of folded run n
  /full <seq>                  print a tool result the outline cut short
  /reasoning [on|off]          show reasoning
  /verbose [on|off]            show tool arguments and results
  /quit                        leave; the session stays on the server
While a turn runs: Ctrl-C interrupts it, a second Ctrl-C stops waiting.
`;

export class SessionRepl {
  private readonly client: ReplClient;
  private readonly sessionId: string;
  private readonly io: ReplIO;
  private readonly renderer: TranscriptRenderer;
  private readonly outline: boolean;
  private readonly cwd: string;
  private readonly startTimeoutMs: number;
  private readonly skipHistory: boolean;
  private readonly stop = new AbortController();

  private state: ViewState = initialState();
  private snapshot: SessionSnapshot | undefined;
  private attachments: LoadedAttachment[] = [];
  private initialMessage?: string;
  private initialAttachments?: LoadedAttachment[];

  private replayDone = false;
  private streamEnded = false;
  private streamError: unknown;
  /** A turn this REPL is waiting on: sent from here, or started by the session. */
  private turn = { pending: false, sawRunning: false, ended: false, since: 0 };
  /** What is reading the terminal right now. */
  private reading: 'prompt' | 'input' | undefined;
  private readAbort: AbortController | undefined;
  /** Stopped waiting on a running turn (second Ctrl-C); cleared once it settles. */
  private detached = false;
  /** Typed at a prompt that was withdrawn; offered again at the next one. */
  private pendingLine: string | undefined;
  private readonly answered = new Set<string>();
  private lastErrorShown: string | undefined;
  private lastOutputShown: string | undefined;
  private wakers: Array<() => void> = [];

  constructor(options: SessionReplOptions) {
    this.client = options.client;
    this.sessionId = options.sessionId;
    this.io = options.io;
    this.outline = options.outline ?? true;
    this.cwd = options.cwd ?? process.cwd();
    this.startTimeoutMs = options.startTimeoutMs ?? 20_000;
    this.skipHistory = options.skipHistory ?? false;
    this.initialMessage = options.initialMessage;
    this.initialAttachments = options.initialAttachments;
    this.state.sessionId = options.sessionId;
    this.renderer = new TranscriptRenderer({
      showReasoning: options.showReasoning,
      verbose: options.verbose,
      write: (text) => this.io.write(text),
      expandHint: (n) => `/expand ${n}`,
      fullHint: (seq) => `/full ${seq}`,
    });
  }

  /** Run until the user leaves (or the stream ends for good). Resolves to the last view. */
  async run(): Promise<ViewState> {
    const pumping = this.pump();
    await this.waitUntil(() => this.replayDone || this.streamEnded);
    if (!this.replayDone) {
      // The session could not be opened at all (an unknown id, a refused key).
      this.stop.abort();
      await pumping;
      throw this.streamError instanceof Error ? this.streamError : new Error('the session stream closed before its history arrived');
    }
    this.renderer.render(this.state);
    this.renderer.finishLine();
    this.snapshot = await this.client.getSession(this.sessionId).catch(() => undefined);
    this.state = reconcileStatus(this.state, this.snapshot);
    this.printHeader();

    if (this.initialMessage || this.initialAttachments?.length) {
      await this.send(this.initialMessage ?? '', this.initialAttachments ?? []);
      this.initialMessage = undefined;
      this.initialAttachments = undefined;
    }

    for (;;) {
      if (!this.detached) await this.followTurn();
      if (this.streamEnded) {
        const why = this.streamError instanceof Error ? `: ${this.streamError.message}` : '';
        this.io.write(chalk.red(`\nThe session's stream ended${why}.\n`));
        break;
      }
      if (this.detached && this.settled()) this.detached = false;
      const line = await this.promptOnce();
      if (line === null) break;
      const text = line.trim();
      if (!text) continue;
      if (text.startsWith('/')) {
        if ((await this.command(text)) === 'quit') break;
        continue;
      }
      await this.send(line, this.attachments);
    }

    this.stop.abort();
    await pumping;
    this.io.write(chalk.dim(`\nLeft the session; it stays on the server. Back with: syndatis-cli session attach ${this.sessionId}\n`));
    return this.state;
  }

  // ---- the stream ----

  private async pump(): Promise<void> {
    try {
      for await (const event of this.client.streamSession(this.sessionId, this.stop.signal, { outline: this.outline })) {
        this.state = applyEvent(this.state, event as SessionEventLike);
        const replaying = !this.replayDone;
        this.observe(event as SessionEventLike);
        // The history is printed once it is all in, so a finished call prints
        // as finished rather than as a pending line and then a done one.
        if (replaying && this.replayDone && this.skipHistory) this.renderer.skip(this.state);
        else if (!this.reading && this.replayDone) this.renderer.render(this.state);
        this.wake();
      }
    } catch (error) {
      this.streamError = error;
    }
    if (!this.stop.signal.aborted) this.streamEnded = true;
    this.wake();
  }

  private observe(event: SessionEventLike): void {
    if (event.type === 'replay_complete') {
      this.replayDone = true;
      return;
    }
    // Replayed history says nothing about a turn now.
    if (!this.replayDone) return;
    if (event.type === 'message_user') {
      if (!this.turn.pending) this.turn = { pending: true, sawRunning: false, ended: false, since: Date.now() };
      this.turn.ended = false;
    }
    if (TURN_END_EVENTS.has(event.type)) this.turn.ended = true;
    if (isBusy(this.state)) this.turn.sawRunning = true;

    if (this.reading === 'prompt' && !this.detached && (isBusy(this.state) || event.type === 'message_user')) {
      this.readAbort?.abort();
    }
    if (this.reading === 'input' && !this.state.awaitingInput) this.readAbort?.abort();
  }

  private settled(): boolean {
    if (this.streamEnded) return true;
    if (this.state.awaitingInput) return false;
    const busy = isBusy(this.state);
    if (this.turn.pending) return !busy && (this.turn.ended || this.turn.sawRunning);
    return !busy;
  }

  private wake(): void {
    const wakers = this.wakers;
    this.wakers = [];
    for (const wake of wakers) wake();
  }

  /** Resolve on the next event (or after `ms`). */
  private waitForChange(ms?: number): Promise<void> {
    return new Promise((resolveWait) => {
      const timer = ms === undefined ? undefined : setTimeout(resolveWait, ms);
      this.wakers.push(() => {
        if (timer) clearTimeout(timer);
        resolveWait();
      });
    });
  }

  private async waitUntil(done: () => boolean): Promise<void> {
    while (!done()) await this.waitForChange();
  }

  // ---- following a turn ----

  private async followTurn(): Promise<void> {
    if (this.settled()) {
      this.turn.pending = false;
      return;
    }
    this.renderer.render(this.state);
    let presses = 0;
    this.io.setInterruptHandler(() => {
      presses += 1;
      if (presses === 1) {
        this.renderer.finishLine();
        this.io.write(chalk.yellow('interrupting… (Ctrl-C again to stop waiting; the session stays on the server)\n'));
        void this.client.interrupt(this.sessionId, 'Interrupted from the CLI').catch((error: unknown) => {
          this.io.write(chalk.red(`could not interrupt: ${errorText(error)}\n`));
        });
      } else {
        this.detached = true;
        this.wake();
      }
    });
    try {
      while (!this.settled() && !this.detached) {
        const request = this.state.awaitingInput;
        if (request && !this.answered.has(inputKey(request))) {
          await this.answerInput(request);
          continue;
        }
        await this.waitForChange(5_000);
        await this.checkStalledStart();
      }
    } finally {
      this.io.setInterruptHandler(undefined);
    }
    this.renderer.render(this.state);
    this.renderer.finishLine();
    if (this.detached) {
      this.io.write(chalk.dim('Stopped waiting; the turn goes on on the server. /interrupt stops it.\n'));
      return;
    }
    this.turn = { pending: false, sawRunning: false, ended: false, since: 0 };
    this.afterTurn();
  }

  /** A sent message with no sign of a turn for a while: ask the snapshot whether anything runs. */
  private async checkStalledStart(): Promise<void> {
    const turn = this.turn;
    if (!turn.pending || turn.sawRunning || turn.ended) return;
    if (Date.now() - turn.since < this.startTimeoutMs) return;
    const snapshot = await this.client.getSession(this.sessionId).catch(() => undefined);
    if (snapshot && snapshot.status !== 'running' && snapshot.status !== 'waiting-input') {
      turn.ended = true;
      this.io.write(chalk.dim(`(no turn started; the session is ${snapshot.status})\n`));
    } else {
      turn.since = Date.now();
    }
  }

  /** What a settled turn leaves to say: its error, a workflow's output. */
  private afterTurn(): void {
    if (this.state.status === 'error' && this.state.error && this.state.error !== this.lastErrorShown) {
      this.lastErrorShown = this.state.error;
      this.io.write(chalk.red(`✗ ${this.state.error}\n`));
    }
    const output = this.state.workflowOutput;
    if (output && output !== this.lastOutputShown) {
      this.lastOutputShown = output;
      this.renderer.renderOutput(output);
    }
  }

  private async answerInput(request: HumanInputRequest): Promise<void> {
    this.answered.add(inputKey(request));
    this.renderer.finishLine();
    if (request.options.length === 0) {
      this.io.write(chalk.yellow(`The run asks for input but offers no option: ${request.prompt}\n`));
      return;
    }
    this.io.write(`\n${chalk.bold.magenta('?')} ${request.prompt || 'The run needs your input:'}\n`);
    request.options.forEach((option, i) => {
      const label = option.label || option.name;
      this.io.write(`  ${i + 1}) ${label}${option.description ? chalk.dim(` — ${option.description}`) : ''}\n`);
    });
    if (request.multiple) {
      const chosen = await this.readForInput(`choose any of 1-${request.options.length}, separated by commas: `, (raw) => parseChoices(raw, request.options));
      if (chosen === undefined) return;
      try {
        await this.client.provideInput(this.sessionId, chosen);
      } catch (error) {
        this.io.write(chalk.red(`could not answer: ${errorText(error)}\n`));
      }
      return;
    }
    const choice = await this.readForInput(`choose 1-${request.options.length}: `, (raw) => {
      const n = Number.parseInt(raw, 10);
      if (Number.isInteger(n) && n >= 1 && n <= request.options.length) return request.options[n - 1].name;
      return request.options.find((o) => o.name === raw.trim() || o.label === raw.trim())?.name;
    });
    if (choice === undefined) return;
    const option = request.options.find((o) => o.name === choice)!;
    const params: Record<string, unknown> = {};
    for (const param of option.requiredParams ?? []) {
      // Asked again until the answer is a value of the declared type.
      const value = await this.readForInput(`${param.label ?? param.name}${param.type ? ` (${param.type})` : ''}: `, (raw) => {
        if (!raw.trim()) return param.required ? undefined : raw;
        try {
          parseParamValue(param.type, raw);
          return raw;
        } catch {
          return undefined;
        }
      });
      if (value === undefined) return;
      if (value.trim() !== '') params[param.name] = parseParamValue(param.type, value);
    }
    try {
      await this.client.provideInput(this.sessionId, choice, Object.keys(params).length ? params : undefined);
    } catch (error) {
      this.io.write(chalk.red(`could not answer: ${errorText(error)}\n`));
    }
  }

  /** Read until `accept` returns a value; undefined when the question went away or the terminal closed. */
  private async readForInput<T = string>(prompt: string, accept: (raw: string) => T | undefined): Promise<T | undefined> {
    for (;;) {
      if (!this.state.awaitingInput) return undefined;
      const abort = new AbortController();
      this.readAbort = abort;
      this.reading = 'input';
      let result: ReadResult;
      try {
        result = await this.io.read(prompt, { signal: abort.signal });
      } finally {
        this.reading = undefined;
        this.readAbort = undefined;
      }
      if (result.kind !== 'line') return undefined;
      const value = accept(result.text);
      if (value !== undefined) return value;
      this.io.write(chalk.yellow('Not one of the choices.\n'));
    }
  }

  // ---- the prompt ----

  private promptText(): string {
    const files = this.attachments.length ? chalk.dim(` +${this.attachments.length} file${this.attachments.length === 1 ? '' : 's'}`) : '';
    const busy = this.detached ? chalk.yellow(' (running)') : '';
    return `${chalk.bold.cyan('you')}${files}${busy} › `;
  }

  /** One line from the prompt; '' when it was withdrawn or cleared, null to leave. */
  private async promptOnce(): Promise<string | null> {
    const abort = new AbortController();
    let ctrlC = false;
    this.readAbort = abort;
    this.reading = 'prompt';
    this.io.setInterruptHandler(() => {
      ctrlC = true;
      abort.abort();
    });
    let result: ReadResult;
    try {
      // A turn may have started between the last check and now.
      if (!this.detached && !this.settled()) abort.abort();
      result = await this.io.read(this.promptText(), { signal: abort.signal, initial: this.pendingLine });
      this.pendingLine = undefined;
    } finally {
      this.reading = undefined;
      this.readAbort = undefined;
      this.io.setInterruptHandler(undefined);
    }
    this.renderer.render(this.state);
    if (result.kind === 'eof') return null;
    if (result.kind === 'line') return result.text;
    if (ctrlC) return result.partial ? '' : null;
    this.pendingLine = result.partial || undefined;
    return '';
  }

  private async send(text: string, files: LoadedAttachment[]): Promise<void> {
    if (!this.settled()) {
      this.io.write(chalk.yellow('The session is busy. Wait for it, or /interrupt it.\n'));
      return;
    }
    this.turn = { pending: true, sawRunning: false, ended: false, since: Date.now() };
    try {
      await this.client.sendMessage(this.sessionId, text, toWireAttachments(files));
      if (files === this.attachments) this.attachments = [];
    } catch (error) {
      this.turn.pending = false;
      this.io.write(chalk.red(`not sent: ${errorText(error)}\n`));
    }
  }

  // ---- slash commands ----

  private printHeader(): void {
    const meta = sessionMeta(this.snapshot);
    const title = this.state.title || this.snapshot?.title || '(untitled)';
    const where = [this.snapshot?.type ?? 'session', meta.connectionId, meta.model].filter(Boolean).join(' · ');
    this.io.write(chalk.dim(`\n── ${title} (${this.sessionId}) · ${where} · /help for commands\n`));
  }

  /** Run one slash command; `quit` to leave. Errors are printed, never thrown. */
  async command(line: string): Promise<'quit' | 'continue'> {
    const space = line.indexOf(' ');
    const name = (space === -1 ? line : line.slice(0, space)).toLowerCase();
    const rest = space === -1 ? '' : line.slice(space + 1).trim();
    const id = this.sessionId;
    const out = (text: string) => this.io.write(terminalSafeStyled(text));
    try {
      switch (name) {
        case '/quit':
        case '/exit':
        case '/q':
          return 'quit';
        case '/help':
        case '/?':
          out(REPL_HELP);
          break;
        case '/status': {
          this.snapshot = await this.client.getSession(id);
          const todo = await this.client.getTodoSnapshot(id).then(todoCountsLine).catch(() => undefined);
          out(statusText(this.snapshot, this.state, todo));
          break;
        }
        case '/todo':
          out(await todoAction(this.client, id, parseTodoArgs(rest)));
          break;
        case '/goal':
          out(await goalAction(this.client, id, rest));
          break;
        case '/compact':
          out(chalk.dim('compacting…\n'));
          out(await compactAction(this.client, id));
          break;
        case '/connection':
        case '/conn': {
          const { ref, note } = splitConnectionArgs(rest);
          out(await connectionAction(this.client, id, ref, note));
          break;
        }
        case '/model':
          out(await modelAction(this.client, id, rest));
          break;
        case '/effort':
          out(await effortAction(this.client, id, rest));
          break;
        case '/attach':
          await this.attach(rest);
          break;
        case '/interrupt':
        case '/stop':
          await this.client.interrupt(id, 'Interrupted from the CLI');
          out('Interrupt sent.\n');
          if (this.detached) this.detached = false;
          break;
        case '/resume':
          await this.client.resumeWorkflow(id);
          out('Resuming the workflow.\n');
          this.turn = { pending: true, sawRunning: false, ended: false, since: Date.now() };
          break;
        case '/cwd':
          out(await cwdAction(this.client, id, rest, this.cwd));
          break;
        case '/title':
        case '/rename':
          out(await titleAction(this.client, id, rest));
          break;
        case '/deliverables':
          out(await deliverablesAction(this.client, id));
          break;
        case '/artifacts':
          out(await artifactsAction(this.client, id));
          break;
        case '/output':
          if (this.state.workflowOutput) this.renderer.renderOutput(this.state.workflowOutput);
          else out('No workflow output yet.\n');
          break;
        case '/expand':
          await this.expand(rest);
          break;
        case '/full':
          await this.full(rest);
          break;
        case '/reasoning':
          this.renderer.setShowReasoning(toggle(rest, this.renderer.reasoningShown));
          out(`Reasoning ${this.renderer.reasoningShown ? 'shown' : 'hidden'} from now on.\n`);
          break;
        case '/verbose':
        case '/v':
          this.renderer.setVerbose(toggle(rest, this.renderer.verboseShown));
          out(`Tool arguments and results ${this.renderer.verboseShown ? 'shown' : 'hidden'} from now on.\n`);
          break;
        default:
          out(chalk.yellow(`Unknown command ${name}. /help lists them.\n`));
      }
    } catch (error) {
      out(chalk.red(`${name}: ${errorText(error)}\n`));
    }
    return 'continue';
  }

  private async attach(rest: string): Promise<void> {
    const words = splitArgs(rest);
    if (words.length === 1 && (words[0] === '--clear' || words[0] === 'clear')) {
      this.attachments = [];
      this.io.write('No files attached.\n');
      return;
    }
    if (words.length > 0) {
      const added = await loadAttachments(words, this.attachments, this.cwd);
      this.attachments = [...this.attachments, ...added];
    }
    if (this.attachments.length === 0) {
      this.io.write('No files attached. /attach <file…> adds images or audio to the next message.\n');
      return;
    }
    this.io.write(`Attached to the next message:\n${this.attachments.map((a) => `  ${a.name} (${a.mimeType}, ${formatBytes(a.bytes)})`).join('\n')}\n`);
  }

  /** Print the steps of a run the outline folded, under the line that names it. */
  private async expand(rest: string): Promise<void> {
    const n = Number.parseInt(rest, 10);
    const run = Number.isInteger(n) ? this.renderer.foldedRun(n) : undefined;
    if (!run) {
      const count = this.renderer.foldedCount;
      this.io.write(count ? `Usage: /expand <1-${count}>\n` : 'No folded runs in this transcript.\n');
      return;
    }
    const { events, omitted } = await this.client.getRunEvents(this.sessionId, run.runId, run.fromSeq, run.toSeq);
    let text = '';
    const inner = new TranscriptRenderer({
      showReasoning: this.renderer.reasoningShown,
      verbose: this.renderer.verboseShown,
      write: (chunk) => {
        text += chunk;
      },
      fullHint: (seq) => `/full ${seq}`,
    });
    inner.render(projectRun(events.map(({ seq, event }) => ({ seq, event: event as SessionEventLike }))));
    inner.finishLine();
    const label = run.personaId ?? run.runId;
    const head = chalk.bold.yellow(`▾ run ${n} (${label})${omitted ? chalk.dim(`, its first ${omitted} events not shown`) : ''}`);
    this.io.write(`${head}\n${text.replace(/^\n+/, '').replace(/^(?=.)/gm, '  │ ')}`);
  }

  private async full(rest: string): Promise<void> {
    const seq = Number.parseInt(rest, 10);
    if (!Number.isInteger(seq) || seq < 1) {
      this.io.write('Usage: /full <seq> (the number a cut result names)\n');
      return;
    }
    const { event } = await this.client.getSessionEvent(this.sessionId, seq);
    const data = (event.data ?? {}) as Record<string, unknown>;
    const body = data.result ?? data.error ?? data.arguments ?? data.content ?? data;
    this.io.write(`${terminalSafe(typeof body === 'string' ? body : JSON.stringify(body, null, 2))}\n`);
  }
}

/**
 * The replay's closing status, checked against the snapshot. A workflow
 * session's `replay_complete` says `running` for a run its snapshot (read
 * from the execution record) calls finished: the server's WorkflowSession
 * never moves its own status off `running`. Waiting on that would wait for
 * ever, so a snapshot that says the session is at rest wins.
 */
export function reconcileStatus(state: ViewState, snapshot: Pick<SessionSnapshot, 'status'> | undefined): ViewState {
  if (!snapshot || state.awaitingInput) return state;
  const restingNow = snapshot.status !== 'running' && snapshot.status !== 'waiting-input';
  if (restingNow && isBusy(state)) {
    state.status = snapshot.status;
    state.sending = false;
  }
  return state;
}

function isBusy(state: ViewState): boolean {
  return state.status === 'running' || state.status === 'waiting-input' || Boolean(state.awaitingInput);
}

/**
 * The option names a reply picks from a several-choice question: numbers,
 * names or labels separated by commas (numbers may also be separated by
 * spaces), each once, in the order the options are listed. Undefined when the
 * reply is empty or names anything else.
 */
export function parseChoices(raw: string, options: HumanInputRequest['options']): string[] | undefined {
  const tokens = raw.split(/[,\n]+/).map((token) => token.trim()).filter(Boolean);
  // "1 3" is two picks, but a label may hold spaces: only split on spaces when every word is a number.
  const picks = tokens.flatMap((token) => (/^\d+(\s+\d+)+$/.test(token) ? token.split(/\s+/) : [token]));
  if (picks.length === 0) return undefined;
  const chosen = new Set<string>();
  for (const pick of picks) {
    const n = Number.parseInt(pick, 10);
    const option = /^\d+$/.test(pick) ? options[n - 1] : options.find((o) => o.name === pick || o.label === pick);
    if (!option) return undefined;
    chosen.add(option.name);
  }
  return options.map((o) => o.name).filter((name) => chosen.has(name));
}

function inputKey(request: HumanInputRequest): string {
  return `${request.executionId}\0${request.prompt}`;
}

function toggle(raw: string, current: boolean): boolean {
  const word = raw.trim().toLowerCase();
  if (word === 'on' || word === 'yes') return true;
  if (word === 'off' || word === 'no') return false;
  return !current;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
