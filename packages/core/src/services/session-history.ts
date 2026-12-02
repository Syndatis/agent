/**
 * Read access to the user's sessions — native chats, workflow runs, and the
 * Claude Code / Codex runs the server drives — for agents that need to know
 * what has been going on. The sessions live on the server, so core only
 * defines the contract; the server registers the implementation at startup.
 * Without one (the CLI, tests) the tools say history is unavailable.
 */

export type SessionKind = 'chat' | 'workflow' | 'claude-code' | 'codex' | 'antigravity' | 'mistral-agents' | 'coordinator';

export interface SessionSummary {
  id: string;
  kind: SessionKind | string;
  title: string;
  status: string;
  projectId: string;
  taskId: string;
  projectDirectory?: string;
  /** When it began, where known. */
  createdAt?: string;
  updatedAt: string;
  /** The last thing the session's agent said, shortened. */
  summary: string;
}

export interface SessionListFilter {
  projectId?: string;
  taskId?: string;
  kind?: string;
  /** Sessions active at or after this instant (ISO). */
  since?: string;
  /** Sessions that had started by this instant (ISO). */
  until?: string;
  /** Matched against title and summary, case-insensitively. */
  text?: string;
  limit?: number;
}

export interface SessionTimelineItem {
  /** ISO timestamp, when the event carried one. */
  at?: string;
  /** `user`, `agent`, or the subagent / nested agent that acted. */
  who: string;
  kind: 'message' | 'tool' | 'step' | 'subagent' | 'notice';
  text: string;
}

export interface SessionHistoryOptions {
  since?: string;
  until?: string;
  /** `messages`: what was said. `steps` (default): tool calls and state changes too. */
  detail?: 'messages' | 'steps';
  /** Most recent items to return (from the end of the window). */
  limit?: number;
  /** Return items before this index, to page back through a long session. */
  before?: number;
}

export interface SessionHistory {
  session: SessionSummary;
  items: SessionTimelineItem[];
  /** Index of the first returned item within the whole (filtered) timeline. */
  first: number;
  total: number;
}

export interface SessionHistoryProvider {
  list(filter: SessionListFilter): Promise<SessionSummary[]>;
  history(id: string, options: SessionHistoryOptions): Promise<SessionHistory | null>;
}

let provider: SessionHistoryProvider | undefined;

export function setSessionHistoryProvider(next: SessionHistoryProvider | undefined): void {
  provider = next;
}

export function getSessionHistoryProvider(): SessionHistoryProvider | undefined {
  return provider;
}

/**
 * An instant from what a model is likely to write: ISO, a date, `today`,
 * `yesterday`, or a span back from now (`90m`, `24h`, `7d`). Undefined for
 * nothing; an error for something unreadable, so a bad filter is not silently
 * "everything".
 */
export function parseInstant(value: unknown, now: Date = new Date()): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const v = value.trim().toLowerCase();
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (v === 'today') return startOfDay(now).toISOString();
  if (v === 'yesterday') return new Date(startOfDay(now).getTime() - 86_400_000).toISOString();
  const span = /^(\d+)\s*(m|min|h|d|w)$/.exec(v);
  if (span) {
    const unit = { m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[span[2] as 'm'];
    return new Date(now.getTime() - Number(span[1]) * unit).toISOString();
  }
  const parsed = Date.parse(value.trim());
  if (Number.isNaN(parsed)) throw new Error(`Cannot read '${value}' as a time: use ISO, a date, 'today', or a span like '24h'.`);
  return new Date(parsed).toISOString();
}
