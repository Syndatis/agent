/**
 * What a client is replayed when it opens a session in outline mode
 * (`/stream?outline=1`): everything at the top level, and of each subagent
 * run only its start and its end, the end marked `collapsed: {fromSeq, toSeq}`
 * (in the event, not beside it: an event without an id of its own is given the
 * previous one's by the client, and dropped as a repeat). The runs
 * still going and the latest one come in full. A collapsed run's steps are
 * read when its box is opened (`GET /:id/runs/:runId/events`), and a cut tool
 * result or argument when it is asked for (`GET /:id/events/:seq`).
 *
 * Opening a session replayed its whole log, delegates' steps included: one
 * chat held 248k events (437 MB), 99% of it inside subagent runs, and the
 * phone took minutes to show anything (2026-10-25). The hidden steps are
 * skipped in SQL by their type, so their text is never read either.
 */
import type { BufferedEvent, SessionWireEvent } from '../instrumentation/event-log.js';

/** A run's own steps: what a collapsed run leaves out. */
export const RUN_STEP_TYPES = ['subagent_tool_call', 'subagent_tool_result', 'subagent_message', 'subagent_transition', 'subagent_progress'];
/** Characters of a tool result, or of one argument, an outline sends. */
export const OUTLINE_TEXT_CHARS = 4_000;
/** Steps a run's box loads at most; earlier ones are counted, not sent. */
export const RUN_EVENTS_MAX = 4_000;

/** The SQL side of an outline: skip run steps, except those of the runs kept open, from where the first of them starts. */
export interface OutlineFilter {
  skipTypes: string[];
  keepRuns: string[];
  keepFromSeq: number;
}

type Data = Record<string, unknown>;

const runIdOf = (event: SessionWireEvent): string | undefined => {
  const id = (event.data as Data | undefined)?.runId;
  return typeof id === 'string' ? id : undefined;
};

function cutText(value: string, seq: number): { text: string; truncated?: { length: number; seq: number } } {
  if (value.length <= OUTLINE_TEXT_CHARS) return { text: value };
  return { text: `${value.slice(0, OUTLINE_TEXT_CHARS)}…`, truncated: { length: value.length, seq } };
}

/**
 * A tool result, or a call's long string arguments, cut to a preview. The
 * event keeps its seq, so the client can ask for the whole of it.
 */
export function cutEvent(event: SessionWireEvent, seq: number): SessionWireEvent {
  const data = event.data as Data | undefined;
  if (!data) return event;
  if (event.type === 'tool_result' || event.type === 'subagent_tool_result') {
    const raw = data.result;
    if (raw === undefined || raw === null) return event;
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
    if (text.length <= OUTLINE_TEXT_CHARS) return event;
    const cut = cutText(text, seq);
    return { ...event, data: { ...data, result: cut.text, truncated: cut.truncated } };
  }
  if ((event.type === 'tool_call' || event.type === 'subagent_tool_call') && data.arguments && typeof data.arguments === 'object') {
    const args = data.arguments as Data;
    let truncated: { length: number; seq: number } | undefined;
    const next: Data = {};
    for (const [key, value] of Object.entries(args)) {
      if (typeof value === 'string' && value.length > OUTLINE_TEXT_CHARS) {
        const cut = cutText(value, seq);
        next[key] = cut.text;
        truncated = { length: Math.max(truncated?.length ?? 0, value.length), seq };
      } else {
        next[key] = value;
      }
    }
    return truncated ? { ...event, data: { ...data, arguments: next, truncated } } : event;
  }
  return event;
}

export class ReplayOutline {
  constructor(
    /** Runs replayed in full: those still going, and the latest. */
    readonly keep: Set<string>,
    /** Where each run starts, for the marker a collapsed run gets. */
    private readonly starts: Map<string, number>,
  ) {}

  get filter(): OutlineFilter {
    const starts = [...this.keep].map((id) => this.starts.get(id)).filter((s): s is number => s !== undefined);
    return { skipTypes: RUN_STEP_TYPES, keepRuns: [...this.keep], keepFromSeq: starts.length ? Math.min(...starts) : Number.MAX_SAFE_INTEGER };
  }

  /** What a client is sent for one event: nothing, or the event, cut down (a collapsed run's end marked so). */
  transform(b: BufferedEvent): SessionWireEvent | null {
    const { event } = b;
    const runId = runIdOf(event);
    if (runId && !this.keep.has(runId) && event.type.startsWith('subagent_')) {
      if (event.type === 'subagent_finished') {
        const data = event.data as Data;
        return { ...event, data: { ...data, collapsed: { fromSeq: this.starts.get(runId) ?? 0, toSeq: b.seq } } };
      }
      if (event.type !== 'subagent_started') return null;
      const data = event.data as Data;
      if (typeof data.instruction === 'string' && data.instruction.length > OUTLINE_TEXT_CHARS) {
        return { ...event, data: { ...data, instruction: cutText(data.instruction, b.seq).text } };
      }
      return event;
    }
    return cutEvent(event, b.seq);
  }
}

/** The outline for a session, from its runs' starts and ends. */
export function outlineFor(runEvents: BufferedEvent[]): ReplayOutline {
  const starts = new Map<string, number>();
  const finished = new Set<string>();
  let latest: string | undefined;
  for (const { seq, event } of [...runEvents].sort((a, b) => a.seq - b.seq)) {
    const runId = runIdOf(event);
    if (!runId) continue;
    if (event.type === 'subagent_started') {
      if (!starts.has(runId)) starts.set(runId, seq);
      latest = runId;
    } else if (event.type === 'subagent_finished') {
      finished.add(runId);
    }
  }
  const keep = new Set([...starts.keys()].filter((id) => !finished.has(id)));
  if (latest) keep.add(latest);
  return new ReplayOutline(keep, starts);
}
