/**
 * Desktop-local projection of session events: the workflow inspector.
 *
 * Everything every surface shows (the transcript, the status, the question
 * being asked, token usage, the goal, a workflow's output) belongs to
 * @syndatis-agent/session-view. This reducer keeps only what the desktop
 * inspector adds: the execution log, the graph's current and visited states,
 * the state params and workflow memory, and the error banner.
 */
import { describeToolCall, embeddedError, prettyEmitter } from '@syndatis-agent/session-view';

import type { SessionEvent } from '../lib/api';
import { prettyJson } from '../lib/format';

import type { ExecutionMessage, ExecutionMessageType } from './ExecutionLog';

export interface SessionViewState {
  execLog: ExecutionMessage[];
  currentState: string | null;
  visitedStates: Set<string>;
  stateParams: Record<string, unknown>;
  memory: Record<string, string>;
  error: string | null;
  /** First state-machine emitter; child events do not overwrite root panes. */
  rootEmitter: string | null;
}

export function initialSessionViewState(): SessionViewState {
  return {
    execLog: [],
    currentState: null,
    visitedStates: new Set(),
    stateParams: {},
    memory: {},
    error: null,
    rootEmitter: null,
  };
}

export function seedSessionViewState(
  state: SessionViewState,
  options: { currentState?: string },
): SessionViewState {
  const currentState = options.currentState ?? state.currentState;
  return {
    ...state,
    currentState,
    visitedStates: currentState
      ? new Set([...state.visitedStates, currentState])
      : state.visitedStates,
  };
}

let logSequence = 0;

function nextLogId(prefix = 'log'): string {
  logSequence += 1;
  return `${prefix}-${logSequence}`;
}

function previewToolArgs(name: string | undefined, args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const object = args as Record<string, unknown>;
  const flatten = (value: unknown): string => prettyJson(value, { indent: 0 });
  const tool = (name ?? '').toLowerCase();
  let preview = '';
  if (tool === 'shell_exec' || tool === 'execute_shell_command') preview = flatten(object.command);
  else if (tool.startsWith('fs_')) preview = flatten(object.path ?? object.pattern);
  else if (tool === 'memory_set') preview = `${flatten(object.key)} = ${flatten(object.value)}`;
  else if (tool === 'memory_remove') preview = flatten(object.key);
  else {
    const entry = Object.entries(object).find(([key, value]) => key !== 'wfDescription' && value != null);
    if (entry) preview = `${entry[0]}=${flatten(entry[1])}`;
  }
  preview = preview.replace(/\s+/g, ' ').trim();
  return preview.length > 140 ? `${preview.slice(0, 140)}…` : preview || undefined;
}

function toolLog(
  execLog: ExecutionMessage[],
  event: SessionEvent,
  rootEmitter: string | null,
): ExecutionMessage[] | null {
  const data = (event.data ?? {}) as Record<string, any>;
  const toolCall = data.toolCall as Record<string, any> | undefined;
  const emitter = event.emitter;
  const agent = emitter && rootEmitter && emitter !== rootEmitter
    ? prettyEmitter(emitter)
    : undefined;

  if (event.type === 'tool_call_requested' || event.type === 'tool_call') {
    const id = String(toolCall?.id ?? data.id ?? data.toolCallId ?? nextLogId('tool'));
    const name = String(toolCall?.name ?? data.name ?? data.toolName ?? 'tool');
    const args = toolCall?.arguments ?? data.arguments ?? data.args;
    const description = describeToolCall(name, args);
    const row: ExecutionMessage = {
      id,
      timestamp: event.timestamp ? new Date(event.timestamp) : new Date(),
      type: 'tool-call',
      content: description ?? name,
      toolPair: true,
      toolName: name,
      description,
      args,
      preview: previewToolArgs(name, args),
      resultStatus: 'pending',
      agent,
    };
    const index = execLog.findIndex((entry) => entry.toolPair && entry.id === id);
    if (index < 0) return [...execLog, row];
    const next = [...execLog];
    next[index] = { ...next[index], ...row };
    return next;
  }

  if (event.type !== 'tool_call_finished' && event.type !== 'tool_result') return null;
  const id = toolCall?.id ?? data.id ?? data.toolCallId;
  const name = toolCall?.name ?? data.name ?? data.toolName;
  const args = toolCall?.arguments ?? data.arguments;
  let index = id == null
    ? -1
    : execLog.findIndex((entry) => entry.toolPair && entry.id === String(id));
  if (index < 0 && name) {
    for (let i = execLog.length - 1; i >= 0; i -= 1) {
      if (execLog[i].toolPair && execLog[i].toolName === name && execLog[i].resultStatus === 'pending') {
        index = i;
        break;
      }
    }
  }
  const error = data.error ?? toolCall?.error;
  const result = error ?? data.result ?? data.output ?? data.content;
  if (index >= 0) {
    const next = [...execLog];
    const row = next[index];
    const rowArgs = row.args ?? args;
    // With its result a call can be labelled better (a TODO change, a refused write).
    const description = describeToolCall(row.toolName, rowArgs, { result }) ?? row.description;
    next[index] = {
      ...row,
      args: rowArgs,
      result,
      resultStatus: error == null ? 'done' : 'error',
      agent: row.agent ?? agent,
      description,
      content: description ?? row.content,
    };
    return next;
  }
  const toolName = String(name ?? 'tool');
  const description = describeToolCall(toolName, args, { result });
  return [...execLog, {
    id: String(id ?? nextLogId('tool')),
    timestamp: event.timestamp ? new Date(event.timestamp) : new Date(),
    type: 'tool-call',
    content: description ?? toolName,
    description,
    toolPair: true,
    toolName,
    args,
    result,
    resultStatus: error == null ? 'done' : 'error',
    preview: previewToolArgs(toolName, args),
    agent,
  }];
}

/** A Foreach's X-of-Y progress names its worker in `state`: it is not a transition. */
function isForeachProgress(data: Record<string, any>): boolean {
  return data.event === 'foreach_progress';
}

/** The text of an `agent_response`: a state machine sends `output`, an agent `response`, a delegating agent `result`. */
function agentResponseText(data: Record<string, any>): string {
  for (const key of ['output', 'response', 'result', 'content']) {
    if (typeof data[key] === 'string') return data[key];
  }
  return '';
}

function eventLogEntry(event: SessionEvent, rootEmitter: string | null): ExecutionMessage | null {
  const data = (event.data ?? {}) as Record<string, any>;
  const timestamp = event.timestamp ? new Date(event.timestamp) : new Date();
  const make = (
    type: ExecutionMessageType,
    content: string,
    extras: Pick<ExecutionMessage, 'preview' | 'details'> = {},
  ): ExecutionMessage => ({ id: nextLogId(), timestamp, type, content, ...extras });

  if (event.type === 'state_changed' || event.type === 'agent_progress') {
    const contextEvent = typeof data.event === 'string' && data.event.startsWith('context_')
      ? data.event
      : undefined;
    if (contextEvent) {
      const before = typeof data.originalTokens === 'number' ? data.originalTokens.toLocaleString() : '?';
      const after = typeof data.condensedTokens === 'number' ? data.condensedTokens.toLocaleString() : '?';
      return make('compaction', `Context compacted (${contextEvent.replace(/^context_/, '')})`, {
        preview: `${before} → ${after} tokens`,
        details: data,
      });
    }
    if (isForeachProgress(data)) {
      if (typeof data.state !== 'string' || typeof data.completed !== 'number') return null;
      const total = typeof data.total === 'number' ? ` of ${data.total}` : '';
      return make('info', `${data.state}: ${data.completed}${total} done`);
    }
    const next = data.toState ?? data.currentState ?? data.state;
    if (typeof next !== 'string' || !next) return null;
    const delegated = event.emitter && rootEmitter && event.emitter !== rootEmitter;
    return make('state-change', `${delegated ? `[${prettyEmitter(event.emitter!)}] ` : ''}Entered state: ${next}`, {
      preview: typeof data.transition === 'string' ? data.transition : undefined,
      details: data,
    });
  }
  if (event.type === 'human_input_required') {
    return make('human-input', String(data.prompt ?? 'Input required'), { details: data.options });
  }
  if (event.type === 'error' || event.type === 'workflow_failed') {
    return make('error', String(data.error ?? data.message ?? 'Session error'));
  }
  if (event.type === 'agent_response') {
    const content = agentResponseText(data);
    const embedded = embeddedError(content);
    if (embedded) return make('error', embedded);
    return content ? make('llm-response', content) : null;
  }
  if (event.type === 'progress' || event.type === 'notification' || event.type === 'progress_narration') {
    return make('info', String(data.message ?? data.reason ?? JSON.stringify(data)));
  }
  if (event.type === 'context_compacted') {
    return make('compaction', 'Context compacted', { details: data });
  }
  if (event.type === 'workflow_started') return make('info', 'Workflow started');
  if (event.type === 'workflow_completed' || event.type === 'done') return make('info', 'Session complete');
  return null;
}

export function applySessionEvent(state: SessionViewState, event: SessionEvent): SessionViewState {
  const data = (event.data ?? {}) as Record<string, any>;
  const pairedLog = toolLog(state.execLog, event, state.rootEmitter);
  const standaloneLog = pairedLog ? null : eventLogEntry(event, state.rootEmitter);
  const execLog = pairedLog ?? (standaloneLog ? [...state.execLog, standaloneLog] : state.execLog);

  switch (event.type) {
    case 'agent_start': {
      // The run's own agent starts first and nothing transitions into its
      // initial state; a worker or sub-workflow starting later is a child.
      const rootEmitter = state.rootEmitter ?? event.emitter ?? null;
      const initial = typeof data.initialState === 'string' ? data.initialState : '';
      if (!initial || (event.emitter && rootEmitter && event.emitter !== rootEmitter)) {
        return { ...state, execLog, rootEmitter };
      }
      return {
        ...state,
        execLog,
        rootEmitter,
        currentState: initial,
        visitedStates: new Set([...state.visitedStates, initial]),
      };
    }
    case 'state_changed':
    case 'agent_progress': {
      if (isForeachProgress(data)) return { ...state, execLog };
      const next = data.toState ?? data.currentState ?? data.state;
      const rootEmitter = state.rootEmitter ?? (typeof next === 'string' ? event.emitter ?? null : null);
      const delegated = event.emitter && rootEmitter && event.emitter !== rootEmitter;
      if (delegated || typeof next !== 'string' || !next) {
        return { ...state, execLog, rootEmitter };
      }
      return {
        ...state,
        execLog,
        rootEmitter,
        currentState: next,
        visitedStates: new Set([...state.visitedStates, next]),
        stateParams: data.stateParams && typeof data.stateParams === 'object'
          ? data.stateParams
          : data.params && typeof data.params === 'object'
            ? data.params
            : state.stateParams,
        memory: data.memory && typeof data.memory === 'object' ? data.memory : state.memory,
      };
    }
    case 'memory_snapshot':
      return data.memory && typeof data.memory === 'object'
        ? { ...state, execLog, memory: data.memory }
        : { ...state, execLog };
    case 'params_snapshot':
      return data.params && typeof data.params === 'object'
        ? { ...state, execLog, stateParams: data.params }
        : { ...state, execLog };
    case 'tool_call_finished': {
      const name = data.toolCall?.name ?? data.name;
      const args = data.toolCall?.arguments ?? data.arguments;
      if (!args || typeof args !== 'object') return { ...state, execLog };
      if (name === 'memory_clear') return { ...state, execLog, memory: {} };
      if (name !== 'memory_set' && name !== 'memory_remove') return { ...state, execLog };
      const key = String(args.key ?? '').trim();
      if (!key) return { ...state, execLog };
      const memory = { ...state.memory };
      if (name === 'memory_remove') delete memory[key];
      else memory[key] = typeof args.value === 'string' ? args.value : JSON.stringify(args.value);
      return { ...state, execLog, memory };
    }
    case 'workflow_started':
      return { ...state, execLog, error: null };
    case 'workflow_interrupted':
      return { ...state, execLog, error: typeof data.reason === 'string' ? data.reason : state.error };
    case 'error':
    case 'workflow_failed':
      return { ...state, execLog, error: String(data.error ?? data.message ?? 'Session error') };
    case 'agent_response': {
      const delegated = event.emitter && state.rootEmitter && event.emitter !== state.rootEmitter;
      if (delegated) return { ...state, execLog };
      const embedded = embeddedError(agentResponseText(data));
      return embedded ? { ...state, execLog, error: embedded } : { ...state, execLog };
    }
    default:
      return execLog === state.execLog ? state : { ...state, execLog };
  }
}
