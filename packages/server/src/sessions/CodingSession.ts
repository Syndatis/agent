import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { SubagentEvent } from '@syndatis-agent/core/lib/subagent-host';
import { appendKnowledgeContext } from '@syndatis-agent/core/plugins/builtin/knowledge-base/index';
import { SkillContext } from '@syndatis-agent/core/plugins/builtin/knowledge-base/skills-context';
import { ConnectionInactiveError, ConnectionService } from '@syndatis-agent/core/services';
import { releaseSessionHardware } from '@syndatis-agent/core/services/hardware-queue';
import { todoDigestFor, withTodoDigest, type TodoRun } from '@syndatis-agent/core/services/todo/index';
import { isConnectionActive } from '@syndatis-agent/core/types/connection';
import type { CodingSessionParams, HumanInputOption } from '@syndatis-agent/session-view';

import type { BufferedEvent } from '../instrumentation/event-log.js';
import { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';
import { generateChatTitle } from '../services/chat-title.js';
import type { ChatHistoryStore } from '../services/ChatHistoryStore.js';
import { DEFAULT_CODING_MODELS } from '../services/coding/defaults.js';
import { codexSkipGitCheckReason } from '../services/coding/git-check.js';
import { CLAUDE_READ_ONLY_TOOLS, CodingInput, runCodingAgent, type CodingRunner, type CodingSettingsChange } from '../services/coding/runner.js';
import { codingTodoRun } from '../services/TodoService.js';

import { EventJournal, SESSION_MEMORY_BYTES, SESSION_MEMORY_EVENTS } from './event-journal.js';
import { Session, SessionConflictError } from './Session.js';
import type { SessionEvent, SessionMessage, SessionSnapshot, SessionStatus } from './types.js';

/**
 * How soon after an event a coding session saves itself. Each save serializes
 * the whole event log; 250 ms meant several multi-megabyte strings a second
 * through a burst of tool calls.
 */
const CHECKPOINT_MS = 2_000;

interface CodingState {
  providerSessionId?: string;
  status?: SessionStatus;
  error?: string;
  /** Background work Claude Code was still doing when this was saved. */
  background?: string[];
}
interface CodingSeed {
  messages: SessionMessage[];
  /** The newest stored events (the rest stay in the store and are replayed from it). */
  events?: BufferedEvent[];
  state?: CodingState;
  createdAt?: string;
  updatedAt?: string;
}

/** What a CLI chat is called until it is given a title. */
export function untitledCodingChat(provider: CodingSessionParams['provider']): string {
  return provider === 'codex' ? 'Codex chat' : 'Claude Code chat';
}

/** Whether `title` is a real name rather than the placeholder stored for an untitled CLI chat. */
export function isCodingChatTitled(title: string | undefined | null): title is string {
  return !!title?.trim() && title !== untitledCodingChat('codex') && title !== untitledCodingChat('claude-code');
}

/** Names a CLI chat from its messages; null when it cannot. */
export type CodingTitler = (connectionId: string | undefined, messages: SessionMessage[]) => Promise<string | null>;

/**
 * The titler the server uses. A CLI cannot answer a one-shot request, so the
 * title comes from the default text connection (`generateChatTitle` swaps a
 * CLI connection for it; a session with no connection, such as one started
 * as a coding task, asks for it directly).
 */
export const titleCodingChat: CodingTitler = async (connectionId, messages) =>
  generateChatTitle(connectionId ?? await ConnectionService.getDefaultExecutorConnectionId(),
    messages as unknown as Array<Record<string, unknown>>);

const activeDirectories = new Map<string, { directory: string; write: boolean }>();

/**
 * A coding session's parameters as they are stored with it. `todoDelegate`:
 * it was started by a delegation (`run_coding_agent`), so it works inside its
 * caller's TODO and never becomes a run with a list of its own, however it
 * is restored.
 */
export type StoredCodingParams = CodingSessionParams & {
  todoDelegate?: boolean;
  /**
   * How many coding sessions up the chain started this one through the
   * bridge's coding_agent_start (absent: none). Stored, so a resumed session
   * keeps its place, and capped, since coding agents can now start each other.
   */
  codingDepth?: number;
};

export class CodingSession extends Session {
  private messages: SessionMessage[];
  private readonly skills = new SkillContext();
  private providerSessionId?: string;
  private error?: string;
  private initialized: boolean;
  private controller?: AbortController;
  private active?: Promise<void>;
  /**
   * The live provider run. It outlives a turn while Claude Code has
   * background work in flight; `idle` is true between its turns, when a new
   * message goes into the same run instead of starting another.
   */
  private live?: { input: CodingInput; idle: boolean; background: string[] };
  /** The status last announced to clients; see {@link emitStatus}. */
  private statusSent?: SessionStatus;
  /** See CodingRun.idleEndMs: set for an unattended (delegated) session. */
  private idleEndMs?: number;
  private writes: Promise<void> = Promise.resolve();
  private checkpoint?: NodeJS.Timeout;
  private closed = false;
  private permissionQueue: Promise<unknown> = Promise.resolve();
  // One pending human-input request at a time. `settle` resolves the awaiting
  // caller with the chosen option's name (or null when aborted/dismissed);
  // `valid` is the set of option names the caller will accept.
  private pending?: { event: SessionEvent; settle: (option: string | null) => void; valid: Set<string> };
  /** Writes this session's events to the store as they happen. */
  private readonly journal: EventJournal;
  /** Set once an automatic title has been asked for: it is asked for once per load. */
  private autoTitleStarted = false;

  constructor(
    id: string,
    readonly params: StoredCodingParams,
    private readonly history: ChatHistoryStore,
    seed?: CodingSeed,
    private readonly runner: CodingRunner = runCodingAgent,
    /** Names an untitled chat after its first reply; without one it keeps its placeholder. */
    private readonly titler?: CodingTitler,
  ) {
    super(id, 'chat', new SSEStreamInstrumentation(SESSION_MEMORY_EVENTS, SESSION_MEMORY_BYTES));
    // Events go to the store as they happen; memory keeps a recent tail.
    this.journal = new EventJournal(history, id, this.sseInstrumentation);
    this.sseInstrumentation.attachJournal(this.journal);
    this.params = { ...params, model: params.model ?? DEFAULT_CODING_MODELS[params.provider] };
    this.messages = seed?.messages ?? [];
    this.initialized = !!seed;
    this.providerSessionId = seed?.state?.providerSessionId;
    this._status = seed?.state?.status ?? 'idle';
    this.error = seed?.state?.error;
    if (seed?.createdAt) this.createdAt.setTime(parseDate(seed.createdAt));
    if (seed?.updatedAt) this._updatedAt = new Date(parseDate(seed.updatedAt));
    if (seed?.events?.length) this.sseInstrumentation.importLog(seed.events, { persisted: true });
    if (this._status === 'running' || this._status === 'waiting-input') {
      this.touch('interrupted');
      this.error = 'The server restarted during this turn. Review the transcript before continuing.';
      this.emit({ type: 'notice', data: { level: 'error', ephemeral: true, message: this.error } });
      this.emit({ type: 'human_input_received', data: {} });
      this.emit({ type: 'done', data: { status: 'interrupted' } });
    } else if (seed?.state?.background?.length) {
      // The turn had ended, but the process running its background work
      // went down with the server.
      this.touch('interrupted');
      this.error = `The server restarted while background work was still running (${seed.state.background.join('; ')}). ` +
        'It was stopped; ask the agent to resume it.';
      this.emit({ type: 'notice', data: { level: 'error', ephemeral: true, message: this.error } });
      this.emit({ type: 'done', data: { status: 'interrupted' } });
    }
  }

  getSnapshot(): SessionSnapshot {
    // With an event log the client rebuilds from the stream and ignores
    // `messages` (see ChatSession.getSnapshot); only a legacy session gets them.
    const head = this.getHead();
    return head.metadata?.hasEventLog === true ? head : { ...head, messages: [...this.messages] };
  }

  override getHead(): SessionSnapshot {
    return {
      id: this.id, type: 'chat', title: this.params.title ?? untitledCodingChat(this.params.provider),
      status: this.status, createdAt: this.createdAt.toISOString(), updatedAt: this._updatedAt.toISOString(),
      error: this.error,
      metadata: {
        ...this.params, externalProvider: this.params.provider, providerSessionId: this.providerSessionId,
        hasEventLog: this.sseInstrumentation.bufferStats().events > 0, messageCount: this.messages.length,
      },
    };
  }

  override recentMessages(limit: number): SessionMessage[] {
    return limit > 0 ? this.messages.slice(-limit) : [];
  }

  override lastAssistantText(): string | undefined {
    return this.messages.findLast((m) => m.role === 'assistant' && m.content)?.content;
  }

  /** The latest assistant message even when empty: a run's report is its last word. */
  lastAssistantMessage(): SessionMessage | undefined {
    return this.messages.findLast((m) => m.role === 'assistant');
  }

  persist(): Promise<void> {
    const record = {
      sessionId: this.id, title: this.params.title ?? untitledCodingChat(this.params.provider),
      modelName: this.params.model ?? this.params.provider,
      messages: structuredClone(this.messages) as unknown as Array<Record<string, unknown>>,
      activityStatus: this.status,
      externalState: {
        providerSessionId: this.providerSessionId, status: this.status, error: this.error,
        ...(this.live?.idle && this.live.background.length ? { background: this.live.background } : {}),
      },
      projectId: this.params.projectId, taskId: this.params.taskId,
    };
    const next = this.writes.then(async () => {
      // The events are stored as they happen; a save writes any still pending.
      // Errors are reported live, never stored (isEphemeralEvent).
      await this.journal.flush().catch(() => {});
      await this.history.write({ ...record, ...(!this.initialized ? { agentConfig: {
        ...this.params, externalProvider: this.params.provider,
      } } : {}) });
      this.initialized = true;
    });
    this.writes = next.catch(() => {});
    return next;
  }

  getConnectionId(): string | undefined { return this.params.connectionId; }

  /**
   * Change the model or effort; `null` goes back to the default. Stored and
   * assigned first: a live Claude Code run that refuses the change must not
   * lose it, and the next run starts with it either way.
   */
  async setExecutionSettings(settings: CodingSettingsChange): Promise<void> {
    await this.persist();
    await this.history.setExecutionSettings(this.id, settings);
    if (settings.model !== undefined) this.params.model = settings.model ?? DEFAULT_CODING_MODELS[this.params.provider];
    if (settings.effort === null) delete this.params.effort;
    else if (settings.effort !== undefined) this.params.effort = settings.effort;
    let live: string | undefined;
    if (this.params.provider === 'claude-code') {
      try { await this.live?.input.updateSettings(settings); } catch (err) { live = err instanceof Error ? err.message : String(err); }
    }
    this.emit({ type: 'notice', data: live
      ? { level: 'warning', message: `The running CLI process did not take the new model or effort (${live}). The change is saved and applies when this chat next starts the CLI.` }
      : { level: 'info', message: 'Model and effort changes apply from the next turn.' } });
  }

  /**
   * Set when this chat's connection has been deactivated. The chat is still
   * opened; its turns refuse, as a chat on a deactivated text connection's do,
   * rather than start the CLI on a plan the user switched off.
   */
  private async inactiveConnection(): Promise<ConnectionInactiveError | undefined> {
    if (!this.params.connectionId) return undefined;
    const connection = await ConnectionService.getConnection(this.params.connectionId).catch(() => null);
    return connection && !isConnectionActive(connection) ? new ConnectionInactiveError(connection) : undefined;
  }

  addNotice(message: string): void { this.emit({ type: 'notice', data: { level: 'info', message } }); }

  sendMessage(content: string): Promise<void> {
    return this.startMessage(content);
  }

  private startMessage(content: string, preparedPrompt?: string): Promise<void> {
    if (this.closed) throw new SessionConflictError('This session is closed.');
    if (!content.trim()) throw new Error('A task prompt is required.');
    if (this.live?.idle && this.active) {
      // Between turns of a run still doing background work: the message goes
      // to the same run. If the run closed its input just now, start afresh
      // once it has wound down.
      const live = this.live;
      const active = this.active;
      this.live.idle = false;
      return this.inactiveConnection().then((inactive) => {
        if (!inactive) return this.prepareInput(content);
        live.idle = true;
        this.addMessage('user', content);
        this.emit({ type: 'error', data: { message: inactive.message } });
        throw inactive;
      }).then(({ prompt }) => {
        if (!live.input.push(prompt)) return active.then(() => this.startMessage(content, prompt));
        live.background = [];
        this.error = undefined;
        this.addMessage('user', content);
        this.touch('running');
        this.emitStatus('running');
        void this.persist().catch(() => {});
        return active;
      });
    }
    if (this.active) throw new SessionConflictError('This coding task is already running.');
    const directory = this.params.projectDirectory;
    const write = this.params.access === 'workspace-write';
    const contains = (parent: string, child: string) => parent === child || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
    // Another coding session writing in the same checkout is worth knowing
    // about, not a reason to refuse: native chats share directories freely,
    // and a refusal left sessions unresumable while an unrelated long run
    // (a benchmark in a worktree it merely started from) held the directory.
    const sharing = [...activeDirectories]
      .filter(([id, other]) => id !== this.id && (write || other.write)
        && (contains(directory, other.directory) || contains(other.directory, directory)))
      .map(([id]) => id);
    activeDirectories.set(this.id, { directory, write });
    this.controller = new AbortController();
    this.touch('running');
    this.error = undefined;
    if (sharing.length) {
      this.emit({ type: 'notice', data: { level: 'info', message:
        `Also working in ${directory}: ${sharing.join(', ')}. Edits from both land in the same checkout.` } });
    }
    this.active = this.runTurn(content, preparedPrompt).finally(() => {
      activeDirectories.delete(this.id);
      this.active = undefined;
      this.controller = undefined;
    });
    return this.active;
  }

  /**
   * What the agent is sent for `content`: the message, the skills that apply
   * to it, and what its TODO list holds now. The digest goes with every
   * input (never into the system prompt), so a run resumed after a restart or
   * a compaction reads the list as it is.
   */
  private async prepareInput(content: string): Promise<{ prompt: string; todo?: TodoRun }> {
    await this.skills.prepare(content, {
      visibleTo: { projectId: this.params.projectId, taskId: this.params.taskId },
      workingDirectory: this.params.projectDirectory, sessionId: this.id,
      notice: (message) => this.emit({ type: 'executor_notice', data: { kind: 'skill_applied', message } }),
    });
    const todo = await this.todoRun();
    const prompt = appendKnowledgeContext(content, undefined, { protocol: false, skills: this.skills.delta }).prompt;
    return { prompt: withTodoDigest(prompt, await todoDigestFor(todo)), ...(todo ? { todo } : {}) };
  }

  /**
   * Who this session is for the TODO. A binding (written before a delegate
   * starts, and kept) confines it to its caller's list; without one it owns
   * its own list, unless it was delegated (`params.todoDelegate`, stored with
   * the session and so still true after a restart), when it may write nothing.
   */
  todoRun(): Promise<TodoRun | undefined> {
    return codingTodoRun(this.id, this.params.provider === 'codex' ? 'Codex' : 'Claude Code', this.params.todoDelegate === true,
      this.params.parentSessionId, { projectId: this.params.projectId, taskId: this.params.taskId });
  }

  private async runTurn(content: string, preparedPrompt?: string): Promise<void> {
    const signal = this.controller!.signal;
    const input = new CodingInput();
    this.live = { input, idle: false, background: [] };
    const firstRun = !this.messages.some((m) => m.role === 'user');
    this.addMessage('user', content);
    this.emitStatus('running');
    this.emit({ type: 'progress', data: { message: `Starting ${this.params.provider}` } });
    if (firstRun && this.params.provider === 'claude-code' && this.params.access !== 'workspace-write') {
      this.emit({ type: 'notice', data: { level: 'info', message:
        `Read-only: Claude Code has ${CLAUDE_READ_ONLY_TOOLS.join(', ')} only, and no shell, so it cannot run commands.` } });
    }
    try {
      await this.persist();
      const inactive = await this.inactiveConnection();
      if (inactive) throw inactive;
      // A message handed over by a live run that had just closed comes prepared;
      // who the run is for the TODO is read again either way.
      const prepared = preparedPrompt !== undefined ? { prompt: preparedPrompt, todo: await this.todoRun() } : await this.prepareInput(content);
      const prompt = prepared.prompt;
      input.push(prompt);
      const skipReason = this.params.provider === 'codex'
        ? await codexSkipGitCheckReason(this.params.projectDirectory, this.params.skipGitRepoCheck) : undefined;
      if (skipReason) this.emit({ type: 'notice', data: { level: 'info', message:
        `Codex is using --skip-git-repo-check because ${skipReason}.` } });
      await this.runner({ ...this.params, ...(this.params.provider === 'codex' ? { skipGitRepoCheck: !!skipReason } : {}),
        sessionId: this.id, prompt, providerSessionId: this.providerSessionId, input,
        ...(prepared.todo ? { todo: prepared.todo } : {}),
        ...(this.idleEndMs ? { idleEndMs: this.idleEndMs } : {}) },
        (event) => this.receive(event), (tool, input) => this.askPermission(tool, input, signal), signal,
        (prompt, options) => this.askQuestion(prompt, options, signal));
      this.touch(signal.aborted ? 'interrupted' : 'completed');
    } catch (error) {
      this.touch(signal.aborted ? 'interrupted' : 'error');
      this.error = error instanceof Error ? error.message : String(error);
      if (!signal.aborted) this.emit({ type: 'error', data: { message: this.error } });
    } finally {
      input.close();
      this.live = undefined;
      // What the run took through the knowledge bridge, it gives back.
      releaseSessionHardware(this.id);
      if (this.checkpoint) clearTimeout(this.checkpoint);
      this.checkpoint = undefined;
      this.pending?.settle(null);
      this.pending = undefined;
      this.emit({ type: 'human_input_received', data: {} });
      this.emit({ type: 'done', data: { status: this.status } });
      await this.persist();
    }
  }

  setScope(scope: { projectId: string; taskId: string }): void {
    this.params.projectId = scope.projectId;
    this.params.taskId = scope.taskId;
  }

  async setTitle(title: string): Promise<void> {
    this.params.title = title;
    // After any save already queued, which carries the title it was given.
    const next = this.writes.then(() => this.history.setTitle(this.id, title));
    this.writes = next.catch(() => {});
    await next;
    this.emit({ type: 'title_updated', data: { title } });
  }

  /**
   * Name the chat from its first exchange, as a native chat is named, unless
   * it already has a title (given at creation, by hand, or by a delegation).
   */
  private async maybeAutoTitle(): Promise<void> {
    if (!this.titler || this.autoTitleStarted || isCodingChatTitled(this.params.title)) return;
    this.autoTitleStarted = true;
    try {
      const title = await this.titler(this.params.connectionId, [...this.messages]);
      // Named by hand while this was being generated: that name stays.
      if (title && !this.closed && !isCodingChatTitled(this.params.title)) await this.setTitle(title);
    } catch (err) {
      console.warn(`[CodingSession ${this.id}] auto-title failed:`, err);
    }
  }

  private addMessage(role: 'user' | 'assistant', content: string): void {
    const message: SessionMessage = { role, content, timestamp: new Date().toISOString() };
    this.messages.push(message);
    this.emit({ type: role === 'user' ? 'message_user' : 'message_assistant', data: message });
  }

  private receive(event: SessionEvent): void {
    const data = event.data as Record<string, unknown>;
    if (event.type === 'provider_session') {
      if (typeof data.id !== 'string' || this.providerSessionId === data.id) return;
      this.providerSessionId = data.id;
    } else if (event.type === 'message_assistant') {
      this.addMessage('assistant', String(data.content ?? ''));
      if (String(data.content ?? '').trim()) void this.maybeAutoTitle();
    } else if (event.type === 'coding_result') {
      if (typeof data.text === 'string' && data.text && this.messages.at(-1)?.content !== data.text) this.addMessage('assistant', data.text);
      if (typeof data.text === 'string' && data.text.trim()) void this.maybeAutoTitle();
    } else if (event.type === 'coding_turn_end') {
      // The agent's turn is over but its background work is not: the run
      // stays open, and the session reads as finished so the user can reply.
      if (this.live) {
        this.live.idle = true;
        this.live.background = Array.isArray(data.background) ? data.background.map(String) : [];
      }
      this.touch('completed');
      this.emit({ type: 'human_input_received', data: {} });
      this.emit({ type: 'done', data: { status: 'completed' } });
    } else if (event.type === 'coding_turn_start') {
      // A finished background task woke the agent (a message the user sent
      // has already done this).
      if (this.live?.idle) {
        this.live.idle = false;
        this.live.background = [];
        this.touch('running');
      }
    } else {
      this.emit(event);
    }
    this.touch();
    this.emitStatus();
    if (!this.checkpoint) this.checkpoint = setTimeout(() => {
      this.checkpoint = undefined;
      void this.persist().catch((error) => {
        this.error = `Could not save the coding task: ${String(error)}`;
        this.interrupt();
      });
    }, CHECKPOINT_MS);
  }

  /**
   * Announce the status, only when it changed. Sent after every event, it put
   * 25,000 identical "running" events into one delegate's log: half of its
   * 50,000-event history, and every one of them stored and replayed.
   */
  private emitStatus(status: SessionStatus = this.status): void {
    if (status === this.statusSent) return;
    this.statusSent = status;
    this.emit({ type: 'session_status', data: { status } });
  }

  /**
   * Queue one human-input round: emit a `human_input_required` event, park the
   * turn as `waiting-input`, and resolve with the chosen option's `name` (or
   * `null` on abort/dismiss). Serialised through `permissionQueue` so a run
   * that fires several prompts asks them one at a time.
   */
  private requestInput(signal: AbortSignal, build: (id: string) => { prompt: string; options: HumanInputOption[] }): Promise<string | null> {
    const request = this.permissionQueue.then(() => {
      if (signal.aborted) return null;
      const id = randomUUID();
      return new Promise<string | null>((resolve) => {
        let done = false;
        const settle = (option: string | null) => {
          if (done) return;
          done = true;
          signal.removeEventListener('abort', abort);
          this.pending = undefined;
          this.touch('running');
          this.emit({ type: 'human_input_received', data: {} });
          this.emitStatus('running');
          resolve(option);
        };
        const abort = () => settle(null);
        const { prompt, options } = build(id);
        const event: SessionEvent = { type: 'human_input_required', data: {
          executionId: this.id, prompt, options,
        } };
        this.pending = { event, settle, valid: new Set(options.map((o) => o.name)) };
        signal.addEventListener('abort', abort, { once: true });
        this.touch('waiting-input');
        this.emit(event);
        void this.persist().catch(() => settle(null));
      });
    });
    this.permissionQueue = request;
    return request;
  }

  private async askPermission(tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<boolean> {
    const chosen = await this.requestInput(signal, (id) => ({
      prompt: `${tool}\n${JSON.stringify(input, null, 2)}`,
      options: [{ name: `allow:${id}`, label: 'Allow once' }, { name: `deny:${id}`, label: 'Deny' }],
    }));
    return chosen !== null && chosen.startsWith('allow:');
  }

  private askQuestion(prompt: string, options: HumanInputOption[], signal: AbortSignal): Promise<string | null> {
    return this.requestInput(signal, () => ({ prompt, options }));
  }

  /**
   * Nobody is watching this session: end a run that is only waiting on
   * watchers, with no wakeup scheduled, after `ms` of nothing happening, so
   * whoever is waiting for the run to finish is not kept waiting for ever.
   */
  endIdleRunsAfter(ms: number): void { this.idleEndMs = ms; }

  getPendingInput(): SessionEvent | undefined { return this.pending?.event; }

  provideInput(option: string): boolean {
    const pending = this.pending;
    if (!pending || !pending.valid.has(option)) return false;
    pending.settle(option);
    return true;
  }

  interrupt(): void {
    this.live?.input.close();
    this.controller?.abort();
    for (const listener of [...this.interruptListeners]) {
      try { listener(); } catch { /* one listener's failure must not stop the others */ }
    }
  }

  private readonly interruptListeners = new Set<() => void>();

  /**
   * Called when this session is stopped: the coding agents it started with
   * coding_agent_start stop with it, as a chat's delegates stop with its turn.
   */
  onInterrupt(listener: () => void): () => void {
    this.interruptListeners.add(listener);
    return () => { this.interruptListeners.delete(listener); };
  }

  /** A coding agent this session started, shown as a box in its transcript. */
  relaySubagent(event: SubagentEvent): void {
    this.emit({ type: `subagent_${event.kind}`, data: event as unknown as Record<string, unknown> });
  }

  isQuiescent(): boolean {
    return !this.live && !this.pending && !this.checkpoint && this._status !== 'running' && this._status !== 'waiting-input';
  }

  async flush(): Promise<void> {
    await this.persist();
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.interrupt();
    await this.active;
    await this.writes;
    await this.skills.dispose().catch(() => {});
    this.sseInstrumentation.closeAll();
  }
}

function parseDate(value: string): number {
  return Date.parse(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
}
