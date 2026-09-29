/**
 * The session a piece of work is running for, published per turn the way the
 * working directory and the workspace scope are, so a tool can say which
 * session did something (an activity-log entry names it) without every caller
 * threading an id through.
 *
 * Set by the server around a chat turn, a workflow run, and each tool call an
 * external coding agent makes through the knowledge MCP bridge. Persona
 * subagents run inside their parent's turn and so are attributed to it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface SessionContext {
  sessionId: string;
  /** `chat`, `workflow`, `claude-code`, `codex`, `coordinator`. */
  kind: string;
}

const store = new AsyncLocalStorage<SessionContext>();

export function runWithSessionContext<T>(context: SessionContext | undefined | null, fn: () => T): T {
  if (!context?.sessionId) return fn();
  return store.run({ sessionId: context.sessionId, kind: context.kind }, fn);
}

/** The current session, or undefined outside one. */
export function getSessionContext(): SessionContext | undefined {
  return store.getStore();
}
