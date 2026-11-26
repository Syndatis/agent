/**
 * Session events as text for a reader: the timeline `session_history`
 * returns, and the lines the dashboard's status report is written from. Both
 * read the same events (chats, Claude Code / Codex runs, workflow runs and
 * their subagents), so they share one reading of them.
 */
import type { SessionTimelineItem } from '@syndatis-agent/core/services';

import type { SessionWireEvent } from '../instrumentation/event-log.js';

/** One event, whatever store it came from. */
export interface RawEvent {
  at?: string;
  type: string;
  data: Record<string, unknown>;
  emitter?: string;
}

const MESSAGE_CHARS = 1500;
const ARG_CHARS = 160;
const RESULT_CHARS = 200;

/** The event types a `messages` timeline is built from; every other type adds nothing to it. */
export const MESSAGE_EVENT_TYPES = [
  'message_user', 'message_assistant', 'agent_message',
  'subagent_started', 'subagent_message', 'subagent_finished',
  'human_input_required', 'workflow_failed', 'workflow_interrupted', 'notice',
];

export function fromWire(event: SessionWireEvent): RawEvent {
  const data = (event.data && typeof event.data === 'object' ? event.data : { value: event.data }) as Record<string, unknown>;
  return {
    at: event.timestamp ?? (typeof data.timestamp === 'string' ? data.timestamp : undefined),
    type: event.type,
    data,
    emitter: event.emitter,
  };
}

export function fromBuffered(entry: { event: SessionWireEvent }): RawEvent {
  return fromWire(entry.event);
}

/** A value as one line of text: a string as it is, anything else as JSON, whitespace collapsed. */
export function flatText(value: unknown): string {
  const text = typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);
  return text.replace(/\s+/g, ' ').trim();
}

export function clip(value: unknown, max: number): string {
  const flat = flatText(value);
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** A tool call as one line: its narrated purpose when it has one, else its arguments. */
export function describeCall(name: string, args: unknown): string {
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

/** A timeline item as one line of a digest a model reads: `[MM-DD HH:MM] who: what`. */
export function digestLine(item: SessionTimelineItem): string {
  const parsed = item.at ? Date.parse(item.at) : NaN;
  const at = Number.isNaN(parsed) ? '' : `[${new Date(parsed).toISOString().slice(5, 16).replace('T', ' ')}] `;
  const who = item.who === 'agent' ? '' : `(${item.who}) `;
  switch (item.kind) {
    case 'message':
      return item.who === 'user' ? `${at}user: ${item.text}` : item.who === 'agent' ? `${at}assistant: ${item.text}` : `${at}${who}says: ${item.text}`;
    case 'tool':
      return `${at}${who}→ ${item.text}`;
    case 'subagent':
      return `${at}delegate "${item.who}" ${item.text}`;
    case 'step':
      return `${at}${who}step: ${item.text}`;
    default:
      return `${at}${who}notice: ${item.text}`;
  }
}
