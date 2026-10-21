/**
 * Desktop-local projection of session events.
 *
 * Transcript entries and nesting belong to @syndatis-agent/session-view. This
 * reducer owns only desktop inspector state: execution log, graph state,
 * workflow memory/params, human input, status, and output.
 */
import { describeToolCall, type HumanInputRequest, type SessionStatus } from '@syndatis-agent/session-view';

import type { SessionEvent } from '../lib/api';

import type { ExecutionMessage, ExecutionMessageType } from './ExecutionLog';

export interface SessionViewState {
  execLog: ExecutionMessage[];
  currentState: string | null;
  visitedStates: Set<string>;
  stateParams: Record<string, unknown>;
  memory: Record<string, string>;
  awaitingInput: boolean;
  humanInput: HumanInputRequest | null;
  sending: boolean;
  error: string | null;
  liveStatus: SessionStatus | null;
  /** The server has said what the status is (end of replay, or a status event): a snapshot no longer overrides it. */
  statusSettled: boolean;
  tokenUsage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    maxContextSize: number | null;
    percentage: number | null;
    model?: string;
    updatedAt: string;
  } | null;
  /** First state-machine emitter; child events do not overwrite root panes. */
  rootEmitter: string | null;
  workflowOutput: {
    output: Record<string, unknown> | null;
    successMessage: string | null;
    raw: string;
  } | null;
}

export function initialSessionViewState(): SessionViewState {
  return {
    execLog: [],
    currentState: null,
    visitedStates: new Set(),
    stateParams: {},
    memory: {},
    awaitingInput: false,
    humanInput: null,
    sending: false,
    error: null,
    liveStatus: null,
    statusSettled: false,
    tokenUsage: null,
    rootEmitter: null,
    workflowOutput: null,
  };
}

export function parseWorkflowResult(result: unknown): SessionViewState['workflowOutput'] {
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
  if (!parsed || typeof parsed !== 'object') {
    return { output: null, successMessage: null, raw: content };
  }
  const object = parsed as Record<string, unknown>;
  return {
    output: object.__output && typeof object.__output === 'object'
      ? object.__output as Record<string, unknown>
      : null,
    successMessage: typeof object.__successMessage === 'string'
      ? object.__successMessage
      : null,
    raw: content,
  };
}

export function seedSessionViewState(
  state: SessionViewState,
  options: {
    currentState?: string;
    awaitingInput?: boolean;
    result?: unknown;
    status?: SessionStatus;
  },
): SessionViewState {
  const terminalAlreadyArrived =
    state.liveStatus === 'completed'
    || state.liveStatus === 'error'
    || state.liveStatus === 'interrupted';
  // The stream may beat the snapshot: a status it already settled, or a run
  // that already ended, is newer than what the snapshot says.
  const status = terminalAlreadyArrived || state.statusSettled ? state.liveStatus : options.status ?? state.liveStatus;
  const currentState = options.currentState ?? state.currentState;
  return {
    ...state,
    currentState,
    visitedStates: currentState
      ? new Set([...state.visitedStates, currentState])
      : state.visitedStates,
    awaitingInput: options.awaitingInput ?? state.awaitingInput,
    workflowOutput: options.result !== undefined
      ? parseWorkflowResult(options.result) ?? state.workflowOutput
      : state.workflowOutput,
    liveStatus: status,
    sending: status === 'running',
  };
}

let logSequence = 0;

function nextLogId(prefix = 'log'): string {
  logSequence += 1;
  return `${prefix}-${logSequence}`;
}

export function prettyEmitter(emitter: string): string {
  const separator = emitter.lastIndexOf('__');
  return separator >= 0 ? emitter.slice(separator + 2) : emitter;
}

function previewToolArgs(name: string | undefined, args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined;
  const object = args as Record<string, unknown>;
  const flatten = (value: unknown): string => {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  };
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
    next[index] = {
      ...next[index],
      args: next[index].args ?? args,
      result,
      resultStatus: error == null ? 'done' : 'error',
      agent: next[index].agent ?? agent,
    };
    return next;
  }
  const toolName = String(name ?? 'tool');
  return [...execLog, {
    id: String(id ?? nextLogId('tool')),
    timestamp: event.timestamp ? new Date(event.timestamp) : new Date(),
    type: 'tool-call',
    content: describeToolCall(toolName, args) ?? toolName,
    toolPair: true,
    toolName,
    args,
    result,
    resultStatus: error == null ? 'done' : 'error',
    preview: previewToolArgs(toolName, args),
    agent,
  }];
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
    const content = typeof data.content === 'string' ? data.content : '';
    const embedded = embeddedAgentError(content);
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

function embeddedAgentError(content: string): string | undefined {
  if (!content) return undefined;
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    for (const key of ['__error', 'errorMessage', 'errorSummary']) {
      if (typeof parsed[key] === 'string' && parsed[key]) return parsed[key] as string;
    }
  } catch {
    // Plain assistant content is not an error.
  }
  return undefined;
}

export function applySessionEvent(state: SessionViewState, event: SessionEvent): SessionViewState {
  const data = (event.data ?? {}) as Record<string, any>;
  const pairedLog = toolLog(state.execLog, event, state.rootEmitter);
  const standaloneLog = pairedLog ? null : eventLogEntry(event, state.rootEmitter);
  const execLog = pairedLog ?? (standaloneLog ? [...state.execLog, standaloneLog] : state.execLog);

  switch (event.type) {
    case 'session_status':
      return { ...state, execLog, liveStatus: data.status, sending: data.status === 'running', statusSettled: true };
    // The end of the server's replay carries the session's actual status: a
    // replayed log alone cannot (a failed turn's error is not stored).
    case 'replay_complete':
      return typeof data.status === 'string'
        ? { ...state, liveStatus: data.status as SessionStatus, sending: data.status === 'running', statusSettled: true }
        : state;
    case 'message_user':
    case 'token':
    case 'reasoning_token':
      return { ...state, execLog, sending: true };
    case 'message_assistant':
      return { ...state, execLog, sending: false };
    case 'state_changed':
    case 'agent_progress': {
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
    case 'token_usage_updated': {
      if (data.kind === 'calibration_sample' || !data.usage || typeof data.usage !== 'object') {
        return { ...state, execLog };
      }
      const inputTokens = Number(data.usage.inputTokens ?? 0);
      const outputTokens = Number(data.usage.outputTokens ?? 0);
      const totalTokens = Number(data.usage.totalTokens ?? inputTokens + outputTokens);
      const maxContextSize = typeof data.maxContextSize === 'number' && data.maxContextSize > 0
        ? data.maxContextSize
        : null;
      const percentage = typeof data.usagePercent === 'number'
        ? data.usagePercent
        : maxContextSize ? Math.min(100, totalTokens / maxContextSize * 100) : null;
      return { ...state, execLog, tokenUsage: {
        inputTokens,
        outputTokens,
        totalTokens,
        maxContextSize,
        percentage,
        ...(typeof data.usage.model === 'string' ? { model: data.usage.model } : {}),
        updatedAt: typeof data.usage.timestamp === 'string'
          ? data.usage.timestamp
          : new Date().toISOString(),
      } };
    }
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
    case 'human_input_required':
      return { ...state, execLog, awaitingInput: true, sending: false, liveStatus: 'waiting-input', humanInput: {
        prompt: String(data.prompt ?? 'Input required'),
        options: Array.isArray(data.options) ? data.options : [],
        executionId: typeof data.executionId === 'string' ? data.executionId : '',
      } };
    case 'human_input_received':
      return { ...state, execLog, awaitingInput: false, humanInput: null, liveStatus: 'running' };
    case 'workflow_started':
      return { ...state, execLog, liveStatus: 'running', sending: true, error: null };
    case 'workflow_interrupted':
      return {
        ...state,
        execLog,
        liveStatus: 'interrupted',
        sending: false,
        awaitingInput: false,
        humanInput: null,
        error: typeof data.reason === 'string' ? data.reason : state.error,
      };
    case 'workflow_completed':
    case 'done':
      return {
        ...state,
        execLog,
        liveStatus: 'completed',
        sending: false,
        awaitingInput: false,
        humanInput: null,
        workflowOutput: data.result !== undefined
          ? parseWorkflowResult(data.result) ?? state.workflowOutput
          : state.workflowOutput,
      };
    case 'error':
    case 'workflow_failed':
      return {
        ...state,
        execLog,
        liveStatus: 'error',
        sending: false,
        awaitingInput: false,
        humanInput: null,
        error: String(data.error ?? data.message ?? 'Session error'),
      };
    case 'agent_response': {
      const delegated = event.emitter && state.rootEmitter && event.emitter !== state.rootEmitter;
      if (delegated) return { ...state, execLog };
      const embedded = embeddedAgentError(typeof data.content === 'string' ? data.content : '');
      return embedded
        ? { ...state, execLog, liveStatus: 'error', sending: false, error: embedded }
        : { ...state, execLog, sending: false };
    }
    default:
      return { ...state, execLog };
  }
}
