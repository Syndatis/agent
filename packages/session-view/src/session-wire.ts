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

/**
 * A file the user attached to a message (image or audio). Carried as raw
 * base64 plus a MIME type — the same shape core's `MessageImage` uses — so
 * the executor can render it into the provider's vision/audio format.
 */
export interface SessionAttachment {
  /** base64 payload, WITHOUT a `data:` URL prefix. */
  data: string;
  /** e.g. "image/png", "audio/wav". */
  mimeType: string;
  /** Original file name, when the client knew it. */
  name?: string;
}

/**
 * What `POST /api/agent-sessions/:id/messages` accepts as attachments (the
 * server's `validateAttachments` applies the same rules), for a client to
 * check before it sends.
 */
export const ATTACHMENT_LIMITS = { files: 10, fileBytes: 8 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 } as const;
export const ACCEPTED_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const ACCEPTED_AUDIO_TYPES: readonly string[] = ['audio/wav', 'audio/mpeg', 'audio/mp3', 'audio/webm', 'audio/ogg'];
export const ACCEPTED_ATTACHMENT_TYPES: readonly string[] = [...ACCEPTED_IMAGE_TYPES, ...ACCEPTED_AUDIO_TYPES];

/** Bytes a base64 string decodes to. */
export function base64Bytes(b64: string): number {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

export interface SessionMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  timestamp: string;
  thinking?: string;
  toolCalls?: SessionToolCall[];
  segments?: MessageSegment[];
  /** Images the user attached to this message (user messages only). */
  images?: SessionAttachment[];
  /** Audio clips the user attached to this message (user messages only). */
  audio?: SessionAttachment[];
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
 * A session's own facts, as `GET /api/agent-sessions/:id/info` answers them:
 * read when asked for, so the turn count is the current one.
 */
export interface SessionInfo {
  id: string;
  type: SessionType;
  startedAt: string;
  turns: number;
  /** What a turn is here: a message answered (chats), or one call to the model (workflow runs, which have no messages). */
  turnUnit: 'message' | 'model-call';
  /** What the session runs on; no `name` when the connection has since been deleted. */
  connection?: { id: string; name?: string };
  /** The coding agent that runs the session, when one does. */
  agent?: string;
  model?: string;
  effort?: string;
  project: { id: string; name: string };
  task: { id: string; name: string };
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
