/** Shared REST/SSE contract for every Syndatis session surface. */

export type SessionType = 'chat' | 'workflow';

export type SessionStatus =
  | 'idle'
  | 'running'
  | 'waiting-input'
  | 'completed'
  | 'interrupted'
  | 'error';

export type MessageSegment =
  | { kind: 'thinking'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'tools'; ids: string[] };

export interface SessionToolCall {
  id?: string;
  name?: string;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
}

export interface SessionMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  timestamp: string;
  thinking?: string;
  toolCalls?: SessionToolCall[];
  segments?: MessageSegment[];
}

export interface SessionSnapshot {
  id: string;
  type: SessionType;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  title?: string;
  messages?: SessionMessage[];
  currentState?: string;
  awaitingInput?: boolean;
  result?: unknown;
  error?: string;
  metadata?: Record<string, unknown>;
}

/**
 * The event set stays open because chat, workflow, editor, and instrumentation
 * producers add domain-specific names. `seq` is copied from the SSE id by
 * clients; `emitter` attributes nested agent events.
 */
export interface SessionEvent<T = unknown> {
  type: string;
  data: T;
  timestamp?: string;
  emitter?: string;
  seq?: number;
}

export function sessionKindLabel(type: SessionType, iterative = false): string {
  if (iterative) return 'Iterated workflow';
  return type === 'chat' ? 'Chat' : 'Workflow';
}
