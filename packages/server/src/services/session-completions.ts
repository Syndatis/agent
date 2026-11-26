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

/**
 * The completion record after one stored event. A turn finishes at its `done`
 * or `turn_ended`, unless the turn was stopped (`stopped`: Stop, a dashboard
 * pause) or interrupted: that is the user taking control, not the session
 * finishing, so it is not a notice of its own.
 */
export function completionEvent(state: CompletionState, seq: number, event: SessionWireEvent): CompletionState {
  if (seq <= state.seq) return state;
  const data = event.data as { status?: string; stopped?: boolean } | undefined;
  const start = event.type === 'message_user' || (event.type === 'session_status' && data?.status === 'running');
  const end = event.type === 'done' || event.type === 'turn_ended';
  if (!start && !end) return state;
  if (start) return { ...state, seq, running: true };
  const finished = state.running && data?.stopped !== true && ['idle', 'completed', 'error'].includes(data?.status ?? '') &&
    Number.isFinite(Date.parse(event.timestamp ?? ''));
  return {
    ...state, seq, running: false,
    ...(finished ? { finishedAt: event.timestamp, error: data?.status === 'error' } : {}),
  };
}
