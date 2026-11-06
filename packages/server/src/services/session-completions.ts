import type { SessionWireEvent } from '../instrumentation/event-log.js';

export interface SessionCompletion {
  id: string;
  title: string;
  kind: string;
  finishedAt: string;
  error: boolean;
  parentSessionId?: string;
  maintenance?: boolean;
}

export interface CompletionState {
  seq: number;
  running: boolean;
  finishedAt?: string;
  error: boolean;
}

export function completionEvent(state: CompletionState, seq: number, event: SessionWireEvent): CompletionState {
  if (seq <= state.seq) return state;
  const data = event.data as { status?: string } | undefined;
  const start = event.type === 'message_user' || (event.type === 'session_status' && data?.status === 'running');
  const end = event.type === 'done' || event.type === 'turn_ended';
  if (!start && !end) return state;
  if (start) return { ...state, seq, running: true };
  const finished = state.running && ['idle', 'completed', 'error'].includes(data?.status ?? '') && Number.isFinite(Date.parse(event.timestamp ?? ''));
  return {
    ...state, seq, running: false,
    ...(finished ? { finishedAt: event.timestamp, error: data?.status === 'error' } : {}),
  };
}
