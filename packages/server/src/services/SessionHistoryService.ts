/**
 * The server's side of the session-history tools (`session_list`,
 * `session_history`): every session the user has run — native chats,
 * workflow runs, and the Claude Code / Codex runs this server drives — as a
 * list, and one session as a timeline of what was said and done.
 *
 * Events come from wherever the freshest copy is: a loaded session's own
 * buffer, else the chat store's event log (chats and coding runs), else the
 * run's transcript file (workflows write theirs to logs/<id>/transcript.jsonl).
 * Who may read what is decided by the tools, not here.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  FileService,
  type SessionHistory,
  type SessionHistoryOptions,
  type SessionHistoryProvider,
  type SessionListFilter,
  type SessionSummary,
} from '@syndatis-agent/core/services';
import type { WorkspaceActivity } from '@syndatis-agent/session-view';

import type { BufferedEvent } from '../instrumentation/event-log.js';
import type { SessionManager } from '../sessions/SessionManager.js';

import type { ChatHistoryStore, SessionHead } from './ChatHistoryStore.js';
import { MESSAGE_EVENT_TYPES, fromBuffered, timeline, type RawEvent } from './event-lines.js';
import { storedTimeIso } from './sqlite-time.js';
import { executionIdOf, liveActivity } from './WorkspaceOverview.js';

/**
 * A `steps` timeline reads at most this many of a session's newest stored
 * events: the largest chats hold hundreds of thousands, nearly all of them
 * tool calls, and parsing them all for the last few dozen items could take
 * the server's heap. A `messages` timeline reads only message events, whole.
 */
const STEP_WINDOW_EVENTS = 20_000;

export class SessionHistoryService implements SessionHistoryProvider {
  constructor(
    private readonly manager: SessionManager,
    private readonly store?: ChatHistoryStore,
    private readonly logsDir: string = path.join(FileService.getSynagentDir(), 'logs'),
  ) {}

  async list(filter: SessionListFilter): Promise<SessionSummary[]> {
    const overview = await this.manager.overview.get(filter.projectId, filter.taskId);
    const text = filter.text?.toLowerCase();
    return overview.sessions
      .map(toSummary)
      .filter((s) =>
        (!filter.kind || s.kind === filter.kind)
        && (!filter.since || s.updatedAt >= filter.since)
        && (!filter.until || (s.createdAt ?? s.updatedAt) <= filter.until)
        && (!text || s.title.toLowerCase().includes(text) || s.summary.toLowerCase().includes(text)))
      .slice(0, Math.max(1, filter.limit ?? 30));
  }

  async history(id: string, options: SessionHistoryOptions): Promise<SessionHistory | null> {
    const found = await this.find(id);
    if (!found) return null;
    const session = toSummary(found.activity);
    const detail = options.detail ?? 'steps';
    const { events, cutAt } = await this.events(found.activity.id, found.activity.kind, detail, found.executionId);
    const all = timeline(events, detail);
    if (cutAt !== undefined) {
      all.unshift({
        who: 'agent', kind: 'notice',
        text: `The steps before stored event #${cutAt + 1} are not read here; detail 'messages' reads the whole conversation.`,
      });
    }
    if (!session.summary) {
      const said = all.findLast((item) => item.kind === 'message' && item.who !== 'user');
      if (said) session.summary = said.text.length > 400 ? `${said.text.slice(0, 400)}…` : said.text;
    }
    const items = all.filter((item) => (!options.since || !item.at || item.at >= options.since)
      && (!options.until || !item.at || item.at <= options.until));
    const end = Math.min(options.before ?? items.length, items.length);
    const first = Math.max(0, end - Math.max(1, options.limit ?? 60));
    return { session, items: items.slice(first, end), first, total: items.length };
  }

  /**
   * One session by id, without building the whole workspace overview: a
   * loaded session (also by its run's execution id), else a stored chat,
   * else a stored workflow run.
   */
  private async find(id: string): Promise<{ activity: WorkspaceActivity; executionId?: string } | undefined> {
    const snapshots = this.manager.listSessions();
    const live = snapshots.find((s) => s.id === id) ?? snapshots.find((s) => executionIdOf(s) === id);
    if (live) {
      const executionId = executionIdOf(live);
      const [head] = !executionId && this.store ? await this.store.listSessionHeads([live.id]).catch(() => []) : [];
      return {
        activity: liveActivity(live, this.manager.getSession(live.id)?.lastAssistantText(), head ? headActivity(head) : undefined),
        executionId,
      };
    }
    const [head] = this.store ? await this.store.listSessionHeads([id]).catch(() => []) : [];
    if (head) return { activity: headActivity(head) };
    const stored = (await this.manager.overview.get()).sessions.find((s) => s.id === id);
    return stored ? { activity: stored } : undefined;
  }

  private async events(
    id: string,
    kind: string,
    detail: 'messages' | 'steps',
    executionId?: string,
  ): Promise<{ events: RawEvent[]; cutAt?: number }> {
    // A workflow run's transcript is kept under its execution id.
    if (kind === 'workflow' || !this.store) return { events: this.transcript(executionId ?? id) };
    const live = this.manager.getSession(id);
    // The whole history is in the store; a live session's memory holds only
    // a recent tail, plus whatever it has not written yet.
    let stored: BufferedEvent[];
    let cutAt: number | undefined;
    if (detail === 'messages') {
      stored = await this.store.readEventsOfTypes(id, MESSAGE_EVENT_TYPES).catch(() => [] as BufferedEvent[]);
    } else {
      const [last] = await this.store.readEventTail(id, 1).catch(() => [] as BufferedEvent[]);
      const from = last ? Math.max(0, last.seq - STEP_WINDOW_EVENTS) : 0;
      stored = await this.store.readEvents(id, { afterSeq: from }).catch(() => [] as BufferedEvent[]);
      if (from > 0) cutAt = from;
    }
    const storedThrough = stored.length ? stored[stored.length - 1].seq : 0;
    const unwritten = live ? live.sseInstrumentation.exportLog().filter((b) => b.seq > storedThrough) : [];
    const events = [...stored, ...unwritten].map(fromBuffered);
    if (events.length) return { events, cutAt };
    const history = await this.store.getHistory(id).catch(() => undefined);
    // A row older than the event log still has its messages.
    if (history?.messages.length) {
      return {
        events: history.messages.map((m) => ({
          at: typeof m.timestamp === 'string' ? m.timestamp : undefined,
          type: m.role === 'user' ? 'message_user' : 'message_assistant',
          data: m,
        })),
      };
    }
    return { events: this.transcript(id) };
  }

  private transcript(id: string): RawEvent[] {
    // Ids name directories; never let one climb out of the logs.
    if (!/^[\w.-]+$/.test(id)) return [];
    const file = path.join(this.logsDir, id, 'transcript.jsonl');
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return [];
    }
    const out: RawEvent[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as { ts?: string; type?: string; data?: Record<string, unknown>; emitter?: string };
        if (r.type) out.push({ at: r.ts, type: r.type, data: r.data ?? {}, emitter: r.emitter });
      } catch { /* a torn last line */ }
    }
    return out;
  }
}

function toSummary(activity: WorkspaceActivity): SessionSummary {
  return {
    id: activity.id,
    kind: activity.kind,
    title: activity.title,
    status: activity.status,
    projectId: activity.projectId,
    taskId: activity.taskId,
    ...(activity.projectDirectory ? { projectDirectory: activity.projectDirectory } : {}),
    ...(activity.createdAt ? { createdAt: storedTimeIso(activity.createdAt) } : {}),
    updatedAt: storedTimeIso(activity.updatedAt),
    summary: activity.summary.length > 400 ? `${activity.summary.slice(0, 400)}…` : activity.summary,
  };
}

/** A stored chat's head as an activity entry; stored as running but not loaded, a restart cut it off. */
function headActivity(head: SessionHead): WorkspaceActivity {
  return {
    id: head.id,
    kind: head.kind as WorkspaceActivity['kind'],
    title: head.title,
    projectId: head.projectId,
    taskId: head.taskId,
    status: head.status === 'running' || head.status === 'waiting-input' ? 'interrupted' : head.status,
    updatedAt: head.updatedAt,
    createdAt: head.createdAt,
    summary: '',
    ...(head.projectDirectory ? { projectDirectory: head.projectDirectory } : {}),
    ...(head.parentSessionId ? { parentSessionId: head.parentSessionId } : {}),
  };
}
