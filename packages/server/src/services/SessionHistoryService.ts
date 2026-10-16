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
  type SessionTimelineItem,
} from '@syndatis-agent/core/services';
import type { WorkspaceActivity } from '@syndatis-agent/session-view';

import type { BufferedEvent } from '../instrumentation/event-log.js';
import type { SessionManager } from '../sessions/SessionManager.js';

import type { ChatHistoryStore } from './ChatHistoryStore.js';

/** One event, whatever store it came from. */
interface RawEvent {
  at?: string;
  type: string;
  data: Record<string, unknown>;
  emitter?: string;
}

const MESSAGE_CHARS = 1500;
const ARG_CHARS = 160;
const RESULT_CHARS = 200;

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
    const found = (await this.manager.overview.get()).sessions.find((s) => s.id === id);
    if (!found) return null;
    const session = toSummary(found);
    const items = timeline(await this.events(id, session.kind), options.detail ?? 'steps')
      .filter((item) => (!options.since || !item.at || item.at >= options.since)
        && (!options.until || !item.at || item.at <= options.until));
    const end = Math.min(options.before ?? items.length, items.length);
    const first = Math.max(0, end - Math.max(1, options.limit ?? 60));
    return { session, items: items.slice(first, end), first, total: items.length };
  }

  private async events(id: string, kind: string): Promise<RawEvent[]> {
    const live = this.manager.getSession(id);
    if (kind !== 'workflow' && this.store) {
      // The whole history is in the store; a live session's memory holds only
      // a recent tail, plus whatever it has not written yet.
      const stored = await this.store.readEvents(id).catch(() => [] as BufferedEvent[]);
      const storedThrough = stored.length ? stored[stored.length - 1].seq : 0;
      const unwritten = live ? live.sseInstrumentation.exportLog().filter((b) => b.seq > storedThrough) : [];
      const events = [...stored, ...unwritten].map(fromBuffered);
      if (events.length) return events;
      const history = await this.store.getHistory(id).catch(() => undefined);
      // A row older than the event log still has its messages.
      if (history?.messages.length) {
        return history.messages.map((m) => ({
          at: typeof m.timestamp === 'string' ? m.timestamp : undefined,
          type: m.role === 'user' ? 'message_user' : 'message_assistant',
          data: m,
        }));
      }
    }
    return this.transcript(id);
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

function fromBuffered(entry: { event: { type: string; data: unknown; timestamp?: string; emitter?: string } }): RawEvent {
  const data = (entry.event.data && typeof entry.event.data === 'object' ? entry.event.data : { value: entry.event.data }) as Record<string, unknown>;
  return {
    at: entry.event.timestamp ?? (typeof data.timestamp === 'string' ? data.timestamp : undefined),
    type: entry.event.type,
    data,
    emitter: entry.event.emitter,
  };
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
    ...(activity.createdAt ? { createdAt: iso(activity.createdAt) } : {}),
    updatedAt: iso(activity.updatedAt),
    summary: activity.summary.length > 400 ? `${activity.summary.slice(0, 400)}…` : activity.summary,
  };
}

/** The stores write `2026-09-29 16:17:38.588` (UTC) as well as ISO. */
function iso(value: string): string {
  const parsed = Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
}

function clip(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** A tool call as one line: its narrated purpose when it has one, else its arguments. */
function describeCall(name: string, args: unknown): string {
  const record = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined;
  if (typeof record?.wfDescription === 'string') return `${name}: ${clip(record.wfDescription, ARG_CHARS)}`;
  // Codex relays an MCP call as its whole item: name the tool it called.
  if (record?.type === 'mcp_tool_call' && typeof record.tool === 'string') return `${record.tool}(${clip(record.arguments ?? '', ARG_CHARS)})`;
  if (typeof record?.description === 'string' && typeof record.command === 'string') {
    return `${name}: ${clip(record.description, ARG_CHARS)} (${clip(record.command, 80)})`;
  }
  return `${name}(${clip(args ?? '', ARG_CHARS)})`;
}

/**
 * Events → what a reader wants: who said what, and (for `steps`) which tools
 * ran with what outcome, which states a workflow moved through, and what its
 * subagents did. A tool's result is folded into its call's line.
 */
export function timeline(events: RawEvent[], detail: 'messages' | 'steps'): SessionTimelineItem[] {
  const steps = detail === 'steps';
  const items: SessionTimelineItem[] = [];
  const calls = new Map<string, SessionTimelineItem>();
  const runs = new Map<string, string>();
  // A workflow's own agent speaks as its root emitter; anything else is nested.
  const rootEmitter = events.find((e) => e.emitter && (e.type === 'agent_start' || e.type === 'agent_progress'))?.emitter;
  const whoOf = (e: RawEvent) => (!e.emitter || e.emitter === rootEmitter || e.emitter === 'LLM Executor' ? 'agent' : e.emitter);
  const runLabel = (d: Record<string, unknown>) =>
    runs.get(String(d.runId ?? '')) ?? String(d.personaName ?? d.personaId ?? 'subagent');
  const push = (item: SessionTimelineItem) => items.push(item);
  const addCall = (e: RawEvent, who: string, id: unknown, name: unknown, args: unknown) => {
    if (!steps) return;
    const item: SessionTimelineItem = { at: e.at, who, kind: 'tool', text: describeCall(String(name ?? 'tool'), args) };
    push(item);
    if (id !== undefined) calls.set(String(id), item);
  };
  const addResult = (id: unknown, result: unknown, error: unknown) => {
    const item = id !== undefined ? calls.get(String(id)) : undefined;
    if (!item) return;
    item.text += error !== undefined && error !== null && error !== ''
      ? ` → error: ${clip(error, RESULT_CHARS)}`
      : ` → ok${result !== undefined && result !== '' ? `: ${clip(result, RESULT_CHARS)}` : ''}`;
  };

  for (const e of events) {
    const d = e.data;
    switch (e.type) {
      case 'message_user':
        push({ at: e.at, who: 'user', kind: 'message', text: clip(d.content, MESSAGE_CHARS) });
        break;
      case 'message_assistant':
      case 'agent_message':
        if (clip(d.content, 1)) push({ at: e.at, who: whoOf(e), kind: 'message', text: clip(d.content, MESSAGE_CHARS) });
        break;
      case 'tool_call':
        addCall(e, whoOf(e), d.id, d.name, d.arguments);
        break;
      case 'tool_call_requested':
        addCall(e, whoOf(e), d.id, d.name, d.arguments);
        break;
      case 'tool_result':
        addResult(d.id, d.result, d.error);
        break;
      case 'tool_call_finished': {
        const call = (d.toolCall ?? {}) as Record<string, unknown>;
        addResult(call.id ?? d.id, d.result ?? d.content, d.error);
        break;
      }
      case 'subagent_started': {
        const label = String(d.personaName ?? d.personaId ?? 'subagent');
        if (d.runId !== undefined) runs.set(String(d.runId), label);
        push({ at: e.at, who: label, kind: 'subagent', text: `started: ${clip(d.instruction, 300)}` });
        break;
      }
      case 'subagent_message':
        if (clip(d.content, 1)) push({ at: e.at, who: runLabel(d), kind: 'message', text: clip(d.content, MESSAGE_CHARS) });
        break;
      case 'subagent_tool_call':
        addCall(e, runLabel(d), d.id, d.name, d.arguments);
        break;
      case 'subagent_tool_result':
        addResult(d.id, d.result, d.error);
        break;
      case 'subagent_transition':
        if (steps && d.to) push({ at: e.at, who: runLabel(d), kind: 'step', text: `→ ${String(d.to)}` });
        break;
      case 'subagent_finished':
        push({ at: e.at, who: runLabel(d), kind: 'subagent', text: d.ok === true ? 'finished' : `failed: ${clip(d.error ?? 'unknown error', 300)}` });
        break;
      case 'agent_start':
        if (steps) push({ at: e.at, who: whoOf(e), kind: 'step', text: `started${d.initialState ? ` in ${String(d.initialState)}` : ''}` });
        break;
      case 'agent_progress':
        if (steps && d.toState) {
          push({ at: e.at, who: whoOf(e), kind: 'step', text: `${String(d.fromState ?? '')} → ${String(d.toState)}${d.transition ? ` (${String(d.transition)})` : ''}` });
        }
        break;
      case 'agent_response':
        if (steps && d.finalState) push({ at: e.at, who: whoOf(e), kind: 'step', text: `finished at ${String(d.finalState)}` });
        break;
      case 'human_input_required':
        push({ at: e.at, who: 'agent', kind: 'notice', text: `asked the user: ${clip(d.prompt, 300)}` });
        break;
      case 'error':
      case 'workflow_failed':
        push({ at: e.at, who: 'agent', kind: 'notice', text: `error: ${clip(d.error ?? d.message, 300)}` });
        break;
      case 'workflow_interrupted':
        push({ at: e.at, who: 'agent', kind: 'notice', text: `interrupted${d.reason ? `: ${clip(d.reason, 200)}` : ''}` });
        break;
      case 'notice':
        push({ at: e.at, who: 'agent', kind: 'notice', text: clip(d.message, 300) });
        break;
      case 'prompt_execution_error':
        if (steps) push({ at: e.at, who: whoOf(e), kind: 'notice', text: clip(d.error ?? d.message, 300) });
        break;
      default:
        break;
    }
  }
  return items;
}
