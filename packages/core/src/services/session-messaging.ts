/**
 * Writing to another session — a chat, a workflow run or a coding-agent run,
 * in this project or another one. The sessions live on the server, so core
 * only defines the contract; the server registers the implementation at
 * startup. Without one (the CLI, tests) the tool says messaging is
 * unavailable.
 *
 * The sender is never an argument: the server takes it from the session
 * context of the call ({@link getSessionContext}), so a model cannot claim to
 * be another session and nothing a client sends can name it.
 */

/** How the message reaches a busy session: into the running turn, or when it comes to rest. */
export type SessionMessageMode = 'queue' | 'steer';

/** Why a send was refused, for callers that act on it without reading the message. */
export type SessionMessageCode =
  | 'not_found'
  | 'self'
  | 'restricted'
  | 'hop_limit'
  | 'duplicate'
  | 'refused_by_target'
  | 'unavailable';

export interface SessionMessageInput {
  /** The session to write to, as `session_list` names it. */
  toSessionId: string;
  content: string;
  mode: SessionMessageMode;
}

export type SessionMessageResult =
  | { ok: true; toSessionId: string; hops: number }
  | { ok: false; code: SessionMessageCode; reason: string };

export interface SessionMessagingProvider {
  send(input: SessionMessageInput): Promise<SessionMessageResult>;
}

let provider: SessionMessagingProvider | undefined;

export function setSessionMessagingProvider(next: SessionMessagingProvider | undefined): void {
  provider = next;
}

export function getSessionMessagingProvider(): SessionMessagingProvider | undefined {
  return provider;
}

/** Said when no server has registered a provider: a standalone CLI run has none. */
export const SESSION_MESSAGING_UNAVAILABLE = 'Cross-session messaging is not available in this session.';
