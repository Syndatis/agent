/**
 * Transcript model for a session — shared by every surface.
 *
 * A pure reducer over the server's SSE events: it turns the raw stream into an
 * ordered `Entry[]` plus the step grouping that nests a sub-workflow's or
 * subagent's work. It holds no DOM and no Node APIs, so the desktop GUI, the
 * VS Code plugin and the CLI TUI all consume the SAME model and differ only in
 * how they render it.
 *
 * The event vocabulary is split across two producers that mean the same things
 * by different names — chat sessions emit `message_assistant` / `tool_call` /
 * `tool_result` / `done`, while workflow sessions forward the core agent's raw
 * instrumentation as `agent_message` / `tool_call_requested` /
 * `tool_call_finished` / `agent_response`. Both are normalised here.
 */

import type { MessageSegment, SessionAttachment, SessionEvent, SessionSnapshot, SessionType } from './session-wire.js';
import { clipLine } from './text.js';
import type { ChatGoal } from './workspace.js';

export interface ToolCallEntry {
  id: string;
  name: string;
  /** Event emitter used only to prevent cross-agent result pairing. */
  source?: string;
  args: unknown;
  status: 'pending' | 'done' | 'error';
  result?: unknown;
  error?: unknown;
  /**
   * The replay sent a preview of the result (or of a long argument): its full
   * length, and the event to read it whole from (`GET /:id/events/:seq`).
   */
  truncated?: { length: number; seq: number };
}

/**
 * One ordered slice of an assistant turn: a reasoning block, a run of response
 * text, or a group of tool calls (referenced by id into the entry's `tools`).
 * Appended in event order so reasoning/answer text interleaves between and
 * after the tool calls it accompanied, instead of collapsing into one block
 * rendered next to all the tools.
 */
export type Segment = MessageSegment;

/**
 * The chain of group keys, root-first, an entry nests under. `[]` (or absent)
 * is the top-level transcript; `['coder']` is inside the "coder" subagent box;
 * `['coder', 'coder/primary']` is inside that subagent's "primary" role box.
 * The renderer turns these into nested collapsible boxes.
 */
export type GroupPath = string[];

export type Entry =
  | {
      kind: 'user'; id: string; ts: string; content: string; pending?: boolean; images?: SessionAttachment[]; audio?: SessionAttachment[];
      /** Sent while the session was busy: delivered when it came to rest (queue) or into the running turn (steer). */
      delivery?: DeliveryMode;
      /**
       * Who the bubble really came from: a reflection chat nudging this session
       * for the user, or another session that messaged it. Absent means the user.
       */
      from?: 'reflection' | 'session';
      /** The sending session, for a message between sessions (`from: 'session'`). */
      fromSessionId?: string;
      /** How many session-to-session sends it took to reach this one. */
      hops?: number;
    }
  | {
      kind: 'assistant';
      id: string;
      ts: string;
      source?: string;
      content: string;
      thinking: string;
      streaming: boolean;
      tools: ToolCallEntry[];
      /** Ordered reasoning/text/tool slices; empty for restored/legacy turns. */
      segments: Segment[];
      path?: GroupPath;
    }
  | {
      kind: 'transition';
      id: string;
      ts: string;
      from: string;
      to: string;
      transition: string;
      emitter?: string;
      path?: GroupPath;
    }
  | { kind: 'narration'; id: string; ts: string; content: string }
  | {
      kind: 'compaction';
      id: string;
      ts: string;
      before: number | null;
      after: number | null;
      strategy: string;
      path?: GroupPath;
    }
  | {
      kind: 'notice';
      id: string;
      ts: string;
      level: 'info' | 'warning' | 'error';
      content: string;
      path?: GroupPath;
      /**
       * A notice reporting that a run stopped — an abort, interrupt, or
       * failure. These are the ones that read as stale once the user starts
       * a new turn, so they auto-clear on the next send and carry a dismiss X.
       */
      transient?: boolean;
      /**
       * A status line rewritten in place while a run streams (a subagent
       * still generating). It marks no moment in the flow, so work after it
       * stays in the bubble above it.
       */
      live?: boolean;
      /** The text is markdown an agent wrote (a followup's handoff note): render it as a message, not as a status line. */
      markdown?: boolean;
    }
  | {
      /**
       * A subagent run the outline replay left closed: its steps are read when
       * the box is opened (`GET /:id/runs/:runId/events?from=&to=`).
       */
      kind: 'collapsed';
      id: string;
      ts: string;
      runId: string;
      personaId?: string;
      fromSeq: number;
      toSeq: number;
      path?: GroupPath;
    };

export interface HumanInputOption {
  name: string;
  label: string;
  description?: string;
  requiredParams?: Array<{ name: string; type?: string; label?: string; required?: boolean }>;
}

export interface HumanInputRequest {
  prompt: string;
  options: HumanInputOption[];
  executionId: string;
  /**
   * The question takes any number of its options (at least one), not just
   * one: clients show checkboxes and answer with every chosen name.
   */
  multiple?: boolean;
  /**
   * What is asking, when the server says: `tool-permission` is a native
   * tool call waiting for approval, which the clients' approval dialog shows
   * as well.
   */
  kind?: string;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  maxContextSize?: number | null;
  usagePercent?: number | null;
  /** The model the executor counted for, when it names one. */
  model?: string;
  /** When the count was taken: the usage's own timestamp, else the event's. */
  updatedAt?: string;
}

/**
 * How a message sent to a busy session is delivered: `queue` waits until the
 * session comes to rest and starts a turn of its own; `steer` goes into the
 * running turn, with the next tool result.
 */
export type DeliveryMode = 'queue' | 'steer';

/**
 * Who a message came from, as a person reading the transcript sees it: the
 * sending session's id, a reflection chat, or nothing at all when the user
 * wrote it. It never says "You": renderers keep that word for the user.
 */
export function senderLabel(from: 'user' | 'reflection' | 'session' | undefined, fromSessionId?: string): string | undefined {
  if (from === 'session') return fromSessionId ? `Session ${fromSessionId}` : 'Another session';
  if (from === 'reflection') return 'Reflection chat';
  return undefined;
}

/** A message the session accepted while busy and has not delivered yet. */
export interface QueuedMessage {
  id: string;
  content: string;
  mode: DeliveryMode;
  at: string;
  /** A reflection chat's nudge or another session's message, not the user's own. */
  from?: 'user' | 'reflection' | 'session';
  /** The sending session, for a message between sessions (`from: 'session'`). */
  fromSessionId?: string;
  /** How many session-to-session sends it took to reach this one. */
  hops?: number;
  /** Files attached to it (a queued message only). */
  attachments?: number;
  /** False where the CLI already holds it (Claude Code): it can no longer be taken back. */
  cancellable?: boolean;
}

export type LiveStatus =
  | 'idle'
  | 'running'
  | 'waiting-input'
  | 'completed'
  | 'interrupted'
  | 'error';

export interface ViewState {
  sessionId: string;
  sessionType: SessionType;
  iterative: boolean;
  title: string;
  status: LiveStatus;
  entries: Entry[];
  awaitingInput?: HumanInputRequest;
  /** Composer is locked between a send and the run's next resting point. */
  sending: boolean;
  /** Messages sent while the session was busy and not delivered yet, oldest first. */
  queued: QueuedMessage[];
  /**
   * The replay began at this seq (a windowed open, `/stream?window=n`): the
   * stored history before it was not sent, and `GET /:id/earlier?before=`
   * returns it. Undefined when the whole history is in.
   */
  earlierBefore?: number;
  /** The server's `replay_complete` was applied: the status is the session's own, not the replay's. */
  replayed?: boolean;
  /** The chat's goal as its latest `goal_updated` left it (null: cleared); undefined until one arrives. */
  goal?: ChatGoal | null;
  error?: string;
  currentState?: string;
  /** Emitter name of the root agent; anything else is a delegated child. */
  rootEmitter?: string;
  usage?: TokenUsage;
  workflowOutput?: string;
  fatal?: string;
  /** The banner message the user dismissed with the X; hidden until it changes. */
  bannerDismissed?: string;
  /** Keys of transcript messages already materialised, for replay dedupe. */
  seen: Set<string>;
  /**
   * Sequence ids of events already applied. The server stamps every event
   * with a monotonic `seq`; guarding on it makes the reducer idempotent, so a
   * from-#0 backlog replay (a reconnect, a second surface) is a no-op rather
   * than a duplicated, mis-ordered transcript.
   */
  appliedSeqs: Set<number>;
  /** Ids of notices the user dismissed with the X; filtered out on render. */
  dismissed: Set<string>;
  /**
   * Display label for a group key (a subagent persona, a workflow role). The
   * renderer titles each collapsible box from this, falling back to the key.
   */
  groupLabels: Record<string, string>;
  /**
   * The step currently running inside each container — a directly-run
   * sub-workflow (`subworkflow`) or a subagent persona (its id). A step's
   * reasoning, tool calls and content all nest under it, rather than transitions
   * piling into one box while the content scatters by role. Keyed by container so
   * concurrent subagents keep their own steps.
   */
  steps: Record<string, GroupPath>;
  /**
   * One record per step group, keyed by its group key. Re-entering a state folds
   * into the SAME step and adds an iteration rather than stacking a new box, so
   * a 49-source sweep is one box showing "12 of 49" instead of 49 boxes. See
   * {@link StepInfo}.
   */
  stepInfo: Record<string, StepInfo>;
  /**
   * The container key of each persona's CURRENT delegation, and how many it has
   * had. A turn may delegate to the same persona more than once; keying the box
   * by the bare persona id folded the second run into the FIRST run's box, which
   * renders at the first run's position — above everything the orchestrator has
   * said since — so a live second subagent looked like it had stopped streaming.
   * Each `subagent_started` opens a new key, so every delegation is its own box
   * in its own place. See {@link openSubagentRun}.
   */
  subagentRuns: Record<string, { key: string; count: number; open: number }>;
  /** Stable run id → transcript container, carried by every modern subagent event. */
  subagentRunKeys: Record<string, string>;
  /** Run ids whose started event has not yet been matched by a finish. */
  activeSubagentRunIds: Set<string>;
  /**
   * Per container, the workflow sources that have opened steps in it and where
   * each one's steps nest. A delegated workflow is not one emitter: a
   * ParallelSubagents state runs a worker graph per participant, and a state
   * can spawn a whole sub-workflow, each transitioning under its own `source`.
   * Keying steps by state name alone folded every worker's `work` into one box
   * with a "3" meter and interleaved their calls in it. See {@link sourcePrefix}.
   */
  workflowSources: Record<string, WorkflowSources>;
}

export interface WorkflowSources {
  /**
   * Source → the path its steps nest under. The delegated workflow itself maps
   * to the bare container (its steps sit directly in the persona box, as they
   * always have); a source that appears while a step is open gets a box of its
   * own inside that step.
   */
  boxes: Record<string, GroupPath>;
  /** The source that transitioned most recently: where an event whose source opened no step lands. */
  active?: string;
}

/**
 * A workflow state the run passed through, and how far through it is.
 *
 * A step is keyed by its state name inside its container, so every visit to that
 * state lands in one group; each visit is an `iteration` (its own sub-group, so
 * a renderer can tab or fold them). `completed`/`total` come from the engine's
 * `foreach_progress`, which is authoritative about collection size — the
 * iteration count only reflects what has been *seen* so far.
 */
export interface StepInfo {
  /** Group key, which is also this step's path segment. */
  key: string;
  /** The workflow state name. */
  state: string;
  /** How many times the state has been entered. */
  iterations: number;
  /** Elements finished, when the engine reports foreach progress. */
  completed?: number;
  /** Collection size, when known. */
  total?: number;
}

export function initialState(): ViewState {
  return {
    sessionId: '',
    sessionType: 'chat',
    iterative: false,
    title: '',
    status: 'idle',
    entries: [],
    queued: [],
    sending: false,
    seen: new Set(),
    appliedSeqs: new Set(),
    dismissed: new Set(),
    groupLabels: {},
    steps: {},
    stepInfo: {},
    subagentRuns: {},
    subagentRunKeys: {},
    activeSubagentRunIds: new Set(),
    workflowSources: {},
  };
}

/**
 * Drop the "run stopped" banner and mark every transient stop-notice
 * dismissed. Called when the user starts a new turn: an abort or interrupt
 * from the previous run is stale the moment they send again, and leaving it
 * on screen was the whole complaint.
 */
export function clearStaleNotices(state: ViewState): void {
  state.error = undefined;
  for (const entry of state.entries) {
    if (entry.kind === 'notice' && entry.transient) state.dismissed.add(entry.id);
  }
}

/** A queued message as the server describes it, or undefined when it is not one. */
function queuedMessageOf(value: unknown): QueuedMessage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const d = value as Record<string, unknown>;
  if (typeof d.id !== 'string' || typeof d.content !== 'string') return undefined;
  return {
    id: d.id, content: d.content, mode: d.mode === 'steer' ? 'steer' : 'queue',
    at: typeof d.at === 'string' ? d.at : new Date().toISOString(),
    // A session-origin entry without a sender names nobody, so it is not
    // trusted: a stored or hostile payload must not claim an unnamed origin.
    ...(d.from === 'session' && typeof d.fromSessionId === 'string' && d.fromSessionId
      ? {
          from: 'session' as const,
          fromSessionId: d.fromSessionId,
          ...(typeof d.hops === 'number' && d.hops > 0 ? { hops: d.hops } : {}),
        }
      : d.from === 'reflection' || d.from === 'user' ? { from: d.from } : {}),
    ...(typeof d.attachments === 'number' && d.attachments > 0 ? { attachments: d.attachments } : {}),
    ...(d.cancellable === false ? { cancellable: false } : {}),
  };
}

const clip = clipLine;

/** Remove a dismissed notice from the transcript for good. */
export function dismissNotice(state: ViewState, id: string): void {
  state.dismissed.add(id);
  const idx = state.entries.findIndex((e) => e.id === id);
  if (idx !== -1) state.entries.splice(idx, 1);
}

/** Entries the transcript should actually show. */
export function visibleEntries(state: ViewState): Entry[] {
  if (state.dismissed.size === 0) return state.entries;
  return state.entries.filter((e) => !state.dismissed.has(e.id));
}

let counter = 0;
function nextId(): string {
  counter += 1;
  return `e${counter}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

// ---- seeding ----

export type SessionSnapshotLike = Omit<SessionSnapshot, 'createdAt' | 'updatedAt'> &
  Partial<Pick<SessionSnapshot, 'createdAt' | 'updatedAt'>>;

export function seedFromSnapshot(snapshot: SessionSnapshotLike): ViewState {
  const state = initialState();
  state.sessionId = snapshot.id;
  state.sessionType = snapshot.type;
  state.iterative = (snapshot.metadata as { iterative?: boolean } | undefined)?.iterative === true;
  state.title = snapshot.title ?? '';
  state.status = normaliseStatus(snapshot.status);
  state.currentState = snapshot.currentState;
  // Reconcile the composer lock with the authoritative status, so a re-seed
  // (reconnect, surface move) can never leave it stuck on "Sending" after the
  // run has already finished, nor unlocked while a turn is still in flight.
  state.sending = state.status === 'running';
  // A finished workflow's output: a run revived after a restart replays no
  // `workflow_completed`, so the snapshot is the only place it is.
  if (snapshot.result != null) state.workflowOutput = extractOutput(snapshot.result);

  // When the server has a persisted event log, the SSE replay carries the full
  // ordered transcript tree — subagent subtrees included — so we rebuild from
  // that stream and must NOT also seed these finalized messages, or the two
  // sources double up and the granular events land after the seeded answer.
  // Only legacy sessions (no log) fall back to seeding from `messages`.
  const hasEventLog =
    (snapshot.metadata as { hasEventLog?: boolean } | undefined)?.hasEventLog === true;
  // A failure recorded in the log is replayed in its place in the flow; raising
  // it again as the banner reported it twice, and again on every reopen. The
  // banner keeps it only when the log cannot carry it (a legacy session).
  if (hasEventLog) return state;
  state.error = snapshot.error;

  for (const msg of snapshot.messages ?? []) {
    const key = transcriptKey(msg.role, msg.content, msg.timestamp, (msg.images?.length ?? 0) + (msg.audio?.length ?? 0));
    if (state.seen.has(key)) continue;
    state.seen.add(key);
    if (msg.role === 'user') {
      state.entries.push({
        kind: 'user',
        id: nextId(),
        ts: msg.timestamp,
        content: msg.content,
        ...(msg.images?.length ? { images: msg.images } : {}),
        ...(msg.audio?.length ? { audio: msg.audio } : {}),
      });
    } else if (msg.role === 'assistant') {
      // Restore the full turn, not just the final text: reasoning, the tool
      // calls (already run), and the ordered segments that interleave them.
      const tools: ToolCallEntry[] = (msg.toolCalls ?? []).map((tc, i) => ({
        id: String(tc.id ?? `restored-${i}`),
        name: String(tc.name ?? 'tool'),
        args: tc.arguments,
        status: tc.error !== undefined && tc.error !== null ? 'error' : 'done',
        result: tc.result,
        error: tc.error,
      }));
      state.entries.push({
        kind: 'assistant',
        id: nextId(),
        ts: msg.timestamp,
        content: msg.content,
        thinking: msg.thinking ?? '',
        streaming: false,
        tools,
        segments: Array.isArray(msg.segments) ? msg.segments : [],
      });
    }
  }
  return state;
}

/**
 * Take a snapshot into a projection the stream may already have started.
 * The snapshot request and the stream race: when the stream got there first
 * (a window marker, early events, the end of the replay), what it set wins,
 * and the snapshot fills in only what the stream cannot say: the session's
 * identity, its title, a finished workflow's output, and its status until the
 * replay's own end says otherwise. An untouched projection is simply seeded.
 */
export function mergeSnapshot(state: ViewState, snapshot: SessionSnapshotLike): ViewState {
  const untouched =
    state.entries.length === 0 && state.appliedSeqs.size === 0 && state.earlierBefore === undefined && !state.replayed;
  if (untouched) return seedFromSnapshot(snapshot);
  const seeded = seedFromSnapshot(snapshot);
  state.sessionId = seeded.sessionId;
  state.sessionType = seeded.sessionType;
  state.iterative = seeded.iterative;
  if (!state.title) state.title = seeded.title;
  if (state.currentState === undefined) state.currentState = seeded.currentState;
  if (state.workflowOutput === undefined) state.workflowOutput = seeded.workflowOutput;
  if (!state.replayed) {
    state.status = seeded.status;
    state.sending = seeded.sending;
  }
  // A legacy session (no event log) is rebuilt from its messages, which the
  // stream does not carry.
  if (state.entries.length === 0 && seeded.entries.length > 0) {
    state.entries = seeded.entries;
    for (const key of seeded.seen) state.seen.add(key);
    state.error ??= seeded.error;
  }
  return state;
}

/** A workflow's result, read: `__output` and `__successMessage` from its JSON, and the text as it came. */
export interface WorkflowResult {
  output: Record<string, unknown> | null;
  successMessage: string | null;
  raw: string;
}

/** The states a workflow run itself has been in, as far as the log this view holds goes; its workers' and sub-workflows' states are not among them. */
export function visitedStates(state: ViewState): Set<string> {
  const own = Object.values(state.stepInfo).filter((step) => step.key === stepKeyOf(ROOT_CONTAINER, step.state)).map((step) => step.state);
  return new Set(state.currentState ? [...own, state.currentState] : own);
}

/** Read `__output` / `__successMessage` from a workflow's result (a JSON string, or `{content}` holding one). */
export function parseWorkflowResult(result: unknown): WorkflowResult | null {
  if (result == null) return null;
  const content =
    typeof result === 'string'
      ? result
      : typeof (result as { content?: unknown }).content === 'string'
        ? (result as { content: string }).content
        : null;
  if (!content) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { output: null, successMessage: null, raw: content };
  }
  if (!parsed || typeof parsed !== 'object') return { output: null, successMessage: null, raw: content };
  const object = parsed as Record<string, unknown>;
  return {
    output: object.__output && typeof object.__output === 'object' ? (object.__output as Record<string, unknown>) : null,
    successMessage: typeof object.__successMessage === 'string' ? object.__successMessage : null,
    raw: content,
  };
}

function normaliseStatus(raw: string): LiveStatus {
  switch (raw) {
    case 'running':
    case 'waiting-input':
    case 'completed':
    case 'error':
    case 'idle':
      return raw;
    case 'interrupted':
      return 'interrupted';
    default:
      return 'idle';
  }
}

/**
 * Replay dedupe key. The server's clock and ours disagree, so the timestamp
 * is deliberately truncated to the second and the body to its first 60
 * characters — enough to identify a message, loose enough to survive the
 * round trip. The attachment count is part of the key: two image-only
 * messages (empty text) in the same second would otherwise collide and the
 * second would be silently dropped.
 */
function transcriptKey(role: string, content: string, ts: string, attachments = 0): string {
  return `${role}:${ts.slice(0, 19)}:${content.slice(0, 60)}:a${attachments}`;
}

// ---- reducer ----

export type SessionEventLike = SessionEvent;

/**
 * Markers the server writes without an `id:` line. A browser EventSource
 * reports the previous event's id for them, so a seq they carry is borrowed
 * and must not be checked: `replay_complete` dropped as a repeat left a
 * running session reading as finished, with no Stop button.
 */
export const STREAM_MARKERS: ReadonlySet<string> = new Set(['replay_window', 'replay_complete']);

export function applyEvent(state: ViewState, event: SessionEventLike): ViewState {
  // Idempotency gate: a replayed backlog re-delivers events we've already
  // folded in (same seq). Skip them so replay converges on one deterministic
  // tree instead of stacking duplicates. Events without a seq (legacy, or the
  // optimistic local echo) fall through to the per-type dedupe below.
  if (typeof event.seq === 'number' && !STREAM_MARKERS.has(event.type)) {
    if (state.appliedSeqs.has(event.seq)) return state;
    state.appliedSeqs.add(event.seq);
  }

  const data = (event.data ?? {}) as Record<string, unknown>;
  const ts = event.timestamp ?? nowIso();

  switch (event.type) {
    case 'title_updated': {
      const title = str(data.title);
      if (title) state.title = title;
      return state;
    }

    // ---- transcript ----

    case 'message_user': {
      // A fresh user turn (from here or another surface) makes the previous
      // run's stop-notice stale.
      clearStaleNotices(state);
      const content = str(data.content);
      const stamp = str(data.timestamp) || ts;
      const images = attachmentList(data.images);
      const audio = attachmentList(data.audio);
      const key = transcriptKey('user', content, stamp, images.length + audio.length);
      // A message sent while the session was busy leaves the queue as it is delivered.
      const queueId = optStr(data.queueId);
      if (queueId) state.queued = state.queued.filter((q) => q.id !== queueId);
      // A delivered message starts (or steers) a turn: the session works from
      // here, also when its model calls a tool before it streams any text and
      // nothing else says so (a turn started elsewhere, a queued message).
      if (state.status !== 'waiting-input') state.status = 'running';
      const delivery: DeliveryMode | undefined = data.delivery === 'queue' || data.delivery === 'steer' ? data.delivery : undefined;
      const fromSessionId = optStr(data.fromSessionId);
      const marks = {
        ...(delivery ? { delivery } : {}),
        ...(data.from === 'session' && fromSessionId
          ? {
              from: 'session' as const, fromSessionId,
              ...(typeof data.hops === 'number' && data.hops > 0 ? { hops: data.hops } : {}),
            }
          : data.from === 'reflection' ? { from: 'reflection' as const } : {}),
      };
      // Settle the optimistic echo we appended when the user hit send. The
      // match includes the attachment counts: two identical captions must
      // not settle each other's echo.
      const optimistic = lastIndexWhere(
        state.entries,
        (e) =>
          e.kind === 'user' &&
          e.pending === true &&
          e.content === content &&
          (e.images?.length ?? 0) === images.length &&
          (e.audio?.length ?? 0) === audio.length,
      );
      if (optimistic !== -1) {
        const entry = state.entries[optimistic] as Extract<Entry, { kind: 'user' }>;
        entry.pending = false;
        entry.ts = stamp;
        if (images.length > 0) entry.images = images;
        if (audio.length > 0) entry.audio = audio;
        Object.assign(entry, marks);
        state.seen.add(key);
        return state;
      }
      if (state.seen.has(key)) return state;
      state.seen.add(key);
      // A steer lands mid-turn: the bubble streaming above it is closed, and
      // what the agent says next opens a new one below the message.
      if (delivery === 'steer') {
        for (const entry of state.entries) if (entry.kind === 'assistant' && entry.streaming && !entry.path?.length) entry.streaming = false;
      }
      state.entries.push({
        kind: 'user',
        id: nextId(),
        ts: stamp,
        content,
        ...(images.length > 0 ? { images } : {}),
        ...(audio.length > 0 ? { audio } : {}),
        ...marks,
      });
      return state;
    }

    case 'replay_window': {
      const from = typeof data.fromSeq === 'number' && data.fromSeq > 1 ? data.fromSeq : undefined;
      state.earlierBefore = from;
      return state;
    }

    case 'message_queued': {
      const queued = queuedMessageOf(data);
      if (!queued) return state;
      // Announced again when its delivery changes (a steer the turn ended before carrying is queued).
      const at = state.queued.findIndex((q) => q.id === queued.id);
      if (at === -1) state.queued.push(queued);
      else state.queued[at] = queued;
      return state;
    }

    case 'message_unqueued': {
      const id = optStr(data.id);
      const removed = state.queued.find((q) => q.id === id);
      state.queued = state.queued.filter((q) => q.id !== id);
      // Stopping a session hands its queue back: say what was not sent, so it can be sent again.
      if (data.reason === 'stopped' || data.reason === 'failed') {
        const content = optStr(data.content) ?? removed?.content;
        if (content) {
          state.entries.push({
            kind: 'notice', id: nextId(), ts, level: 'warning', path: currentPath(state),
            content: data.reason === 'stopped'
              ? `Not sent, because the session was stopped: “${clip(content, 200)}”`
              : `Could not be delivered${optStr(data.error) ? ` (${optStr(data.error)})` : ''}: “${clip(content, 200)}”`,
          });
        }
      }
      return state;
    }

    case 'token':
    case 'reasoning_token': {
      const delta = typeof event.data === 'string' ? event.data : str(data.delta);
      if (!delta) return state;
      const source = optStr(data.source);
      const bubble = streamingBubble(state, source, rootStep(state, source ?? event.emitter));
      if (event.type === 'token') {
        bubble.content += delta;
        appendTextSegment(bubble, delta);
      } else {
        bubble.thinking += delta;
        appendThinkingSegment(bubble, delta);
      }
      state.status = 'running';
      return state;
    }

    // A model stream failed after part of its reply arrived and is being
    // sent again: what that attempt streamed would otherwise stay above the
    // retry's text.
    case 'stream_reset': {
      const source = optStr(data.source);
      dropStreamedAttempt(state, source, rootStep(state, source ?? event.emitter));
      return state;
    }

    case 'message_assistant': {
      finaliseAssistant(state, {
        content: str(data.content),
        thinking: optStr(data.thinking),
        source: undefined,
        ts,
        path: rootStep(state),
      });
      state.sending = false;
      return state;
    }

    case 'agent_message': {
      finaliseAssistant(state, {
        content: str(data.content),
        thinking: optStr(data.thinking),
        source: optStr(data.source),
        ts,
        path:
          latestStepVisit(state, ROOT_CONTAINER, optStr(data.state), optStr(data.source) ?? event.emitter) ??
          rootStep(state, optStr(data.source) ?? event.emitter),
      });
      state.sending = false;
      return state;
    }

    case 'progress_narration': {
      state.entries.push({
        kind: 'narration',
        id: nextId(),
        ts: str(data.timestamp) || ts,
        content: str(data.content),
      });
      return state;
    }

    case 'context_compacted':
    // The executor's own event, as a workflow run forwards it.
    case 'context_condensed': {
      // In the flow where it happened: the turn's next round opens a bubble
      // after it (`bubbleAfterMarkers`). It used to go above the turn's
      // bubble, so a compaction between two late rounds showed at the turn's top.
      state.entries.push({
        kind: 'compaction',
        id: nextId(),
        ts,
        before: num(data.originalTokens),
        after: num(data.condensedTokens),
        strategy: str(data.strategy),
        path: rootStep(state, event.emitter) ?? currentPath(state),
      });
      return state;
    }

    // ---- tools ----

    case 'tool_call':
    case 'tool_call_requested': {
      const call = normaliseToolCall(data, optStr(data.source) ?? event.emitter);
      if (!call) return state;
      const target = stepAssistant(state, rootStep(state, optStr(data.source) ?? event.emitter), undefined);
      if (!addToolCall(target, call, event.seq)) return state;
      appendToolSegment(target, call.id);
      return state;
    }

    case 'tool_result':
    case 'tool_call_finished': {
      const nested = (data.toolCall ?? {}) as Record<string, unknown>;
      const id = optStr(data.id) ?? optStr(data.toolCallId) ?? optStr(nested.id);
      const name = optStr(data.name) ?? optStr(data.toolName) ?? optStr(nested.name);
      // `null` means "top-level entries only". That is right for a chat, but a
      // workflow's turns now live inside their state's box, so the result has
      // to be looked for in the root container or it never finds its call and
      // the tool stays pending forever.
      const call = findToolCall(
        state,
        id,
        name,
        hasRootSteps(state) ? ROOT_CONTAINER : null,
        optStr(data.source) ?? event.emitter,
      );
      if (call) settleToolCall(call, data);
      return state;
    }

    // ---- workflow lifecycle ----

    case 'agent_start': {
      // Nothing transitions *into* the initial state, so without this the
      // first state's work would sit outside the boxes every later state gets.
      const initial = optStr(data.initialState);
      if (!initial) return state;
      // The run's own agent starts first; a worker or spawned sub-workflow
      // starting later is a nested source, not a second beginning.
      if (!state.rootEmitter && event.emitter) state.rootEmitter = event.emitter;
      openStep(state, ROOT_CONTAINER, undefined, initial, event.emitter);
      return state;
    }

    case 'agent_progress':
    case 'state_changed': {
      // The engine's authoritative X-of-Y for a Foreach worker state. It
      // names the worker in `state`, so without this it read as a transition
      // by the `foreach:` emitter and drew a stray marker per element.
      if (optStr(data.event) === 'foreach_progress') {
        const worker = optStr(data.state);
        if (worker) {
          noteForeachProgress(state, ROOT_CONTAINER, worker, num(data.completed) ?? undefined, num(data.total) ?? undefined);
        }
        return state;
      }
      const to = optStr(data.toState) ?? optStr(data.state);
      // `agent_progress` doubles as a catch-all channel for pseudo-events
      // (context condensation, stuck recovery). Only the ones carrying a
      // target state are real transitions.
      if (!to) return state;

      if (!state.rootEmitter && event.emitter) state.rootEmitter = event.emitter;
      const delegated = Boolean(
        event.emitter && state.rootEmitter && event.emitter !== state.rootEmitter,
      );
      // Every transition opens a step box, whose header carries "from → to".
      // The run's own steps are the top-level boxes; a delegated emitter's —
      // a ParallelSubagents worker, a spawned sub-workflow — nest inside the
      // step that was running when it began, exactly as under a subagent.
      // Only the run's own state is the session's current state.
      if (!delegated) state.currentState = to;
      openStep(state, ROOT_CONTAINER, optStr(data.fromState), to, event.emitter);
      state.status = 'running';
      return state;
    }

    case 'workflow_started': {
      state.status = 'running';
      return state;
    }

    case 'workflow_completed': {
      state.status = 'completed';
      state.sending = false;
      clearStreaming(state);
      state.workflowOutput = extractOutput(data.result);
      closeSteps(state, ROOT_CONTAINER);
      return state;
    }

    // The executor saved a long tool result to a file, or stepped in (a loop
    // guard, the round limit): shown like a stall, so the change in what the
    // agent sees is visible and a long quiet stretch has a reason.
    case 'tool_response_truncated':
    case 'executor_notice': {
      const message = event.type === 'tool_response_truncated' ? describeToolSpill(data) : optStr(data.message);
      if (!message) return state;
      state.entries.push({ kind: 'notice', id: nextId(), ts, level: 'info', content: message, path: currentPath(state) });
      return state;
    }

    case 'notice': {
      // A remark about the run that is not a failure of it: shown where it
      // happened, and the status is left alone.
      const message = optStr(data.message);
      if (!message) return state;
      state.entries.push({
        kind: 'notice',
        id: nextId(),
        ts,
        level: data.level === 'error' || data.level === 'warning' ? data.level : 'info',
        content: message,
        path: currentPath(state),
        ...(data.markdown === true || HANDOFF_NOTE.test(message) ? { markdown: true } : {}),
      });
      return state;
    }

    case 'goal_updated': {
      // A change of bookkeeping (a stop's hold lifted, a counter) updates the goal without a line in the flow.
      const content = data.silent === true ? '' : goalNotice(data as { goal?: { text?: string; state?: string; outcome?: string; stoppedAt?: string } | null; previousState?: string; by?: string });
      if (content) state.entries.push({ kind: 'notice', id: nextId(), ts, level: 'info', content, path: currentPath(state) });
      state.goal = (data as { goal?: ViewState['goal'] }).goal ?? null;
      return state;
    }

    case 'workflow_interrupted': {
      state.status = 'interrupted';
      state.sending = false;
      clearStreaming(state);
      state.entries.push({
        kind: 'notice',
        id: nextId(),
        ts,
        level: 'info',
        content: `Interrupted${data.reason ? `: ${str(data.reason)}` : ''}`,
        transient: true,
      });
      return state;
    }

    case 'agent_response': {
      // A delegated child finishing must not end the parent run.
      if (event.emitter && state.rootEmitter && event.emitter !== state.rootEmitter) {
        return state;
      }
      state.sending = false;
      clearStreaming(state);
      const embedded = embeddedError(str(data.output));
      if (embedded) {
        state.status = 'error';
        state.error = embedded;
      } else if (state.status === 'running') {
        state.status = 'completed';
      }
      return state;
    }

    case 'session_status': {
      state.status = normaliseStatus(str(data.status));
      state.sending = state.status === 'running';
      return state;
    }

    // The end of the server's replay carries the session's actual status: a
    // replayed log alone cannot (a failed turn's error is not stored).
    case 'replay_complete': {
      // What the replayed log cannot say for certain, as the session holds it
      // now: the goal (changed quietly, or by the CLI) and the messages
      // still waiting to be delivered.
      if ('goal' in data) state.goal = (data.goal as ViewState['goal']) ?? null;
      if (Array.isArray(data.queued)) state.queued = data.queued.map(queuedMessageOf).filter((q): q is QueuedMessage => q !== undefined);
      if (!str(data.status)) return state;
      state.replayed = true;
      state.status = normaliseStatus(str(data.status));
      state.sending = state.status === 'running';
      // A question the log left open (a restart cut it off) is not waiting any
      // more; one still open is sent again right after the replay.
      if (state.status !== 'waiting-input') state.awaitingInput = undefined;
      return state;
    }

    case 'done': {
      state.status = normaliseStatus(str((data as { status?: string }).status) || 'completed');
      state.sending = false;
      clearStreaming(state);
      return state;
    }

    case 'prompt_execution_error': {
      // A turn inside the run failed or is being retried. Not a run-level
      // fault — the run usually recovers — so the status stays; but it
      // happened, and it belongs in the flow where it happened. A user stop
      // already arrives as `error`, so it is not repeated here.
      const message = typeof event.data === 'string' ? event.data : (optStr(data.error) ?? optStr(data.message));
      if (!message || isUserStop(message)) return state;
      const where = optStr(data.state);
      state.entries.push({
        kind: 'notice',
        id: nextId(),
        ts,
        level: /retry/i.test(message) ? 'info' : 'error',
        content: where ? `${message} (in state '${where}')` : message,
        path: currentPath(state),
      });
      return state;
    }

    case 'error':
    case 'workflow_failed': {
      const message = optStr(data.error) ?? optStr(data.message) ?? 'Unknown error';
      state.status = 'error';
      state.sending = false;
      clearStreaming(state);
      // Deliberately NOT `state.error` (the top banner): a failure during a run
      // belongs at the point in the transcript where it happened, so WHEN it
      // happened is legible — after which tool call, inside which step. The
      // banner is reserved for conditions that are not part of the flow at all
      // (can't reach the server, can't load the session).
      //
      // A genuine fault is a permanent fact about the run and must not evaporate
      // when the next turn starts — that is the whole point of placing it in the
      // flow. A user-initiated stop is the opposite: it goes stale the moment
      // they resume, which is why it stays transient. Both remain dismissible.
      state.entries.push({
        kind: 'notice',
        id: nextId(),
        ts,
        level: 'error',
        content: message,
        transient: isUserStop(message),
        path: currentPath(state),
      });
      return state;
    }

    // ---- human input ----

    case 'human_input_required': {
      const kind = optStr(data.kind);
      state.awaitingInput = {
        prompt: str(data.prompt),
        options: Array.isArray(data.options) ? (data.options as HumanInputOption[]) : [],
        executionId: str(data.executionId),
        ...(data.multiple === true ? { multiple: true } : {}),
        ...(kind ? { kind } : {}),
      };
      state.status = 'waiting-input';
      state.sending = false;
      clearStreaming(state);
      return state;
    }

    case 'human_input_received': {
      state.awaitingInput = undefined;
      state.status = 'running';
      return state;
    }

    // ---- sub-workflows (a chat invoking a workflow as a tool) ----
    //
    // These arrive on the chat's own stream, remapped by ChatWorkflowRunner
    // and tagged with `data.source` rather than `emitter`. Rendering them
    // flat — attributed, but not nested — keeps a delegating chat legible
    // without building a whole sub-transcript.

    case 'subworkflow_started': {
      const wf = optStr(data.workflowId);
      // Establish the container box; its steps and their content nest under it.
      // No entry is pushed — the box appears with the first step's content.
      state.groupLabels['subworkflow'] = wf ? `Sub-workflow: ${wf}` : 'Sub-workflow';
      closeSteps(state, 'subworkflow');
      return state;
    }

    case 'subworkflow_transition': {
      const to = optStr(data.toState);
      // `__foreach_<state>_done` is bookkeeping, not a state the user cares
      // about.
      if (!to || to.startsWith('__foreach_')) return state;
      openStep(state, 'subworkflow', optStr(data.fromState), to, optStr(data.source));
      return state;
    }

    case 'subworkflow_foreach': {
      // The engine's authoritative X-of-Y for a Foreach worker state, which is
      // what lets a 49-element sweep render as one metered box.
      const worker = optStr(data.state);
      if (worker) {
        noteForeachProgress(
          state,
          'subworkflow',
          worker,
          num(data.completed) ?? undefined,
          num(data.total) ?? undefined,
        );
      }
      return state;
    }

    case 'subworkflow_agent_message': {
      finaliseAssistant(state, {
        content: str(data.content),
        thinking: optStr(data.thinking),
        source: optStr(data.source) ?? 'sub-workflow',
        ts,
        path:
          latestStepVisit(state, 'subworkflow', optStr(data.state), optStr(data.source)) ??
          currentStep(state, 'subworkflow', optStr(data.source)),
      });
      return state;
    }

    case 'subworkflow_tool_call': {
      const call = normaliseToolCall(data, optStr(data.source));
      if (!call) return state;
      // Attach to the current step's bubble AND record it as an ordered segment
      // so it interleaves with the reasoning/text instead of vanishing.
      const target = stepAssistant(state, currentStep(state, 'subworkflow', optStr(data.source)), optStr(data.source));
      if (!addToolCall(target, call, event.seq)) return state;
      appendToolSegment(target, call.id);
      return state;
    }

    case 'subworkflow_tool_result': {
      const call = findToolCall(
        state,
        optStr(data.id),
        optStr(data.name),
        'subworkflow',
        optStr(data.source),
      );
      if (call) settleToolCall(call, data);
      return state;
    }

    case 'subworkflow_completed': {
      const failure = optStr(data.error);
      state.entries.push({
        kind: 'notice',
        id: nextId(),
        ts,
        level: failure ? 'error' : 'info',
        content: failure
          ? `Sub-workflow failed: ${failure}`
          : `Sub-workflow finished${data.report ? `: ${str(data.report)}` : ''}`,
        path: ['subworkflow'],
      });
      closeSteps(state, 'subworkflow');
      return state;
    }

    // ---- subagents (a chat delegating to another persona) ----
    //
    // Emitted by the `subagents` plugin through the session host. Rendered as
    // a collapsible box per persona, with a nested box per delegated-workflow
    // role — so a council's hundreds of steps nest under their role, under the
    // subagent, instead of flooding the top-level transcript.

    case 'subagent_started': {
      const persona = openSubagentRun(state, data);
      // The instruction is the subagent's brief — it belongs to the persona box,
      // above whatever steps its delegated workflow then opens.
      state.entries.push({
        kind: 'transition',
        id: nextId(),
        ts,
        from: '',
        to: optStr(data.personaName) ?? str(data.personaId),
        transition: shorten(str(data.instruction), 100),
        emitter: 'subagent',
        path: persona ? [persona] : undefined,
      });
      if (persona) closeSteps(state, persona);
      return state;
    }

    case 'subagent_message': {
      const persona = subagentContainer(state, data);
      finaliseAssistant(state, {
        content: str(data.content),
        thinking: optStr(data.thinking),
        source: subagentSource(data),
        ts,
        path: persona
          ? (optStr(data.source) && latestStepVisit(state, persona, optStr(data.state), optStr(data.source))) ||
            subagentEventPath(state, persona, data)
          : undefined,
      });
      return state;
    }

    case 'subagent_transition': {
      // A delegated workflow's internal state change (council roles, review
      // phases). `__foreach_*` targets are bookkeeping, not user-facing states.
      const to = optStr(data.to) ?? optStr(data.toState);
      if (!to || to.startsWith('__foreach_')) return state;
      // Same treatment as a directly-run sub-workflow: each transition opens its
      // own collapsible step under the persona, and the step's reasoning, tool
      // calls and content nest inside it.
      const persona = subagentContainer(state, data);
      if (persona) openStep(state, persona, optStr(data.from) ?? optStr(data.fromState), to, optStr(data.source));
      return state;
    }

    case 'subagent_tool_call': {
      const call = normaliseToolCall(data, optStr(data.source));
      if (!call) return state;
      const persona = subagentContainer(state, data);
      const target = stepAssistant(
        state,
        persona ? subagentEventPath(state, persona, data) : undefined,
        subagentSource(data),
      );
      if (!addToolCall(target, call, event.seq)) return state;
      appendToolSegment(target, call.id);
      return state;
    }

    case 'subagent_tool_result': {
      const persona = subagentContainer(state, data);
      const call = findToolCall(
        state,
        optStr(data.id),
        optStr(data.name),
        persona,
        optStr(data.source),
      );
      if (call) settleToolCall(call, data);
      return state;
    }

    case 'subagent_progress': {
      const persona = subagentContainer(state, data);
      const phase = optStr(data.phase);
      const message = optStr(data.message);
      if (!message) return state;
      const path = persona ? [persona] : undefined;

      if (phase === 'streaming') {
        const marker = `Subagent ${str(data.personaId)} is still generating`;
        const existing = [...state.entries].reverse().find(
          (entry): entry is Extract<Entry, { kind: 'notice' }> =>
            entry.kind === 'notice' &&
            entry.content.startsWith(marker) &&
            entry.path?.[0] === persona,
        );
        const content = `${marker}: ${message}`;
        if (existing) {
          existing.content = content;
          existing.ts = ts;
        } else {
          state.entries.push({ kind: 'notice', id: nextId(), ts, level: 'info', content, path, live: true });
        }
        return state;
      }

      state.entries.push({
        kind: 'notice',
        id: nextId(),
        ts,
        level: phase === 'limit' || phase === 'error' ? 'error' : data.level === 'warning' ? 'warning' : 'info',
        content: `Subagent ${str(data.personaId)}: ${message}`,
        path,
      });
      return state;
    }

    case 'subagent_finished': {
      const ok = data.ok === true;
      // Resolve through the run map, so the notice lands in the box of the run
      // that actually finished rather than the persona's first one.
      const persona = subagentContainer(state, data);
      // An outline replay left the run's steps out: they load when its box opens.
      const collapsed = data.collapsed as { fromSeq?: unknown; toSeq?: unknown } | undefined;
      const runId = optStr(data.runId);
      if (collapsed && runId) {
        state.entries.push({
          kind: 'collapsed',
          id: nextId(),
          ts,
          runId,
          personaId: optStr(data.personaId),
          fromSeq: num(collapsed.fromSeq) ?? 0,
          toSeq: num(collapsed.toSeq) ?? 0,
          path: persona ? [persona] : undefined,
        });
      }
      closeSubagentRun(state, data);
      state.entries = state.entries.filter(
        (entry) =>
          entry.kind !== 'notice' ||
          !entry.content.startsWith(`Subagent ${str(data.personaId)} is still generating`) ||
          entry.path?.[0] !== persona,
      );
      // A run the server closed because a restart cut it off: the box closes,
      // but no failure line — stored, it would be reported on every reopen; the
      // restart itself is reported once, live.
      if (data.interrupted !== true) {
        state.entries.push({
          kind: 'notice',
          id: nextId(),
          ts,
          level: ok ? 'info' : 'error',
          content: ok
            ? `Subagent ${str(data.personaId)} finished${
                data.report ? ` — reported ${String(data.report).length} chars` : ''
              }`
            : `Subagent ${str(data.personaId)} failed: ${optStr(data.error) ?? 'unknown error'}`,
          path: persona ? [persona] : undefined,
        });
      }
      if (persona) closeSteps(state, persona);
      return state;
    }

    // ---- telemetry ----

    case 'token_usage_updated': {
      if (str(data.kind) === 'calibration_sample') return state;
      const usage = (data.usage ?? {}) as Record<string, unknown>;
      const model = optStr(usage.model);
      state.usage = {
        inputTokens: num(usage.inputTokens) ?? undefined,
        outputTokens: num(usage.outputTokens) ?? undefined,
        totalTokens: num(usage.totalTokens) ?? undefined,
        maxContextSize: num(data.maxContextSize),
        usagePercent: num(data.usagePercent),
        ...(model ? { model } : {}),
        updatedAt: optStr(usage.timestamp) ?? ts,
      };
      return state;
    }

    default:
      return state;
  }
}

// ---- helpers ----

/**
 * An entry that records a moment in a turn: a compaction, a notice, a live
 * update. Work that comes after one is shown after it (`bubbleAfterMarkers`).
 */
function marksMoment(entry: Entry): boolean {
  return entry.kind === 'compaction' || entry.kind === 'narration' || (entry.kind === 'notice' && !entry.live);
}

/**
 * Whether work arriving after a marker may still go into `bubble`, above the
 * marker. Only a reply still streaming its text or reasoning keeps it, so one
 * answer is not cut in two (the marker then shows after that round). A bubble
 * whose round ended in tool calls, or that was finalised, is closed: the next
 * round opens its own bubble after the marker. Before, later rounds went back
 * into the turn's first bubble and every notice of a long turn sat below it.
 */
function bubbleAfterMarkers(bubble: Assistant, marked: boolean): boolean {
  if (!marked) return true;
  const last = bubble.segments[bubble.segments.length - 1];
  if (bubble.streaming && last !== undefined && last.kind !== 'tools') return true;
  bubble.streaming = false;
  return false;
}

/** The trailing streaming bubble for `source`, opening one if needed. */
function streamingBubble(
  state: ViewState,
  source: string | undefined,
  path?: GroupPath,
): Extract<Entry, { kind: 'assistant' }> {
  let marked = false;
  for (let i = state.entries.length - 1; i >= 0; i--) {
    const entry = state.entries[i];
    if (marksMoment(entry) && samePath((entry as { path?: GroupPath }).path, path)) {
      marked = true;
      continue;
    }
    if (
      entry.kind === 'assistant' &&
      entry.streaming &&
      entry.source === source &&
      samePath(entry.path, path) &&
      bubbleAfterMarkers(entry, marked)
    ) {
      return entry;
    }
    break;
  }
  const created: Extract<Entry, { kind: 'assistant' }> = {
    kind: 'assistant',
    id: nextId(),
    ts: nowIso(),
    source,
    content: '',
    thinking: '',
    streaming: true,
    tools: [],
    segments: [],
    path,
  };
  state.entries.push(created);
  return created;
}

type Assistant = Extract<Entry, { kind: 'assistant' }>;

/**
 * Drop the reasoning and text the current attempt streamed into its bubble:
 * everything after the bubble's last tool round, or all of it before the
 * first. Finished entries stay. A bubble left with nothing is removed, so
 * the retry's deltas open a fresh one where they arrive.
 */
function dropStreamedAttempt(state: ViewState, source: string | undefined, path: GroupPath | undefined): void {
  for (let i = state.entries.length - 1; i >= 0; i--) {
    const entry = state.entries[i];
    if (entry.kind === 'user') return;
    if (entry.kind !== 'assistant' || entry.source !== source || !samePath(entry.path, path)) continue;
    if (!entry.streaming) return;
    let cut = entry.segments.length;
    while (cut > 0 && entry.segments[cut - 1].kind !== 'tools') cut--;
    const dropped = entry.segments.splice(cut);
    const textOf = (kind: 'text' | 'thinking') =>
      dropped.map((s) => (s.kind === kind ? s.text : '')).join('');
    const kept = (kind: 'text' | 'thinking') =>
      entry.segments.map((s) => (s.kind === kind ? s.text : '')).join('');
    const text = textOf('text');
    const thinking = textOf('thinking');
    entry.content = entry.content.endsWith(text) ? entry.content.slice(0, entry.content.length - text.length) : kept('text');
    entry.thinking = entry.thinking.endsWith(thinking) ? entry.thinking.slice(0, entry.thinking.length - thinking.length) : kept('thinking');
    if (entry.segments.length === 0 && entry.tools.length === 0 && !entry.content && !entry.thinking) state.entries.splice(i, 1);
    return;
  }
}

/** Append streamed reasoning to the trailing thinking segment, or open one. */
function appendThinkingSegment(entry: Assistant, delta: string): void {
  const last = entry.segments[entry.segments.length - 1];
  if (last?.kind === 'thinking') last.text += delta;
  else entry.segments.push({ kind: 'thinking', text: delta });
}

/** Append streamed response text to the trailing text segment, or open one. */
function appendTextSegment(entry: Assistant, delta: string): void {
  const last = entry.segments[entry.segments.length - 1];
  if (last?.kind === 'text') last.text += delta;
  else entry.segments.push({ kind: 'text', text: delta });
}

/** Add a tool call to the trailing tools segment, or open a new one. */
function appendToolSegment(entry: Assistant, id: string): void {
  const last = entry.segments[entry.segments.length - 1];
  if (last?.kind === 'tools') {
    if (!last.ids.includes(id)) last.ids.push(id);
  } else {
    entry.segments.push({ kind: 'tools', ids: [id] });
  }
}

/**
 * Ensure a finalised turn's reasoning/answer show up as segments even when
 * nothing streamed (a workflow agent that emits only a final agent_message
 * after its tool calls). The text lands AFTER any tools already collected —
 * the order those calls actually ran in.
 */
function foldFinalIntoSegments(
  entry: Assistant,
  final: { content: string; thinking?: string },
): void {
  if (final.thinking) {
    const streamedThinking = entry.segments
      .filter((segment): segment is Extract<Segment, { kind: 'thinking' }> => segment.kind === 'thinking')
      .map((segment) => segment.text)
      .join('');
    if (!streamedThinking) {
      entry.segments.push({ kind: 'thinking', text: final.thinking });
    } else if (streamedThinking !== final.thinking) {
      entry.segments = entry.segments.filter((segment) => segment.kind !== 'thinking');
      entry.segments.unshift({ kind: 'thinking', text: final.thinking });
    }
  }
  if (final.content) {
    const streamedContent = entry.segments
      .filter((segment): segment is Extract<Segment, { kind: 'text' }> => segment.kind === 'text')
      .map((segment) => segment.text)
      .join('');
    if (!streamedContent) {
      entry.segments.push({ kind: 'text', text: final.content });
    } else if (streamedContent !== final.content) {
      entry.segments = entry.segments.filter((segment) => segment.kind !== 'text');
      entry.segments.push({ kind: 'text', text: final.content });
    }
  }
}

/**
 * Open a new step inside `container` and make it current. Every transition gets
 * its own box — numbered, so a state revisited in a loop stays distinct — and
 * the step's own reasoning / tool calls / content then nest under it.
 */
function openStep(
  state: ViewState,
  container: string,
  from: string | undefined,
  to: string,
  source?: string,
): GroupPath {
  const prefix = sourcePrefix(state, container, source) ?? [container];
  const base = prefix[prefix.length - 1];
  const stepKey = stepKeyOf(base, to);
  const info = (state.stepInfo[stepKey] ??= { key: stepKey, state: to, iterations: 0 });
  info.iterations += 1;
  // First visit reads best as "where we came from"; once a state is looping, the
  // arrow is noise and the state name alone titles the folded box.
  state.groupLabels[stepKey] = info.iterations > 1 ? to : from ? `${from} → ${to}` : to;
  // Each visit gets its own sub-group so a renderer can tab or fold iterations
  // rather than run them together.
  const iterKey = iterationKeyOf(stepKey, info.iterations);
  state.groupLabels[iterKey] = String(info.iterations);
  const path: GroupPath = [...prefix, stepKey, iterKey];
  state.steps[base] = path;
  if (source) state.workflowSources[container].active = source;
  return path;
}

/**
 * Where a workflow source's steps nest inside `container`, opening a place for
 * it on first sight.
 *
 * The first source to transition in a run is the delegated workflow itself,
 * and its steps sit directly under the container. A source that starts
 * transitioning later, while a step is open, began INSIDE that step — a
 * ParallelSubagents state's `<state>__<label>` workers, a spawned sub-workflow
 * — so it gets a box of its own nested in the step that was running when it
 * appeared. Three parallel workers then read as three boxes under `explore`,
 * each with its own `work` and `done`, instead of one `work` box with a "3"
 * meter holding all their calls shuffled together.
 *
 * A `<state>__<label>` worker seen before any workflow transition (a stream
 * joined mid-run) is never taken for the workflow itself: it gets a box under
 * the container and leaves the top level for the workflow.
 */
function sourcePrefix(state: ViewState, container: string, source: string | undefined): GroupPath | undefined {
  if (!source) return undefined;
  const sources = (state.workflowSources[container] ??= { boxes: {} });
  const known = sources.boxes[source];
  if (known) return known;
  const hasPrimary = Object.values(sources.boxes).some((prefix) => prefix.length === 1);
  if (!hasPrimary && !source.includes('__')) {
    sources.boxes[source] = [container];
    return sources.boxes[source];
  }
  const key = `${container}/${source}`;
  state.groupLabels[key] = prettyEmitter(source);
  sources.boxes[source] = [...spawningStep(state, container, source), key];
  return sources.boxes[source];
}

/**
 * The step a newly seen source began inside. A ParallelSubagents worker is
 * named `<state>__<label>` after the state that runs it, so it goes under a
 * source whose current step IS that state — the workflow's `explore`, not the
 * `work` of the sibling worker that happened to transition last. Anything
 * else (a spawned sub-workflow) began in whatever step was running.
 */
function spawningStep(state: ViewState, container: string, source: string): GroupPath {
  const sources = state.workflowSources[container];
  const idx = source.lastIndexOf('__');
  if (sources && idx !== -1) {
    // A parallel Foreach element is `<graph>__foreach_<gateway>#<index>`: it
    // began inside the gateway's step. A ParallelSubagents worker is
    // `<state>__<label>`: it began inside that state's step.
    const element = FOREACH_ELEMENT.exec(source);
    const parentState = element ? element[1] : source.slice(0, idx);
    for (const prefix of Object.values(sources.boxes)) {
      const step = state.steps[prefix[prefix.length - 1]];
      const info = step ? state.stepInfo[step[step.length - 2]] : undefined;
      if (info?.state === parentState) return step!;
    }
  }
  return currentStep(state, container);
}

/** The path a source's steps nest under, falling back to the active source's, then the container. */
function knownPrefix(state: ViewState, container: string, source: string | undefined): GroupPath {
  const sources = state.workflowSources[container];
  if (!sources) return [container];
  return (
    (source ? (sources.boxes[source] ?? sources.boxes[elementOf(source) ?? '']) : undefined) ??
    (sources.active ? sources.boxes[sources.active] : undefined) ?? [container]
  );
}

/** `<graph>__foreach_<gateway>#<index>`, the name of one parallel Foreach element. */
const FOREACH_ELEMENT = /__foreach_([^#]+)#(\d+)$/;

/**
 * The element a role-labelled source belongs to. A state that runs on its
 * own connection renames its executor to the role (`primary`, `secondary`);
 * inside a parallel element that becomes `<element>:<role>`, so its events
 * can be told from its siblings'. Bare role labels have no element.
 */
function elementOf(source: string): string | undefined {
  const m = /^(.*#\d+):[A-Za-z]+$/.exec(source);
  return m ? m[1] : undefined;
}

/** The step group key for a state inside a container. Stable, so visits fold. */
function stepKeyOf(container: string, stateName: string): string {
  return `${container}/${stateName}`;
}

function iterationKeyOf(stepKey: string, iteration: number): string {
  return `${stepKey}#${iteration}`;
}

/**
 * Record engine-reported foreach progress for a state. Arrives independently of
 * the transitions (and can precede the first one), so the step record is created
 * on demand.
 */
function noteForeachProgress(
  state: ViewState,
  container: string,
  stateName: string,
  completed: number | undefined,
  total: number | undefined,
): void {
  // The `foreach:` emitter does not name its workflow, so the meter goes on
  // the step of the source that transitioned most recently: the one looping.
  const prefix = knownPrefix(state, container, undefined);
  const stepKey = stepKeyOf(prefix[prefix.length - 1], stateName);
  const info = (state.stepInfo[stepKey] ??= { key: stepKey, state: stateName, iterations: 0 });
  if (completed !== undefined) info.completed = completed;
  if (total !== undefined) info.total = total;
  if (!state.groupLabels[stepKey]) state.groupLabels[stepKey] = stateName;
}

/** The step record for a group key, if that key names a step. */
export function stepOf(state: ViewState, key: string): StepInfo | undefined {
  return state.stepInfo[key];
}

/**
 * Progress to show on a step's box: how many iterations have been seen, plus the
 * authoritative X-of-Y when the engine reported it. `undefined` when the key is
 * not a step, or the step has nothing worth metering (a single plain visit).
 */
export function stepMeter(
  state: ViewState,
  key: string,
): { completed: number; total?: number } | undefined {
  const info = state.stepInfo[key];
  if (!info) return undefined;
  if (info.total === undefined && info.iterations <= 1) return undefined;
  return { completed: info.completed ?? info.iterations, total: info.total };
}

/** A box's title: the label the model registered for its key, else the key's last segment. */
export function groupLabel(state: ViewState, key: string): string {
  const label = state.groupLabels[key];
  if (label !== undefined) return label;
  const slash = key.lastIndexOf('/');
  return slash === -1 ? key : key.slice(slash + 1);
}

/**
 * Whether a group deserves a box of its own. A lone iteration is a wrapper with
 * nothing to distinguish it, so renderers hide it and show its contents directly
 * under the step — the reason iterations are always their own group is so that a
 * SECOND visit can be told apart, not to add a level of chrome.
 */
export function isGroupVisible(state: ViewState, key: string): boolean {
  // The main workflow's container is bookkeeping, not chrome: its states are
  // the top-level boxes, so wrapping them all in one more box adds a level
  // that says nothing. Sub-workflows and subagents DO keep their container
  // box — there it names which nested run you are looking at.
  if (key === ROOT_CONTAINER) return false;
  const hash = key.lastIndexOf('#');
  if (hash === -1) return true;
  const parent = state.stepInfo[key.slice(0, hash)];
  return parent ? parent.iterations > 1 || parent.total !== undefined : true;
}

/**
 * Whether an `error` event is really the user stopping the run rather than
 * something going wrong. Aborts arrive down the same channel as faults, but they
 * are stale as soon as the user resumes, whereas a fault is a lasting record of
 * what happened and when.
 */
function isUserStop(message: string): boolean {
  return /\b(abort|interrupt|cancel)/i.test(message);
}

/**
 * Where the transcript currently is: the group path of the most recent entry
 * that has one. An error raised mid-run belongs in the box the run was in, so
 * the failure sits with the work that provoked it rather than at the root.
 */
function currentPath(state: ViewState): GroupPath | undefined {
  for (let i = state.entries.length - 1; i >= 0; i--) {
    const path = (state.entries[i] as { path?: GroupPath }).path;
    if (path && path.length) return path;
    // A root-level turn or reply means the run has come back out of any
    // nested box: a chat's notice after a subagent's box is the chat's own.
    const kind = state.entries[i].kind;
    if (kind === 'user' || kind === 'assistant') return undefined;
  }
  return undefined;
}

/**
 * The step currently running in `container` for `source`, or the container
 * itself. A source that opened no step of its own — a state's role label,
 * which the executor is renamed to, rather than the workflow's name — reads
 * as the source that transitioned most recently.
 */
function currentStep(state: ViewState, container: string, source?: string): GroupPath {
  const prefix = knownPrefix(state, container, source);
  return state.steps[prefix[prefix.length - 1]] ?? prefix;
}

/**
 * The latest visit of a named state in a container, when that state has
 * opened a step. An agent message names the state whose turn produced it,
 * and that turn usually ENDED with a transition — so by the time the message
 * arrives, the "current" step is already the next state. This puts the text
 * back with the work it summarises.
 */
function latestStepVisit(
  state: ViewState,
  container: string,
  stateName: string | undefined,
  source?: string,
): GroupPath | undefined {
  if (!stateName) return undefined;
  const prefix = knownPrefix(state, container, source);
  const stepKey = stepKeyOf(prefix[prefix.length - 1], stateName);
  const info = state.stepInfo[stepKey];
  if (!info || info.iterations === 0) return undefined;
  return [...prefix, stepKey, iterationKeyOf(stepKey, info.iterations)];
}

/**
 * Where an event from inside a persona run belongs. An event carrying a
 * `source` comes from the persona's delegated workflow and nests in that
 * workflow's current step. One without a source is the persona's OWN work —
 * its reads before it starts a workflow, its checks after one ends, its final
 * report — and belongs to the persona box itself, whatever step happens to be
 * open: a step stays "current" after the workflow that opened it has finished,
 * so filing sourceless events there put a persona's entire post-workflow
 * verification, and its report, inside the workflow's `end` box.
 */
function subagentEventPath(
  state: ViewState,
  persona: string,
  data: Record<string, unknown>,
): GroupPath {
  const source = optStr(data.source);
  return source ? currentStep(state, persona, source) : [persona];
}

/**
 * Container key for the MAIN workflow's own states, so they group exactly like
 * a sub-workflow's: one box per state, iterations nested inside it.
 */
const ROOT_CONTAINER = 'workflow';

/**
 * The main workflow's current step, or `undefined` when no state has been
 * entered yet.
 *
 * Deliberately NOT `currentStep`: that falls back to `[container]`, which would
 * wrap every chat session — which never opens a step — in an empty "workflow"
 * box. Returning undefined keeps chats and any pre-first-transition entries
 * flat, exactly as before.
 */
function rootStep(state: ViewState, source?: string): GroupPath | undefined {
  return hasRootSteps(state) ? currentStep(state, ROOT_CONTAINER, source) : undefined;
}

/** Whether the main workflow has entered any state yet (a chat never does). */
function hasRootSteps(state: ViewState): boolean {
  return state.steps[ROOT_CONTAINER] !== undefined || state.workflowSources[ROOT_CONTAINER] !== undefined;
}

/**
 * Forget a container's step state once it finishes. The step RECORDS are kept —
 * the transcript still shows those boxes and their meters — only the "what is
 * current" pointer is cleared, so a later run starts a fresh step.
 */
function closeSteps(state: ViewState, container: string): void {
  delete state.steps[container];
  const sources = state.workflowSources[container];
  if (!sources) return;
  for (const prefix of Object.values(sources.boxes)) delete state.steps[prefix[prefix.length - 1]];
  delete state.workflowSources[container];
}

/**
 * Whether two group paths belong to concurrent workflow sources: they run
 * under different source boxes and neither contains the other. Parallel
 * workers interleave their events, so a sibling's bubble between two of this
 * step's calls is not the end of this step's turn. Two steps of ONE source
 * are sequential, never siblings: the bubble after a transition is the end
 * of the previous step's turn, exactly as before.
 */
function isSibling(state: ViewState, a: GroupPath | undefined, b: GroupPath | undefined): boolean {
  if (!a?.length || !b?.length) return false;
  if (sourceBoxOf(state, a) === sourceBoxOf(state, b)) return false;
  const shorter = Math.min(a.length, b.length);
  for (let i = 0; i < shorter; i++) if (a[i] !== b[i]) return true;
  return false;
}

/** The deepest source box on a path: the container itself, or a nested source's own box. */
function sourceBoxOf(state: ViewState, path: GroupPath): string {
  const sources = state.workflowSources[path[0]];
  let box = path[0];
  if (!sources) return box;
  const boxKeys = new Set(
    Object.values(sources.boxes)
      .filter((prefix) => prefix.length > 1)
      .map((prefix) => prefix[prefix.length - 1]),
  );
  for (const key of path) if (boxKeys.has(key)) box = key;
  return box;
}

function samePath(a: GroupPath | undefined, b: GroupPath | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

/**
 * The bubble a sub-workflow step's tools/text attach to. Reuses the most recent
 * assistant when it belongs to the SAME step; otherwise opens a fresh bubble
 * scoped to `path`, so a new step never grafts its tools onto the previous
 * step's turn.
 */
function stepAssistant(
  state: ViewState,
  path: GroupPath | undefined,
  source: string | undefined,
): Assistant {
  let marked = false;
  for (let i = state.entries.length - 1; i >= 0; i--) {
    const entry = state.entries[i];
    if (entry.kind === 'assistant') {
      if (samePath(entry.path, path)) {
        if (bubbleAfterMarkers(entry, marked)) return entry;
        break;
      }
      // A concurrent sibling's bubble is looked past: the step's own bubble
      // is further up, and its calls belong together.
      if (isSibling(state, entry.path, path)) continue;
      break;
    }
    if (entry.kind === 'user') break;
    if (marksMoment(entry) && samePath((entry as { path?: GroupPath }).path, path)) marked = true;
  }
  return streamingBubble(state, source, path);
}

function finaliseAssistant(
  state: ViewState,
  final: { content: string; thinking?: string; source?: string; ts: string; path?: GroupPath },
): void {
  // Prefer folding into the bubble the deltas were streaming into.
  for (let i = state.entries.length - 1; i >= 0; i--) {
    const entry = state.entries[i];
    if (entry.kind !== 'assistant') continue;
    // A parallel worker's bubble sitting after ours, open or closed, does not
    // mean ours is gone; the message belongs to the bubble on its own path.
    if (isSibling(state, entry.path, final.path)) continue;
    if (!entry.streaming) break;
    if (entry.source !== final.source) break;
    entry.content = final.content || entry.content;
    if (final.thinking) entry.thinking = final.thinking;
    // The bubble already sits with the tool calls it streamed; a closing
    // message arrives AFTER the transition those calls made, so the path
    // computed now names the next step. Keep the bubble where it was.
    if (final.path && !entry.path) entry.path = final.path;
    entry.streaming = false;
    entry.ts = final.ts;
    foldFinalIntoSegments(entry, final);
    return;
  }

  // Nothing streamed (or a different source) — append a fresh bubble, but
  // don't duplicate an identical one we already hold. The source and path are
  // part of the key: two parallel runs may finish with the same words in the
  // same second, and each run's answer belongs in its own box.
  const where = `${final.source ?? ''}|${final.path?.join('/') ?? ''}`;
  const key = where === '|'
    ? transcriptKey('assistant', final.content, final.ts)
    : `${transcriptKey('assistant', final.content, final.ts)}:${where}`;
  if (state.seen.has(key)) return;
  state.seen.add(key);
  const segments: Segment[] = [];
  if (final.thinking) segments.push({ kind: 'thinking', text: final.thinking });
  if (final.content) segments.push({ kind: 'text', text: final.content });
  state.entries.push({
    kind: 'assistant',
    id: nextId(),
    ts: final.ts,
    source: final.source,
    content: final.content,
    thinking: final.thinking ?? '',
    streaming: false,
    tools: [],
    segments,
    path: final.path,
  });
}

function clearStreaming(state: ViewState): void {
  for (const entry of state.entries) {
    if (entry.kind === 'assistant') entry.streaming = false;
  }
}

/** A tool call's result (or error) came in. */
function settleToolCall(call: ToolCallEntry, data: Record<string, unknown>): void {
  const failed = data.error != null && data.error !== '';
  call.status = failed ? 'error' : 'done';
  if (failed) call.error = data.error;
  else call.result = data.result;
  const truncated = cutShort(data.truncated);
  if (truncated) call.truncated = truncated;
}

const TOOL_CALL_EVENTS = new Set(['tool_call', 'tool_call_requested', 'subagent_tool_call']);

/**
 * What a tool row shows once the event it was cut from is read whole
 * (`GET /:id/events/:seq`): a call's arguments, or a result.
 */
export function wholePayloadOf(event: SessionEventLike): { args?: unknown; result?: unknown } {
  const data = (event.data ?? {}) as Record<string, unknown>;
  if (TOOL_CALL_EVENTS.has(event.type)) {
    const nested = (data.toolCall ?? {}) as Record<string, unknown>;
    return { args: data.arguments ?? data.args ?? nested.arguments };
  }
  return { result: data.result };
}

function cutShort(value: unknown): { length: number; seq: number } | undefined {
  const v = value as { length?: unknown; seq?: unknown } | undefined;
  return v && typeof v.length === 'number' && typeof v.seq === 'number' ? { length: v.length, seq: v.seq } : undefined;
}

/**
 * A collapsed run's own transcript, from its events (`GET /:id/runs/:runId/events`):
 * its steps, without the box, brief and end line the outer transcript shows already.
 */
export function projectRun(events: Array<{ seq: number; event: SessionEventLike }>): ViewState {
  let state = initialState();
  for (const { seq, event } of events) {
    if (event.type === 'subagent_finished') continue;
    state = applyEvent(state, { ...event, seq });
  }
  const brief = state.entries.find((e) => e.kind === 'transition' && e.emitter === 'subagent');
  state.entries = state.entries
    .filter((e) => e !== brief)
    .map((e) => {
      const path = (e as { path?: GroupPath }).path;
      return path && path.length > 0 ? ({ ...e, path: path.slice(1) } as Entry) : e;
    });
  return state;
}

function normaliseToolCall(
  data: Record<string, unknown>,
  source?: string,
): ToolCallEntry | undefined {
  const nested = (data.toolCall ?? {}) as Record<string, unknown>;
  const name = optStr(data.name) ?? optStr(data.toolName) ?? optStr(nested.name);
  if (!name) return undefined;
  const id =
    optStr(data.id) ??
    optStr(data.toolCallId) ??
    optStr(nested.id) ??
    `${name}-${nextId()}`;
  const args = data.arguments ?? data.args ?? nested.arguments ?? undefined;
  const truncated = cutShort(data.truncated);
  return { id, name, source, args, status: 'pending', ...(truncated ? { truncated } : {}) };
}

/**
 * A provider id is useful for replay compatibility, but it is not guaranteed
 * unique. Modern SSE events have a sequence number, so a second live request
 * with the same id gets its own local row; an unsequenced exact repeat remains
 * the legacy reconnect-dedupe path.
 */
function addToolCall(
  target: Extract<Entry, { kind: 'assistant' }>,
  call: ToolCallEntry,
  eventSeq: number | undefined,
): boolean {
  if (target.tools.some((tool) => tool.id === call.id)) {
    if (eventSeq === undefined) return false;
    const base = `${call.id}:event:${eventSeq}`;
    call.id = base;
    let suffix = 1;
    while (target.tools.some((tool) => tool.id === call.id)) {
      call.id = `${base}:${++suffix}`;
    }
  }
  target.tools.push(call);
  return true;
}

function findToolCall(
  state: ViewState,
  id: string | undefined,
  name: string | undefined,
  container: string | null | undefined,
  source: string | undefined,
): ToolCallEntry | undefined {
  const inContainer = (entry: Extract<Entry, { kind: 'assistant' }>): boolean => {
    if (container === null) return !entry.path?.length;
    if (typeof container === 'string') return entry.path?.[0] === container;
    return true;
  };

  // A usable event id is the strongest hint, but only among pending calls in
  // the same transcript container and (when known) with the same tool name.
  for (let i = state.entries.length - 1; i >= 0; i--) {
    const entry = state.entries[i];
    if (entry.kind !== 'assistant') continue;
    if (!inContainer(entry)) continue;
    if (id) {
      const byId = entry.tools.find(
        (tool) =>
          tool.id === id &&
          tool.status === 'pending' &&
          (!name || tool.name === name) &&
          (!source || tool.source === source),
      );
      if (byId) return byId;
    }
  }

  // Missing/duplicate ids fall back to FIFO within the same container. This
  // is deterministic and mirrors the producer-side correlator's policy.
  if (name) {
    for (const entry of state.entries) {
      if (entry.kind !== 'assistant' || !inContainer(entry)) continue;
      const byName = entry.tools.find(
        (tool) =>
          tool.name === name &&
          tool.status === 'pending' &&
          (!source || tool.source === source),
      );
      if (byName) return byName;
    }
  }
  return undefined;
}

/**
 * Workflow terminators carry `output` as a JSON blob of the final state
 * params; a failed run buries its message in one of a few conventional keys.
 */
export function embeddedError(output: string): string | undefined {
  if (!output) return undefined;
  try {
    const parsed = JSON.parse(output) as Record<string, unknown>;
    const err = parsed.__error ?? parsed.errorMessage ?? parsed.errorSummary;
    return typeof err === 'string' && err ? err : undefined;
  } catch {
    return undefined;
  }
}

function extractOutput(result: unknown): string | undefined {
  if (result == null) return undefined;
  if (typeof result === 'string') return result;
  if (typeof result === 'object' && 'content' in result) {
    const content = (result as { content?: unknown }).content;
    if (typeof content === 'string') return content;
  }
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return undefined;
  }
}

/**
 * An emitter's name for display. Parallel subagents are emitted as
 * `<state>__<label>` (shown as the label), a parallel Foreach element as
 * `<graph>__foreach_<gateway>#<i>` (shown as "<gateway> #<i+1>"), and a state
 * on its own connection inside one as `<element>:<role>`.
 */
export function prettyEmitter(emitter: string): string {
  // `<element>:<role>` reads as "reviewAngles #2 · primary".
  const element = elementOf(emitter);
  if (element) return `${prettyEmitter(element)} · ${emitter.slice(element.length + 1)}`;
  // A parallel Foreach element reads as its gateway and a 1-based number.
  const foreach = FOREACH_ELEMENT.exec(emitter);
  if (foreach) return `${foreach[1]} #${Number(foreach[2]) + 1}`;
  const idx = emitter.lastIndexOf('__');
  return idx === -1 ? emitter : emitter.slice(idx + 2);
}

/**
 * Attribution for a subagent event. A bare subagent turn is labelled by its
 * persona; an event from INSIDE a delegated workflow (a council role, a review
 * phase) carries a `source`, and is labelled `persona › role` so its steps
 * group under their own role instead of collapsing into one subagent line.
 */
function subagentSource(data: Record<string, unknown>): string {
  const source = optStr(data.source);
  const persona = optStr(data.personaId);
  if (source && persona) return `${persona} › ${prettyEmitter(source)}`;
  return source ? prettyEmitter(source) : persona ?? 'subagent';
}

/**
 * Separator between a persona id and its run number. Deliberately neither `/`
 * (which separates a container from its step) nor `#` (which separates a step
 * from its iteration, and which {@link isGroupVisible} parses), so a run key
 * cannot be mistaken for either.
 */
const SUBAGENT_RUN_SEP = '~';

/**
 * Title a subagent's box: what the delegation is for, when it says (its
 * `description` — the delegating call's own), then who runs it. "Codex · high"
 * or "Researcher" alone did not say which of a dozen runs a box was.
 */
function labelSubagentRun(state: ViewState, key: string, data: Record<string, unknown>): void {
  const name = optStr(data.personaName);
  const description = optStr(data.description);
  // Both only ride on the `started` event; otherwise keep whatever we have,
  // or fall back to the id.
  if (!name && !description && state.groupLabels[key]) return;
  const who = name ?? optStr(data.personaId) ?? key;
  state.groupLabels[key] = description && description !== who ? `${description} — ${who}` : who;
}

/**
 * Open a container for a NEW delegation to a persona and return its key. The
 * first run keeps the bare persona id, so existing logs and their group keys are
 * unchanged; each subsequent run gets its own suffixed key rather than folding
 * into the box of the run before it. Called only from `subagent_started`, which
 * the reducer's seq guard already makes idempotent under replay.
 *
 * A `started` while the persona's previous run is still OPEN is a concurrent
 * sibling, not a second delegation — `run_subagent` blocks, so this only
 * happens where several children are deliberately run at once. Those share a
 * box, as they always have: they interleave, so splitting them by arrival order
 * would scatter one child's steps across both boxes.
 */
function openSubagentRun(state: ViewState, data: Record<string, unknown>): string | undefined {
  const persona = optStr(data.personaId);
  if (!persona) return undefined;
  const runId = optStr(data.runId);
  if (runId && state.subagentRunKeys[runId]) {
    const existing = state.subagentRunKeys[runId];
    labelSubagentRun(state, existing, data);
    return existing;
  }
  const run = (state.subagentRuns[persona] ??= { key: persona, count: 0, open: 0 });
  // A child that is killed, crashes, or is interrupted never emits
  // `subagent_finished`, so its refcount never drops and every later
  // delegation would fold back into the dead box. The signal that it is gone:
  // `run_subagent` BLOCKS, so the orchestrator cannot emit at the root while a
  // child of its own is running. A root-level entry as the most recent thing
  // in the transcript therefore means the parent has control again and nothing
  // is in flight — whatever the refcount still says.
  if (run.open > 0 && lastEntryIsRootLevel(state)) run.open = 0;
  // With a run id every event names its run, so a sibling started while
  // another run of the same persona is open gets a box of its own: parallel
  // delegations (`run_subagents`) run several researchers at once, and one
  // shared box would interleave their work. Only legacy events, which name
  // the persona alone, still share.
  if (run.open === 0 || runId) {
    run.count += 1;
    run.key = run.count === 1 ? persona : `${persona}${SUBAGENT_RUN_SEP}${run.count}`;
  }
  // A COUNT, not a flag: with concurrent siblings the first `finished` used to
  // release the shared box, so a sibling still streaming had its remaining
  // events resolve into the NEXT delegation's box — the precise scattering the
  // shared box exists to prevent. The box reopens only once every sibling is
  // done.
  run.open += 1;
  if (runId) {
    state.subagentRunKeys[runId] = run.key;
    state.activeSubagentRunIds.add(runId);
  }
  labelSubagentRun(state, run.key, data);
  return run.key;
}

/**
 * Whether the newest entry sits at the root rather than inside a box — i.e. the
 * orchestrator itself produced it. Only the newest matters: it says who was
 * speaking most recently.
 */
function lastEntryIsRootLevel(state: ViewState): boolean {
  const last = state.entries[state.entries.length - 1] as { path?: GroupPath } | undefined;
  if (!last) return false;
  return !last.path || last.path.length === 0;
}

/** How many runs of `persona` are still open, counted by run id. */
function openRunsOf(state: ViewState, persona: string): number {
  let open = 0;
  for (const id of state.activeSubagentRunIds) {
    const key = state.subagentRunKeys[id];
    if (key === persona || key?.startsWith(`${persona}${SUBAGENT_RUN_SEP}`)) open += 1;
  }
  return open;
}

/** Subagent runs in flight right now; more than one means they run side by side. */
export function concurrentSubagentRuns(state: ViewState): number {
  return state.activeSubagentRunIds.size;
}

/** One child of `persona` finished; the next `started` opens a new box once all have. */
function closeSubagentRun(state: ViewState, data: Record<string, unknown>): void {
  const persona = optStr(data.personaId);
  const run = persona ? state.subagentRuns[persona] : undefined;
  const runId = optStr(data.runId);
  if (runId) {
    // A duplicate/late finish is idempotent and can only close the container
    // that this exact child opened — never whichever run happens to be current.
    if (!state.activeSubagentRunIds.delete(runId)) return;
    if (run) run.open = openRunsOf(state, persona!);
    return;
  }
  // Legacy logs had no run id. Preserve their best-effort refcount behaviour.
  if (run) run.open = Math.max(0, run.open - 1);
}

/**
 * The nesting path for a subagent event, registering each group's display
 * label as a side effect. A bare subagent turn nests one level under its
 * persona box; a delegated-workflow event nests a second level under its role
 * box, so a council's steps sit inside their role, inside the subagent.
 */
function subagentContainer(state: ViewState, data: Record<string, unknown>): string | undefined {
  const persona = optStr(data.personaId);
  if (!persona) return undefined;
  const runId = optStr(data.runId);
  const knownKey = runId ? state.subagentRunKeys[runId] : undefined;
  if (knownKey) {
    labelSubagentRun(state, knownKey, data);
    return knownKey;
  }
  // Every event after `started` carries only the persona id, so resolve it to
  // whichever run is currently open. A stream that begins mid-run (a reconnect
  // replaying from a Last-Event-ID past the `started`) never opened one, so
  // default to the bare id — exactly the old behaviour.
  // Enter as an IN-FLIGHT run, not an empty slot. Seeding `count: 0` meant the
  // next genuine `subagent_started` took the `count === 1` branch and re-issued
  // the bare persona id these entries had already written into, folding two
  // runs back into one box — the very bug the run keys fix. It is in flight
  // because events are arriving for it.
  const run = (state.subagentRuns[persona] ??= { key: persona, count: 1, open: 1 });
  if (runId) {
    state.subagentRunKeys[runId] = run.key;
    state.activeSubagentRunIds.add(runId);
  }
  labelSubagentRun(state, run.key, data);
  return run.key;
}

function lastIndexWhere(entries: Entry[], predicate: (e: Entry) => boolean): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (predicate(entries[i])) return i;
  }
  return -1;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Read an attachment list (`images` / `audio`) off an event's data. Only
 * well-formed entries survive: a malformed one is dropped rather than
 * rendered as a broken thumbnail.
 */
function attachmentList(value: unknown): SessionAttachment[] {
  if (!Array.isArray(value)) return [];
  const out: SessionAttachment[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    if (typeof a.data !== 'string' || !a.data) continue;
    if (typeof a.mimeType !== 'string' || !a.mimeType) continue;
    out.push({
      data: a.data,
      mimeType: a.mimeType,
      ...(typeof a.name === 'string' && a.name ? { name: a.name } : {}),
    });
  }
  return out;
}

const shorten = clipLine;

function optStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Append the optimistic user echo shown the instant Send is pressed. */
export function pushOptimisticUser(
  state: ViewState,
  content: string,
  attachments?: { images?: SessionAttachment[]; audio?: SessionAttachment[] },
): string {
  // A new turn makes the previous run's abort/interrupt/error notice stale.
  clearStaleNotices(state);
  const id = nextId();
  state.entries.push({
    kind: 'user',
    id,
    ts: nowIso(),
    content,
    pending: true,
    ...(attachments?.images?.length ? { images: attachments.images } : {}),
    ...(attachments?.audio?.length ? { audio: attachments.audio } : {}),
  });
  state.sending = true;
  state.awaitingInput = undefined;
  return id;
}

/** Remove an unconfirmed optimistic echo after the HTTP send itself fails. */
export function removeOptimisticUser(state: ViewState, id: string): boolean {
  const index = state.entries.findIndex(
    (entry) => entry.kind === 'user' && entry.id === id && entry.pending === true,
  );
  if (index < 0) return false;
  state.entries.splice(index, 1);
  state.sending = state.entries.some(
    (entry) => entry.kind === 'user' && entry.pending === true,
  );
  return true;
}

/** A handoff note stored before the server marked its notice as markdown. */
const HANDOFF_NOTE = /^Handoff note from [^\n]+:\n\n/;

/** The transcript line for a `tool_response_truncated` event (mirrors core's run-notices). */
function describeToolSpill(data: Record<string, unknown>): string {
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : undefined;
  const tool = optStr(data.toolName) ? `\`${optStr(data.toolName)}\`` : 'a tool';
  const total = count(data.originalLength);
  const shown = count(data.truncatedLength);
  const where = optStr(data.persistedTo) ? ` Full output: ${optStr(data.persistedTo)}` : '';
  return `Long result from ${tool}${total ? ` (${total} chars)` : ''} saved to a file; the agent sees ${shown ? `the first ${shown} chars` : 'a shortened copy'}.${where}`;
}

/** The transcript line for a goal change (set, paused, met, unreachable, cleared, held after a stop). */
export function goalNotice(data: {
  goal?: { text?: string; state?: string; outcome?: string; stoppedAt?: string } | null;
  previousState?: string;
  by?: string;
}): string {
  const goal = data.goal;
  if (!goal) return 'Goal cleared.';
  const text = goal.text ? `"${goal.text}"` : '';
  const outcome = goal.outcome ? `: ${goal.outcome}` : '';
  switch (goal.state) {
    case 'on':
      if (goal.stoppedAt) return 'Goal on hold: the chat was stopped. Reminders resume after its next turn.';
      return data.previousState === 'on' ? `Goal changed: ${text}` : `Goal ${data.previousState && data.previousState !== 'off' ? 'back on' : 'set'}: ${text}`;
    case 'paused':
      return `Goal paused${outcome || '.'}`;
    case 'realized':
      return `Goal met${outcome || '.'}`;
    case 'aborted':
      return data.by === 'agent' ? `Goal unreachable${outcome}` : `Goal aborted${outcome || '.'}`;
    default:
      return '';
  }
}
