import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { SubagentEvent } from '@syndatis-agent/core/lib/subagent-host';
import type { ToolPermissionGate } from '@syndatis-agent/core/lib/tool-permissions';
import { SkillContext, type SkillContextOptions } from '@syndatis-agent/core/plugins/builtin/knowledge-base/skills-context';
import { ConnectionService, inactiveConnectionError } from '@syndatis-agent/core/services';
import { releaseSessionHardware } from '@syndatis-agent/core/services/hardware-queue';
import { todoDigestFor, withTodoDigest, type TodoRun } from '@syndatis-agent/core/services/todo/index';
import type { ToolInvocation } from '@syndatis-agent/permissions';
import { agentName, codingAgentHasGoal, CODING_PROVIDERS, type ChatGoal, type CodingSessionParams, type HumanInputOption } from '@syndatis-agent/session-view';

import type { BufferedEvent } from '../instrumentation/event-log.js';
import { SSEStreamInstrumentation } from '../instrumentation/SSEStreamInstrumentation.js';
import { generateChatTitle } from '../services/chat-title.js';
import type { ChatHistoryStore } from '../services/ChatHistoryStore.js';
import { AgentRefusal } from '../services/coding/acp-run-support.js';
import { splitCodingAttachments, unsentFilesNote, unsentFilesNotice } from '../services/coding/attachments.js';
import { DEFAULT_CODING_MODELS } from '../services/coding/defaults.js';
import { codexSkipGitCheckReason } from '../services/coding/git-check.js';
import { nativeRepoSkillKinds } from '../services/coding/repo-skills.js';
import { CLAUDE_READ_ONLY_TOOLS, CodingInput, runCodingAgent, type AskQuestionWithChoices, type CodingRun, type CodingRunner, type CodingSettingsChange } from '../services/coding/runner.js';
import type { FollowupTarget } from '../services/followup.js';
import { nativePermissions } from '../services/NativePermissions.js';
import type { ResearchAreaSnapshot } from '../services/research/research-chat.js';
import { resetSessionMessageHops } from '../services/SessionMessagingService.js';
import { storedTimeMs } from '../services/sqlite-time.js';
import { codingTodoRun } from '../services/TodoService.js';

import { afterTurn, changeGoal, goalReminder, goalTools, goalUpdatedEvent, withoutStop, type GoalChange } from './chat-goal.js';
import {
  CLAUDE_GOAL_CLEAR, claudeGoalFromStatus, claudeTranscriptPath, CODEX_GOAL_STATUS, codexGoalFromThread,
  codexGoalRequest, goalCheckReason, goalCommand, isGoalCommand, parseGoalCommand, readClaudeGoalStatus, vibeGoalMessage, type CodexThreadGoal,
} from './coding-goal.js';
import { deliveredMessage, deliveryMarks, DeliveryQueue, deliveryRequestOf, REFLECTION_NOTE, sessionMessageNote, type DeliveryRequest, type PendingDelivery, type QueuedMessage } from './delivery-queue.js';
import { EventJournal, SESSION_MEMORY_BYTES, SESSION_MEMORY_EVENTS } from './event-journal.js';
import { PendingInput, type InputAnswer } from './pending-input.js';
import { RepoSkillReviewer } from './repo-skill-review.js';
import { Session, SessionConflictError, type ShutdownOptions } from './Session.js';
import type { SessionAttachment, SessionEvent, SessionMessage, SessionSnapshot, SessionStatus } from './types.js';

/**
 * How soon after an event a coding session saves itself. Each save serializes
 * the whole event log; 250 ms meant several multi-megabyte strings a second
 * through a burst of tool calls.
 */
const CHECKPOINT_MS = 2_000;

/**
 * Failed saves in a row before a run is stopped. Each retry waits twice as
 * long (4, 8, 16, 32 s): a store that is only locked for a while does not end
 * the run; one that cannot be written (a full disk) still does.
 */
const CHECKPOINT_FAILURES_BEFORE_STOP = 5;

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
  goal?: ChatGoal | null;
}

/** What a run is started with besides its message. */
interface RunExtras {
  /** The message comes from the queue: its transcript record says so. */
  delivered?: Record<string, unknown>;
  /** Codex: the run pursues the thread goal, with no message of its own. */
  goal?: { status: 'active'; objective?: string };
  /** A line put ahead of the message for the CLI only (where it came from). */
  note?: string;
  /** What the CLI is sent in place of the message the transcript shows (a goal's instructions for `/goal <text>`). */
  sent?: string;
  /** Files the user attached: images go to the CLI as images, the rest is named to it in words. */
  files?: SessionAttachment[];
}

/** What a CLI chat is called until it is given a title. */
function untitledCodingChat(provider: CodingSessionParams['provider']): string {
  return `${agentName(provider)} chat`;
}

/** Claude Code and Codex start the next queued message after a failed run; the newer agents are not asked again at once. */
function resumesQueueAfterFailure(provider: CodingSessionParams['provider']): boolean {
  return provider === 'claude-code' || provider === 'codex';
}

/** The agents with a goal of the CLI's own (`/goal` in Claude Code, the thread goal in Codex). */
function hasCliGoal(provider: CodingSessionParams['provider']): boolean {
  return provider === 'claude-code' || provider === 'codex';
}

/** The agents the GoalDriver keeps working: Codex between runs, and Mistral Agents, whose goal the server keeps. */
function isGoalDriven(provider: CodingSessionParams['provider']): boolean {
  return provider === 'codex' || provider === 'mistral-agents';
}

/** Whether `title` is a real name rather than the placeholder stored for an untitled CLI chat. */
function isCodingChatTitled(title: string | undefined | null): title is string {
  return !!title?.trim() && !CODING_PROVIDERS.some((provider) => title === untitledCodingChat(provider));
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
  /** Previous session metadata when this coding chat is a followup. */
  followupOf?: FollowupTarget;
  /** The areas of the research map this chat was opened on (services/research/research-chat.ts). */
  researchAreas?: ResearchAreaSnapshot[];
  /** Folders a writable run may write in besides its own. */
  grantedDirectories?: string[];
};

export class CodingSession extends Session {
  private messages: SessionMessage[];
  private readonly skills = new SkillContext();
  private readonly repoSkillReview = new RepoSkillReviewer();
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
  private live?: { input: CodingInput; idle: boolean; background: string[]; ready: Promise<void> };
  /** Inputs being prepared one at a time: preparing reads the skill delta the last preparation left. */
  private preparing: Promise<unknown> = Promise.resolve();
  /**
   * Set when the stored status said a turn was running: the restart cut it
   * off, and the constructor closed it as interrupted. Saved by whoever
   * restores the session, or each resume would report the restart again.
   */
  readonly interruptedOnRestore: boolean = false;
  /** The status last announced to clients; see {@link emitStatus}. */
  private statusSent?: SessionStatus;
  /** See CodingRun.idleEndMs: set for an unattended (delegated) session. */
  private idleEndMs?: number;
  private writes: Promise<void> = Promise.resolve();
  /**
   * Goal bookkeeping left running after a run (a read-back through a
   * short-lived Codex app-server): shutdown waits for it, or it writes to a
   * store or directory that is already gone.
   */
  private readonly background = new Set<Promise<void>>();
  private checkpoint?: NodeJS.Timeout;
  /** Checkpoint saves that failed in a row. */
  private checkpointFailures = 0;
  private closed = false;
  private permissionQueue: Promise<unknown> = Promise.resolve();
  /** The one question open at a time (a permission prompt, a question of the CLI's, the skill review). */
  private readonly question = new PendingInput({
    id: this.id, touch: (status) => this.touch(status), emit: (event) => this.emit(event),
    onAsked: (withdraw) => { void this.persist().catch(withdraw); },
    onAnswered: () => this.emitStatus('running'),
  });
  /** Writes this session's events to the store as they happen. */
  private readonly journal: EventJournal;
  /** Set once an automatic title has been asked for: it is asked for once per load. */
  private autoTitleStarted = false;
  /** Its goal: the CLI's own, or the server's on Mistral Agents (coding-goal.ts). Only a top-level chat has one. */
  private _goal: ChatGoal | null;
  /** Called after each run: the GoalDriver decides whether the goal gets another one. */
  onGoalIdle?: (session: CodingSession) => void;
  /** A `/goal` command went to the CLI: read the goal back after the run. */
  private goalCommandSent = false;
  /** Messages sent while a run was busy, not delivered yet (queued, or steered and not yet read). */
  private readonly deliveries = new DeliveryQueue((event) => this.emit(event));
  /** Claude Code's transcript of this session, as its Stop hook named it. */
  private claudeTranscript?: string;
  /** Counts the user's goal changes, so a reading of the CLI's record taken before one is not applied after it. */
  private goalRevision = 0;
  /** The next run is a goal continuation; then what the running one is, for the loop guards. */
  private nextRunIsReminder = false;
  private turnReminder = false;
  private turnToolCalls = 0;
  /** The agent refused the last run (quota, plan, sign-in): the goal starts no other by itself. */
  private runRefused = false;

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
    this._goal = seed?.goal ?? null;
    const created = storedTimeMs(seed?.createdAt);
    const updated = storedTimeMs(seed?.updatedAt);
    if (created) this.createdAt.setTime(created);
    if (updated) this._updatedAt = new Date(updated);
    if (seed?.events?.length) this.sseInstrumentation.importLog(seed.events, { persisted: true });
    if (this._status === 'running' || this._status === 'waiting-input') {
      this.interruptedOnRestore = true;
      this.touch('interrupted');
      this.error = 'The server restarted during this turn. Review the transcript before continuing.';
      this.emit({ type: 'notice', data: { level: 'error', ephemeral: true, message: this.error } });
      this.emit({ type: 'human_input_received', data: {} });
      this.emit({ type: 'done', data: { status: 'interrupted' } });
    } else if (seed?.state?.background?.length) {
      // The turn had ended, but the process running its background work
      // went down with the server.
      this.interruptedOnRestore = true;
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
    // The areas are for the agent: whole topic and session lists, which no client reads.
    const { researchAreas: _areas, ...params } = this.params;
    return {
      id: this.id, type: 'chat', title: this.params.title ?? untitledCodingChat(this.params.provider),
      status: this.status, createdAt: this.createdAt.toISOString(), updatedAt: this._updatedAt.toISOString(),
      error: this.error,
      metadata: {
        ...params, externalProvider: this.params.provider, providerSessionId: this.providerSessionId,
        hasEventLog: this.sseInstrumentation.bufferStats().events > 0, messageCount: this.messages.length,
        ...(this._goal ? { goal: this._goal } : {}),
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

  addNotice(message: string, options: { markdown?: boolean } = {}): void {
    this.emit({ type: 'notice', data: { level: 'info', message, ...options } });
  }

  sendMessage(content: string, attachments?: SessionAttachment[], options?: Record<string, unknown>): Promise<void> {
    const files = attachments?.length ? attachments : undefined;
    // Codex's /goal is its thread goal's, set through the app-server, and Mistral Agents' is the server's; typed as text it would only reach the model.
    if (isGoalDriven(this.params.provider) && isGoalCommand(content) && !this.params.parentSessionId && !files) {
      return this.setGoal(parseGoalCommand(content)).then(() => {});
    }
    const unsent = splitCodingAttachments(files).unsent;
    if (unsent.length) this.emit({ type: 'notice', data: { level: 'warning', message: unsentFilesNotice(unsent, agentName(this.params.provider)) } });
    const request = deliveryRequestOf(options);
    // The user (or a reflection chat) is speaking: whatever chain of
    // session-to-session messages reached this chat before is over.
    if (request?.from !== 'session') resetSessionMessageHops(this.id);
    if (request && this.active && !this.live?.idle) return this.deliver(content, request, files);
    if (request?.from === 'reflection') {
      return this.startMessage(content, undefined, { delivered: { from: 'reflection' }, note: REFLECTION_NOTE, files });
    }
    if (request?.from === 'session' && request.fromSessionId) {
      return this.startMessage(content, undefined, {
        delivered: { from: 'session', fromSessionId: request.fromSessionId, hops: request.hops },
        note: sessionMessageNote(request.fromSessionId), files,
      });
    }
    return this.startMessage(content, undefined, files ? { files } : {});
  }

  /** What the CLI is sent for a message: where it came from, its text, and the files it could not be sent. */
  private agentText(content: string, extras: RunExtras): string {
    const unsent = splitCodingAttachments(extras.files).unsent;
    return [extras.note, extras.sent ?? content, unsent.length ? unsentFilesNote(unsent, agentName(this.params.provider)) : undefined]
      .filter((line) => line).join('\n');
  }

  override acceptsWhileBusy(): boolean { return true; }
  override queuedMessages(): QueuedMessage[] { return this.deliveries.list(); }

  override cancelQueued(id: string): boolean {
    const item = this.deliveries.get(id);
    // Claude Code already holds what it was given; Codex's runner holds a queued message until the turn ends.
    if (!item || item.cancellable === false) return false;
    this.live?.input.cancel(id);
    return this.deliveries.remove(id, 'cancelled');
  }

  /** The goal as the CLI holds it now, when no run is live to report changes (another client may have changed it). */
  override refreshOnOpen(): void {
    if (!this._goal || this.active || this.params.parentSessionId) return;
    const now = Date.now();
    if (now - this.lastGoalRefresh < 30_000) return;
    this.lastGoalRefresh = now;
    this.inBackground(this.syncGoal().catch((err) => console.warn(`[CodingSession ${this.id}] could not read the goal back:`, err)));
  }
  private lastGoalRefresh = 0;
  /** User goal changes in flight through a live run: Codex's echo of them is theirs, not the agent's. */
  private userGoalChanges = 0;

  override replayState(): Record<string, unknown> {
    return { status: this.status, queued: this.deliveries.list(), ...(this.params.parentSessionId ? {} : { goal: this._goal }) };
  }

  /**
   * A message for a run that is busy: steered into the running turn or
   * queued behind it, through the CLI's own mechanism (Claude Code's message
   * priority; Codex's turn/steer, or the next turn the runner starts). A
   * steer goes as written; a queued message starts a turn, so it is prepared
   * as any message is (skills, the TODO digest).
   */
  private async deliver(content: string, request: DeliveryRequest, files?: SessionAttachment[]): Promise<void> {
    const claude = this.params.provider === 'claude-code';
    const item = this.deliveries.add(content, request.mode, {
      from: request.from, fromSessionId: request.fromSessionId, hops: request.hops, cancellable: !claude, files,
    });
    const text = this.agentText(content, {
      files,
      note: request.from === 'reflection' ? REFLECTION_NOTE
        : request.from === 'session' && request.fromSessionId ? sessionMessageNote(request.fromSessionId) : undefined,
    });
    const prompt = request.mode === 'steer' ? text : (await this.prepareInput(text)).prompt;
    const images = splitCodingAttachments(files).images;
    // Not ahead of the run's own prompt: a run still starting (the
    // repository-skill review, preparing its input) pushes that first.
    await this.live?.ready;
    if (!this.deliveries.get(item.id)) return;
    const live = this.live;
    // The turn ended while it was being prepared (a live run between turns):
    // it starts the next turn now, as any message sent then does.
    if (live?.idle && this.active) {
      this.deliveries.take(item.id);
      return this.startMessage(content, prompt, { delivered: deliveredMessage(item, 'queue'), files });
    }
    if (live && live.input.push(prompt, { priority: request.mode === 'steer' ? 'next' : 'later', id: item.id, images })) return;
    // The run closed its input just now: the message starts the next run.
    this.deliveries.setMode(item.id, 'queue');
    if (!this.active) this.drainQueue();
  }

  /**
   * After a run: the oldest message still waiting starts the next one. A
   * Stop already handed back what was queued before it (interrupt); what was
   * sent after it goes out.
   */
  private drainQueue(): void {
    if (this.closed || this.active) return;
    // Taken by id: `list()` leaves the files out.
    const waiting = this.deliveries.nextQueued() ?? this.deliveries.list()[0];
    const item: PendingDelivery | undefined = waiting && this.deliveries.take(waiting.id);
    if (!item) return;
    try {
      void this.startMessage(item.content, undefined, {
        delivered: deliveredMessage(item, 'queue'),
        ...(item.files?.length ? { files: item.files } : {}),
        ...(item.from === 'reflection' ? { note: REFLECTION_NOTE } : {}),
        ...(item.from === 'session' && item.fromSessionId ? { note: sessionMessageNote(item.fromSessionId) } : {}),
      })
        .catch((err) => console.warn(`[CodingSession ${this.id}] queued message failed:`, err));
    } catch (err) {
      console.warn(`[CodingSession ${this.id}] queued message failed:`, err);
    }
  }

  private startMessage(content: string, preparedPrompt?: string, extras: RunExtras = {}): Promise<void> {
    if (this.closed) throw new SessionConflictError('This session is closed.');
    if (!content.trim() && !extras.goal && !extras.files?.length) throw new Error('A task prompt is required.');
    const images = splitCodingAttachments(extras.files).images;
    if (this.live?.idle && this.active) {
      // Between turns of a run still doing background work: the message goes
      // to the same run. If the run closed its input just now, start afresh
      // once it has wound down.
      const live = this.live;
      const active = this.active;
      this.live.idle = false;
      return inactiveConnectionError(this.params.connectionId).then((inactive) => {
        if (!inactive) return preparedPrompt !== undefined ? { prompt: preparedPrompt } : this.prepareInput(this.agentText(content, extras));
        live.idle = true;
        this.addMessage('user', content, extras.delivered, extras.files);
        this.emit({ type: 'error', data: { message: inactive.message } });
        throw inactive;
      }).then(({ prompt }) => {
        if (!live.input.push(prompt, { images })) return active.then(() => this.startMessage(content, prompt, extras));
        live.background = [];
        this.error = undefined;
        this.noteTurnStart(content);
        this.addMessage('user', content, extras.delivered, extras.files);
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
    // A new turn lifts the stop that cancelled the children of the last one.
    this.stopRequested = false;
    this.runRefused = false;
    this.touch('running');
    this.error = undefined;
    if (sharing.length) {
      this.emit({ type: 'notice', data: { level: 'info', message:
        `Also working in ${directory}: ${sharing.join(', ')}. Edits from both land in the same checkout.` } });
    }
    this.noteTurnStart(content);
    this.active = this.runTurn(content, preparedPrompt, extras).finally(() => {
      activeDirectories.delete(this.id);
      this.active = undefined;
      this.controller = undefined;
      // Once the chat is free again, so a reply sent meanwhile is not refused.
      // The queue moves on after the goal's bookkeeping: a write it makes from
      // a short-lived app-server is refused while a new run holds the thread.
      this.inBackground(this.goalAfterRun().finally(() => {
        // An agent that has just refused a run (quota, sign-in) is not sent the queue behind it: each message
        // would be one more request against the same refusal. They are handed back as not sent.
        if (this.status === 'error' && !resumesQueueAfterFailure(this.params.provider)) this.deliveries.clear('failed');
        else this.drainQueue();
      }));
    });
    return this.active;
  }

  private inBackground(work: Promise<unknown>): void {
    const settled: Promise<void> = work.then(() => {}, () => {}).finally(() => { this.background.delete(settled); });
    this.background.add(settled);
  }

  /** A turn starts with `content`: what the goal's bookkeeping needs of it. */
  private noteTurnStart(content: string): void {
    if (isGoalCommand(content)) this.goalCommandSent = true;
    this.turnReminder = this.nextRunIsReminder;
    this.nextRunIsReminder = false;
    this.turnToolCalls = 0;
    // A new turn lifts the hold a stop put on the goal's continuations.
    if (this._goal?.stoppedAt) void this.applyGoal(withoutStop(this._goal), 'system', { quiet: true });
  }

  private skillOptions(): SkillContextOptions {
    return {
      visibleTo: { projectId: this.params.projectId, taskId: this.params.taskId },
      workingDirectory: this.params.projectDirectory, sessionId: this.id,
      repoSkills: { excludeKinds: nativeRepoSkillKinds(this.params.provider, this.params.access) },
      notice: (message) => this.emit({ type: 'executor_notice', data: { kind: 'skill_applied', message } }),
    };
  }

  /**
   * What the agent is sent for `content`: the message, the skills that apply
   * to it, and what its TODO list holds now. The digest goes with every
   * input (never into the system prompt), so a run resumed after a restart or
   * a compaction reads the list as it is.
   */
  private prepareInput(content: string): Promise<{ prompt: string; todo?: TodoRun }> {
    const next = this.preparing.then(() => this.prepareOne(content));
    this.preparing = next.catch(() => {});
    return next;
  }

  private async prepareOne(content: string): Promise<{ prompt: string; todo?: TodoRun }> {
    // A /goal command goes as written: anything appended would become part of the goal.
    if (isGoalCommand(content)) {
      await this.skills.bind(this.skillOptions());
      const todo = await this.todoRun();
      return { prompt: content.trim(), ...(todo ? { todo } : {}) };
    }
    const { delta } = await this.skills.prepareTurn(content, this.skillOptions());
    const todo = await this.todoRun();
    const prompt = delta ? `${content}\n\n<knowledge-skills>\n${delta}\n</knowledge-skills>` : content;
    return { prompt: withTodoDigest(prompt, await todoDigestFor(todo)), ...(todo ? { todo } : {}) };
  }

  /**
   * Who this session is for the TODO. A binding (written before a delegate
   * starts, and kept) confines it to its caller's list; without one it owns
   * its own list, unless it was delegated (`params.todoDelegate`, stored with
   * the session and so still true after a restart), when it may write nothing.
   */
  todoRun(): Promise<TodoRun | undefined> {
    return codingTodoRun(this.id, agentName(this.params.provider), this.params.todoDelegate === true,
      this.params.parentSessionId, { projectId: this.params.projectId, taskId: this.params.taskId });
  }

  private async runTurn(content: string, preparedPrompt?: string, extras: RunExtras = {}): Promise<void> {
    const signal = this.controller!.signal;
    const input = new CodingInput();
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    this.live = { input, idle: false, background: [], ready };
    const firstRun = !this.messages.some((m) => m.role === 'user');
    // A run started for a goal has no message of its own: Codex pursues the goal.
    if (!extras.goal) this.addMessage('user', content, extras.delivered, extras.files);
    this.emitStatus('running');
    this.emit({ type: 'progress', data: { message: `Starting ${this.params.provider}` } });
    if (firstRun && this.params.provider === 'claude-code' && this.params.access !== 'workspace-write') {
      this.emit({ type: 'notice', data: { level: 'info', message:
        `Read-only: Claude Code has ${CLAUDE_READ_ONLY_TOOLS.join(', ')} only, and no shell, so it cannot run commands.` } });
    }
    try {
      await this.persist();
      const inactive = await inactiveConnectionError(this.params.connectionId);
      if (inactive) throw inactive;
      // A session the user started puts the repository's unreviewed skills to
      // them first. One started by an agent never asks: a delegate's questions
      // are answered automatically, which would decide for the user.
      if (!this.params.parentSessionId) {
        await this.repoSkillReview.review(this.params.projectDirectory, (prompt, options) => this.askQuestion(prompt, options, signal),
          (message, level = 'info') => this.emit({ type: 'notice', data: { level, message } }), `coding:${this.id}`);
        if (signal.aborted) throw new Error('Stopped.');
      }
      // A message handed over by a live run that had just closed comes prepared;
      // who the run is for the TODO is read again either way.
      if (extras.goal) await this.skills.bind(this.skillOptions());
      const prepared = extras.goal ? { prompt: '', todo: await this.todoRun() }
        : preparedPrompt !== undefined ? { prompt: preparedPrompt, todo: await this.todoRun() }
          : await this.prepareInput(this.agentText(content, extras));
      const prompt = prepared.prompt;
      const images = splitCodingAttachments(extras.files).images;
      if (!extras.goal) input.push(prompt, { images });
      markReady();
      const skipReason = this.params.provider === 'codex'
        ? await codexSkipGitCheckReason(this.params.projectDirectory, this.params.skipGitRepoCheck) : undefined;
      if (skipReason) this.emit({ type: 'notice', data: { level: 'info', message:
        `Codex is using --skip-git-repo-check because ${skipReason}.` } });
      await this.runner({ ...this.params, ...(this.params.provider === 'codex' ? { skipGitRepoCheck: !!skipReason } : {}),
        sessionId: this.id, prompt, providerSessionId: this.providerSessionId, input, ...(extras.goal ? { goal: extras.goal } : {}),
        ...this.goalToolsForRun(),
        ...(images.length ? { images } : {}),
        ...(prepared.todo ? { todo: prepared.todo } : {}),
        ...(this.idleEndMs ? { idleEndMs: this.idleEndMs } : {}) },
        (event) => this.receive(event), (tool, input, options) => this.permissionFor(tool, input, signal, options?.gate), signal,
        Object.assign(
          (prompt: string, options: HumanInputOption[]) => this.askQuestion(prompt, options, signal),
          { choose: (prompt: string, options: HumanInputOption[]) => this.requestChoices(signal, prompt, options) },
        ) satisfies AskQuestionWithChoices);
      this.touch(signal.aborted ? 'interrupted' : 'completed');
    } catch (error) {
      this.touch(signal.aborted ? 'interrupted' : 'error');
      this.error = error instanceof Error ? error.message : String(error);
      this.runRefused = error instanceof AgentRefusal;
      if (!signal.aborted) this.emit({ type: 'error', data: { message: this.error } });
    } finally {
      markReady();
      input.close();
      this.live = undefined;
      // What the run took through the knowledge bridge, it gives back.
      releaseSessionHardware(this.id);
      if (this.checkpoint) clearTimeout(this.checkpoint);
      this.checkpoint = undefined;
      const status = this.status;
      this.question.cancel();
      this.touch(status);
      this.emit({ type: 'human_input_received', data: {} });
      this.emit({ type: 'done', data: { status: this.status } });
      await this.persist();
    }
  }

  setScope(scope: { projectId: string; taskId: string }): void {
    this.params.projectId = scope.projectId;
    this.params.taskId = scope.taskId;
  }

  /**
   * Work in `directory` from the next run on; the caller stores it with the
   * session (agent_config.projectDirectory). Refused while a run is live, since
   * its CLI works where it started, and for a Claude Code chat that already
   * has a conversation: Claude Code keeps a conversation's transcript under
   * the directory it started in (claudeTranscriptPath), so a resume from
   * another one would not find it.
   */
  setWorkingDirectory(directory: string): void {
    if (directory === this.params.projectDirectory) return;
    if (this.closed) throw new SessionConflictError('This session is closed.');
    if (this.active || this.live) throw new SessionConflictError('This chat is running: stop it, or wait for its run to end, then change its directory.');
    if (this.params.provider === 'claude-code' && this.providerSessionId) {
      throw new SessionConflictError(`Claude Code keeps this conversation in ${this.params.projectDirectory}: start a new chat in ${directory} instead.`);
    }
    this.params.projectDirectory = directory;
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

  private addMessage(role: 'user' | 'assistant', content: string, delivered?: Record<string, unknown>, files?: SessionAttachment[]): void {
    // The transcript shows what the user attached, all of it: clients settle their own echo of a message by its counts.
    const images = files?.filter((f) => f.mimeType.startsWith('image/')) ?? [];
    const audio = files?.filter((f) => f.mimeType.startsWith('audio/')) ?? [];
    const message: SessionMessage = {
      role, content, timestamp: new Date().toISOString(),
      ...(images.length ? { images } : {}), ...(audio.length ? { audio } : {}),
    };
    this.messages.push(message);
    this.emit({ type: role === 'user' ? 'message_user' : 'message_assistant', data: { ...message, ...deliveryMarks(delivered) } });
  }

  private receive(event: SessionEvent): void {
    const data = event.data as Record<string, unknown>;
    if (event.type === 'provider_session') {
      if (typeof data.id !== 'string' || this.providerSessionId === data.id) return;
      this.providerSessionId = data.id;
    } else if (event.type === 'message_user') {
      this.addMessage('user', String(data.content ?? ''));
    } else if (event.type === 'message_assistant') {
      this.addMessage('assistant', String(data.content ?? ''));
      if (String(data.content ?? '').trim()) void this.maybeAutoTitle();
    } else if (event.type === 'coding_result') {
      if (typeof data.text === 'string' && data.text && this.messages.at(-1)?.content !== data.text) this.addMessage('assistant', data.text);
      if (typeof data.text === 'string' && data.text.trim()) void this.maybeAutoTitle();
      if (typeof data.transcriptPath === 'string') this.claudeTranscript = data.transcriptPath;
    } else if (event.type === 'coding_stop_feedback') {
      // A stop check sent the agent back to work: for a goal, why it is not met yet.
      if (typeof data.transcriptPath === 'string') this.claudeTranscript = data.transcriptPath;
      const text = String(data.text ?? '').trim();
      const reason = goalCheckReason(text, this._goal?.text);
      this.emit({ type: 'notice', data: { level: 'info', message: reason ? `Goal not met yet: ${reason}` : `A stop hook sent Claude Code back to work: ${text}` } });
      // A goal the user set by typing /goal, or replaced: take it up now rather than when the run ends.
      if (!reason) this.inBackground(this.syncGoal().catch((err) => console.warn(`[CodingSession ${this.id}] could not read the goal back:`, err)));
    } else if (event.type === 'coding_delivered') {
      // The CLI took messages sent while it was busy: into the running turn
      // (steer) or as the turn it starts now (queue).
      const mode = data.mode === 'steer' ? 'steer' : 'queue';
      for (const id of Array.isArray(data.ids) ? data.ids.map(String) : []) {
        const item = this.deliveries.take(id);
        if (!item) continue;
        if (mode === 'queue') this.noteTurnStart(item.content);
        this.addMessage('user', item.content, deliveredMessage(item, mode), item.files);
      }
    } else if (event.type === 'coding_undelivered') {
      // Still waiting when the run ended: sent as the next run's message, or handed back after a stop.
      for (const id of Array.isArray(data.ids) ? data.ids.map(String) : []) this.deliveries.setMode(id, 'queue');
    } else if (event.type === 'coding_goal') {
      // Codex changed its thread goal (complete, blocked, a budget hit) or confirmed ours: shown as it is now.
      void this.applyGoal(codexGoalFromThread(this._goal, data.goal as CodexThreadGoal | null), this.userGoalChanges > 0 ? 'user' : 'agent');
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
      // The run stays open for its background work; the goal's verdict is in already.
      this.inBackground(this.syncGoal().catch((err) => console.warn(`[CodingSession ${this.id}] could not read the goal back:`, err)));
    } else if (event.type === 'coding_turn_start') {
      // A finished background task woke the agent (a message the user sent
      // has already done this).
      if (this.live?.idle) {
        this.live.idle = false;
        this.live.background = [];
        this.touch('running');
      }
    } else {
      if (event.type === 'tool_call') this.turnToolCalls += 1;
      this.emit(event);
    }
    this.touch();
    this.emitStatus();
    if (!this.checkpoint) this.scheduleCheckpoint(CHECKPOINT_MS);
  }

  private scheduleCheckpoint(delay: number): void {
    this.checkpoint = setTimeout(() => {
      this.checkpoint = undefined;
      void this.persist().then(() => {
        if (this.checkpointFailures > 0) {
          this.emit({ type: 'notice', data: { level: 'info', ephemeral: true, message: 'Saving this session works again.' } });
        }
        this.checkpointFailures = 0;
      }, (error) => {
        this.checkpointFailures += 1;
        if (this.checkpointFailures >= CHECKPOINT_FAILURES_BEFORE_STOP) {
          this.checkpointFailures = 0;
          this.error = `Could not save the coding task: ${String(error)}`;
          this.interrupt();
          return;
        }
        console.warn(`[CodingSession ${this.id}] save failed (${this.checkpointFailures} in a row), retrying:`, error);
        if (this.checkpointFailures === 1) {
          this.emit({ type: 'notice', data: { level: 'warning', ephemeral: true,
            message: `Could not save this session (${error instanceof Error ? error.message : String(error)}). Retrying; the run stops if saving keeps failing.` } });
        }
        if (!this.checkpoint && !this.closed) this.scheduleCheckpoint(CHECKPOINT_MS * 2 ** this.checkpointFailures);
      });
    }, delay);
  }

  /**
   * Announce the status, only when it changed: sent after every event, it
   * would fill a long run's stored log with identical status events.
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
  private requestInput(signal: AbortSignal, build: (id: string) => { prompt: string; options: HumanInputOption[] }, answer?: InputAnswer): Promise<string | null> {
    const request = this.permissionQueue.then(() => {
      if (signal.aborted) return null;
      const { prompt, options } = build(randomUUID());
      return this.question.ask(prompt, options, signal, answer);
    });
    this.permissionQueue = request;
    return request;
  }

  /** `requestInput` for a question that takes several options: the chosen names, or null when dismissed. */
  private requestChoices(signal: AbortSignal, prompt: string, options: HumanInputOption[]): Promise<string[] | null> {
    const request = this.permissionQueue.then(() => (signal.aborted ? null : this.question.askMany(prompt, options, signal)));
    this.permissionQueue = request;
    return request;
  }

  /**
   * An agent's permission request: one the runner names as a native call
   * (`gate`) passes the user's permission packs and decision review, and
   * reaches the user only when they hold it; any other asks the user.
   */
  private permissionFor(tool: string, input: Record<string, unknown>, signal: AbortSignal, gate?: ToolInvocation): Promise<boolean> {
    return gate ? this.gatedPermission(gate, signal) : this.askPermission(tool, input, signal);
  }

  private async gatedPermission(call: ToolInvocation, signal: AbortSignal): Promise<boolean> {
    // A call the packs or the review hold is shown as this session's question, as for a persona run.
    const release = this.holdNativeApprovals();
    try {
      return (await nativePermissions.authorize(call, this.nativeGateSession(), signal)).allowed;
    } catch {
      return false;
    } finally { release(); }
  }

  private async askPermission(tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<boolean> {
    const chosen = await this.requestInput(signal, (id) => ({
      prompt: `${tool}\n${JSON.stringify(input, null, 2)}`,
      options: [{ name: `allow:${id}`, label: 'Allow once' }, { name: `deny:${id}`, label: 'Deny' }],
    }));
    return chosen !== null && chosen.startsWith('allow:');
  }

  private askQuestion(prompt: string, options: HumanInputOption[], signal: AbortSignal): Promise<string | null> {
    return this.requestInput(signal, () => ({ prompt, options }), (option, params) => {
      if (!options.find((o) => o.name === option)?.requiredParams?.some((p) => p.name === 'answer')) return option;
      return typeof params?.answer === 'string' && params.answer.trim() ? params.answer : undefined;
    });
  }

  /**
   * Nobody is watching this session: end a run that is only waiting on
   * watchers, with no wakeup scheduled, after `ms` of nothing happening, so
   * whoever is waiting for the run to finish is not kept waiting for ever.
   */
  endIdleRunsAfter(ms: number): void { this.idleEndMs = ms; }

  getPendingInput(): SessionEvent | undefined { return this.question.event; }

  provideInput(option: string, params?: Record<string, unknown>): boolean {
    return this.question.provide(option, params);
  }

  provideChoices(options: string[]): boolean {
    return this.question.provideMany(options);
  }

  interrupt(): void {
    this.stopRequested = true;
    // What is still waiting goes back to the user: stopping is taking control.
    for (const item of this.deliveries.list()) this.live?.input.cancel(item.id);
    this.deliveries.clear('stopped');
    // Stopped mid-turn: no continuation until its next turn starts.
    if (this.active && isGoalDriven(this.params.provider) && this._goal?.state === 'on' && !this._goal.stoppedAt) {
      void this.applyGoal({ ...this._goal, stoppedAt: new Date().toISOString() }, 'system');
    }
    this.live?.input.close();
    this.controller?.abort();
    for (const listener of [...this.interruptListeners]) {
      try { listener(); } catch { /* one listener's failure must not stop the others */ }
    }
  }

  private readonly interruptListeners = new Set<() => void>();
  /** A stop reached this turn: a child whose start is still in flight must not outlive it. */
  private stopRequested = false;

  /**
   * Called when this session is stopped: the coding agents it started with
   * coding_agent_start stop with it, as a chat's delegates stop with its turn.
   */
  onInterrupt(listener: () => void): () => void {
    this.interruptListeners.add(listener);
    // The stop may already have walked the listeners while this child was
    // still starting; then nothing would ever stop it.
    if (this.stopRequested) {
      try { listener(); } catch { /* best-effort */ }
    }
    return () => { this.interruptListeners.delete(listener); };
  }

  /** A coding agent this session started, shown as a box in its transcript. */
  relaySubagent(event: SubagentEvent): void {
    this.emit({ type: `subagent_${event.kind}`, data: event as unknown as Record<string, unknown> });
  }

  /**
   * The gate for the native tools a persona run uses on this session's behalf
   * (persona_start). Claude Code's and Codex's own permission systems never see
   * those calls, so they pass the same packs and decision review as a native
   * chat's; without a gate every call is allowed.
   */
  nativeToolGate(): ToolPermissionGate {
    return (call, tool, signal) => nativePermissions.authorize({ ...call, description: tool.description }, this.nativeGateSession(), signal);
  }

  private nativeGateSession() {
    return {
      id: this.id, title: this.params.title ?? untitledCodingChat(this.params.provider),
      userMessages: () => this.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : '')),
      notice: (message: string) => this.emit({ type: 'executor_notice', data: { kind: 'permissions', message } }),
    };
  }

  /** Persona runs working for this session: their approvals are shown here, and the session is not unloaded under them. */
  private nativeApprovalHolds = 0;
  private stopNativeApprovals?: () => void;

  /**
   * Show this session's pending native tool approvals as its own question
   * ("Allow once" / "Deny") until the returned release is called. Clients other
   * than the desktop and phone approval cards answer them as session input.
   */
  holdNativeApprovals(): () => void {
    if (this.nativeApprovalHolds++ === 0) this.stopNativeApprovals = this.mirrorNativeApprovals();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.nativeApprovalHolds === 0) { this.stopNativeApprovals?.(); this.stopNativeApprovals = undefined; }
    };
  }

  private mirrorNativeApprovals(): () => void {
    let shown: string | undefined;
    let open: AbortController | undefined;
    const sync = (snapshot = nativePermissions.snapshot()) => {
      const row = snapshot.pending.find((item) => item.sessionId === this.id);
      if (row?.id === shown) return;
      // Decided elsewhere (an approval card) or replaced: take the old question back.
      open?.abort();
      open = undefined;
      shown = row?.id;
      if (!row) return;
      const mine = new AbortController();
      open = mine;
      let before: SessionStatus = this.status;
      void this.requestInput(mine.signal, () => {
        before = this.status;
        return {
          // A long argument (a file body) is shown cut: the whole of it is in the row for the cards.
          prompt: `${row.tool.name}\n${row.reason}\n${JSON.stringify(row.tool.shown ?? row.tool.arguments, null, 2)}`
            + (row.scores ? `\nRisk scores: ${JSON.stringify(row.scores)}\nThresholds: ${JSON.stringify(row.thresholds)}` : ''),
          options: [{ name: `permission:allow:${row.id}`, label: 'Allow once' }, { name: `permission:deny:${row.id}`, label: 'Deny' }],
        };
      }).then((chosen) => {
        // Answering marks the session running, which only a turn's end would undo: between turns it goes back to what it was.
        if (this.status === 'running' && before !== 'running' && before !== 'waiting-input' && (this.live ? this.live.idle : !this.active)) {
          this.touch(before);
          this.emitStatus(before);
        }
        if (chosen !== null) nativePermissions.decide(row.id, chosen.startsWith('permission:allow:'));
        // A question taken back (the turn ended, the run was cancelled) is a
        // refusal: leaving the row pending would strand the call, its run and
        // this session's approval hold for ever.
        else nativePermissions.decide(row.id, false);
      });
    };
    const unsubscribe = nativePermissions.subscribe(sync);
    sync();
    return () => { unsubscribe(); open?.abort(); };
  }

  // ---- goal (coding-goal.ts) -------------------------------------------------

  get goal(): ChatGoal | null {
    return this._goal;
  }

  /**
   * Set, change or clear (state `off`) the goal, through the CLI's own
   * mechanism. Claude Code takes `/goal <text>` and `/goal clear` as
   * messages, so a chat in the middle of a turn refuses them
   * (SessionConflictError). Codex's goal is set on its thread, and a goal
   * turned on in an idle chat starts work at once, as `/goal` does in
   * Claude Code. A Mistral Agents chat's goal is kept here (setKeptGoal).
   */
  async setGoal(change: GoalChange, by: 'user' | 'system' = 'user'): Promise<ChatGoal | null> {
    if (this.params.parentSessionId) throw new Error('Only a top-level chat can have a goal.');
    if (!codingAgentHasGoal(this.params.provider)) throw new SessionConflictError(`${agentName(this.params.provider)} chats have no goal.`);
    if (this.params.provider === 'mistral-agents') return this.setKeptGoal(change, by);
    this.goalRevision += 1;
    return this.params.provider === 'claude-code' ? this.setClaudeGoal(change, by) : this.setCodexGoal(change, by);
  }

  /**
   * The goal the server keeps for an agent with none we can reach (Mistral
   * Agents). Turned on in an idle chat it starts a run; in a busy one the
   * running turn ends first, and the driver then starts a run on it.
   */
  private async setKeptGoal(change: GoalChange, by: 'user' | 'system'): Promise<ChatGoal | null> {
    if (this.closed) throw new SessionConflictError('This session is closed.');
    const next = changeGoal(this._goal, change);
    const saved = this.applyGoal(next, by);
    if (next?.state === 'on' && !this.active) this.startDetached(goalCommand(next.text), { sent: vibeGoalMessage(next, false) });
    await saved;
    return next;
  }

  /**
   * The tools a run ends the kept goal with, when it is on as the run starts.
   * A report on a goal the user has since changed, paused or cleared is
   * refused: the agent is told what holds now.
   */
  private goalToolsForRun(): Pick<CodingRun, 'goalTools'> {
    if (this.params.provider !== 'mistral-agents' || this.params.parentSessionId || this._goal?.state !== 'on') return {};
    let told = this._goal.text;
    return { goalTools: goalTools(async (state, outcome) => {
      const goal = this._goal;
      if (goal?.state !== 'on') throw new Error(`The goal is no longer on (it is ${goal ? goal.state : 'cleared'}), so there is nothing to report.`);
      if (goal.text !== told) {
        told = goal.text;
        throw new Error(`The user changed the goal while you worked. It is now: "${goal.text}". Work toward that, and report on it once it holds.`);
      }
      const ended = changeGoal(goal, { state, outcome });
      await this.applyGoal(ended, 'agent');
      return ended;
    }) };
  }

  private async setClaudeGoal(change: GoalChange, by: 'user' | 'system'): Promise<ChatGoal | null> {
    if (change.state === 'off') {
      if (!this._goal) return null;
      this.startDetached(CLAUDE_GOAL_CLEAR);
      await this.applyGoal(null, by);
      return null;
    }
    if (change.state !== 'on') {
      throw new Error("Claude Code's /goal is only set or cleared: the CLI ends it itself once a check of its condition passes.");
    }
    const next: ChatGoal = { ...changeGoal(this._goal, { state: 'on', text: change.text })!, agent: 'claude-code' };
    this.startDetached(goalCommand(next.text));
    await this.applyGoal(next, by);
    return next;
  }

  /**
   * Codex's goal is its thread goal. While a run is live the change goes
   * through the app-server that owns the thread (another process is refused
   * while one writes); with none live, a goal turned on starts a run that
   * loads the thread and sets it, and the app-server starts the work itself;
   * any other change is made on the unloaded thread by a short-lived
   * app-server.
   */
  private async setCodexGoal(change: GoalChange, by: 'user' | 'system'): Promise<ChatGoal | null> {
    const thread = this.providerSessionId;
    const live = this.live?.input.codex;
    if (change.state === 'off') {
      if (this._goal) {
        if (live) {
          this.userGoalChanges += 1;
          try { await live.goal('thread/goal/clear', { origin: 'user' }); } finally { this.userGoalChanges -= 1; }
        }
        else if (thread) await codexGoalRequest('thread/goal/clear', { threadId: thread, origin: 'user' });
      }
      await this.applyGoal(null, by);
      return null;
    }
    const status = CODEX_GOAL_STATUS[change.state];
    if (!status) throw new Error('A Codex goal has no aborted state: pause it or clear it.');
    const next: ChatGoal = { ...changeGoal(this._goal, change)!, agent: 'codex' };
    const objective = next.text !== this._goal?.text || !this._goal ? next.text : undefined;
    if (live) {
      this.userGoalChanges += 1;
      let goal;
      try {
        ({ goal } = await live.goal('thread/goal/set', { origin: 'user', status, ...(objective ? { objective } : {}) }));
      } finally {
        this.userGoalChanges -= 1;
      }
      const applied = codexGoalFromThread(next, goal);
      await this.applyGoal(applied, by);
      return applied;
    }
    if (status === 'active') {
      // Nothing is running: a run loads the thread (opens one, in a new chat)
      // and sets the goal there, and Codex starts on it.
      if (this.active || !this.startGoalRun({ status: 'active', ...(objective ? { objective } : {}) }, false)) {
        throw new SessionConflictError('Codex is finishing a run: try again in a moment.');
      }
      await this.applyGoal(next, by);
      return next;
    }
    if (!thread) throw new Error('This Codex chat has no thread yet: start a goal with its text.');
    const { goal } = await codexGoalRequest('thread/goal/set', { threadId: thread, origin: 'user', status, ...(objective ? { objective } : {}) });
    const applied = codexGoalFromThread(next, goal);
    await this.applyGoal(applied, by);
    return applied;
  }

  /**
   * Read the goal back from the CLI's own record. A reading the user's own
   * change overtook (`goalRevision`) is dropped: it predates that change.
   */
  private async syncGoal(): Promise<void> {
    if (this.params.parentSessionId || !hasCliGoal(this.params.provider) || (!this._goal && !this.goalCommandSent) || !this.providerSessionId) return;
    this.goalCommandSent = false;
    const revision = this.goalRevision;
    if (this.params.provider === 'claude-code') {
      const status = await readClaudeGoalStatus(this.claudeTranscript ?? claudeTranscriptPath(this.params.projectDirectory, this.providerSessionId));
      if (status !== 'unknown' && revision === this.goalRevision) await this.applyGoal(claudeGoalFromStatus(this._goal, status), 'agent');
      return;
    }
    const live = this.live?.input.codex;
    const { goal } = live ? await live.goal('thread/goal/get', {}) : await codexGoalRequest('thread/goal/get', { threadId: this.providerSessionId });
    if (revision === this.goalRevision) await this.applyGoal(codexGoalFromThread(this._goal, goal), 'agent');
  }

  /**
   * After a run: read the goal back, and for Codex run the loop guards
   * (chat-goal.ts afterTurn) and let the driver decide whether to start the
   * goal again. A run with the goal active ends only when the app-server
   * started no turn of its own after the last. A goal the server keeps
   * (Mistral Agents) gets the same guards, and a run the agent refused pauses
   * it at once: each retry would be one more request against the refusal.
   * Claude Code needs none of it: its own check keeps it working.
   */
  private async goalAfterRun(): Promise<void> {
    const turn = { reminder: this.turnReminder, failed: this.status === 'error', toolCalls: this.turnToolCalls, error: this.error };
    const stopped = this.status === 'interrupted';
    const refused = this.runRefused;
    try {
      await this.syncGoal();
      const goal = this._goal;
      if (isGoalDriven(this.params.provider) && goal?.state === 'on' && !stopped) {
        const next = refused ? changeGoal(goal, { state: 'paused', outcome: `${turn.error ?? 'The agent refused the run.'} Set the goal on again to continue.` })! : afterTurn(goal, turn);
        if (next !== goal) {
          if (this.params.provider === 'codex' && next.state === 'paused' && this.providerSessionId) {
            await codexGoalRequest('thread/goal/set', { threadId: this.providerSessionId, origin: 'user', status: 'paused' });
          }
          await this.applyGoal(next, 'system', { quiet: next.state === goal.state });
        }
      }
    } catch (err) {
      console.warn(`[CodingSession ${this.id}] could not read the goal back:`, err);
    }
    if (isGoalDriven(this.params.provider)) this.onGoalIdle?.(this);
  }

  /**
   * Have the agent carry on with its goal (the GoalDriver, after a run ended with
   * the goal still active, or after a restart). False when it is not the moment.
   */
  async remindGoal(): Promise<boolean> {
    if (!isGoalDriven(this.params.provider) || this._goal?.state !== 'on' || this._goal.stoppedAt || this.active || !this.isQuiescent()) return false;
    // Codex may have completed or blocked it since.
    await this.syncGoal();
    const goal = this._goal;
    if (goal?.state !== 'on' || this.active || !this.isQuiescent()) return false;
    if (this.params.provider === 'mistral-agents') {
      this.nextRunIsReminder = true;
      try {
        this.startDetached(goalReminder(goal), { sent: vibeGoalMessage(goal, true) });
      } catch (err) {
        this.nextRunIsReminder = false;
        console.warn(`[CodingSession ${this.id}] goal run not started:`, err);
        return false;
      }
    } else if (!this.startGoalRun({ status: 'active' }, true)) return false;
    await this.applyGoal({ ...goal, reminders: goal.reminders + 1 }, 'system', { quiet: true });
    return true;
  }

  /** Start a Codex run whose work is the thread goal. */
  private startGoalRun(goal: { status: 'active'; objective?: string }, reminder: boolean): boolean {
    this.nextRunIsReminder = reminder;
    try {
      void this.startMessage('', undefined, { goal }).catch((err) => console.warn(`[CodingSession ${this.id}] goal run failed:`, err));
      return true;
    } catch (err) {
      this.nextRunIsReminder = false;
      console.warn(`[CodingSession ${this.id}] goal run not started:`, err);
      return false;
    }
  }

  /** Send a message without waiting for its turn; a busy chat refuses it at once (SessionConflictError). */
  private startDetached(content: string, extras: RunExtras = {}): void {
    try {
      void this.startMessage(content, undefined, extras).catch((err) => console.warn(`[CodingSession ${this.id}] "${content.slice(0, 40)}" failed:`, err));
    } catch (err) {
      if (err instanceof SessionConflictError && isGoalCommand(content) && !this.closed) {
        throw new SessionConflictError(`${agentName(this.params.provider)} takes /goal between turns: wait for this turn to end, or stop the chat, then try again.`);
      }
      throw err;
    }
  }

  private async applyGoal(goal: ChatGoal | null, by: 'user' | 'agent' | 'system', options: { quiet?: boolean } = {}): Promise<void> {
    const previous = this._goal;
    if (goal === previous) return;
    this._goal = goal;
    const event = goalUpdatedEvent(previous, goal, by, options.quiet);
    if (event) this.emit(event);
    try {
      if (!this.initialized) await this.persist();
      const write = this.writes.then(() => this.history.setGoal(this.id, goal));
      this.writes = write.catch(() => {});
      await write;
    } catch (err) {
      console.warn(`[CodingSession ${this.id}] could not save the goal:`, err);
    }
  }

  isQuiescent(): boolean {
    return !this.live && !this.question.event && !this.checkpoint && this._status !== 'running' && this._status !== 'waiting-input' && this.deliveries.size === 0
      && this.nativeApprovalHolds === 0;
  }

  async flush(): Promise<void> {
    await this.persist();
    // persist() logs a failed event write and carries on; a flush must not.
    await this.journal.flush();
  }

  async shutdown(options: ShutdownOptions = {}): Promise<void> {
    // Unloading, the last save comes first: one that fails leaves the session open.
    if (options.unloading) await this.journal.flush();
    this.closed = true;
    this.interrupt();
    await this.active;
    await Promise.all(this.background);
    await this.writes;
    await this.skills.dispose().catch(() => {});
    this.sseInstrumentation.closeAll();
  }
}
