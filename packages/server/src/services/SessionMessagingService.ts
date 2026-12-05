/**
 * The server's half of `session_send_message`: it turns "session A writes to
 * session B" into a delivery on B through the machinery a busy chat already
 * uses (queue or steer), with A named as the sender.
 *
 * Four rules hold here, all of them server-side:
 *  - the sender is the session that made the call (the session context), never
 *    something an argument or a request names;
 *  - a project marked restricted lets its sessions write only to sessions of
 *    that same project;
 *  - a message that has been passed between sessions more than
 *    {@link SESSION_MESSAGE_MAX_HOPS} times is refused, so two agents cannot
 *    ping-pong for ever;
 *  - the same text already waiting for the receiver is not queued twice.
 */
import { getSessionContext } from '@syndatis-agent/core/lib/session-context';
import {
  SESSION_MESSAGING_UNAVAILABLE,
  setSessionMessagingProvider,
  type SessionMessageInput,
  type SessionMessageMode,
  type SessionMessageResult,
  type SessionMessagingProvider,
} from '@syndatis-agent/core/services';

import type { Session } from '../sessions/Session.js';

/** How many session-to-session sends one message may travel. */
export const SESSION_MESSAGE_MAX_HOPS = 4;
/** How long a hop count stands with no further send: a chain idle this long has ended. */
export const SESSION_MESSAGE_LEDGER_TTL_MS = 15 * 60_000;

/**
 * How far each session sits from the user's own request, by the last message
 * it received. In memory only: a restart forgets it, which is safe — the cap
 * then merely starts over.
 */
const ledger = new Map<string, { hops: number; at: number }>();

function liveLedger(now: number): void {
  for (const [id, entry] of ledger) if (now - entry.at > SESSION_MESSAGE_LEDGER_TTL_MS) ledger.delete(id);
}

/**
 * The user (or a reflection chat) wrote to this session: whatever chain reached
 * it before is over, so the next message it sends starts again at one hop.
 */
export function resetSessionMessageHops(sessionId: string): void {
  ledger.delete(sessionId);
}

/** For tests: forget every hop count. */
export function clearSessionMessageLedger(): void {
  ledger.clear();
}

/** The session interface the service needs; the server's Session satisfies it. */
export interface MessagingSession {
  id: string;
  status: string;
  getHead(): { metadata?: Record<string, unknown> } | { metadata: Record<string, unknown> };
  queuedMessages(): Array<{ content: string; from?: string; fromSessionId?: string }>;
  messageRefusal(delivery?: SessionMessageMode): string | null;
  sendMessage(content: string, attachments?: unknown, options?: Record<string, unknown>): Promise<void>;
}

export interface SessionMessagingDeps {
  getSession(id: string): MessagingSession | null;
  getOrResumeSession(id: string): Promise<MessagingSession | null>;
  /** The session a workflow execution belongs to, when it runs as one. */
  sessionIdForExecution?(executionId: string): string | null;
  dashboard?: { clearPause(id: string): Promise<void> };
  /** Project lookup, for the restricted rule. */
  project?(id: string): { id: string; name: string; restricted?: boolean } | undefined;
  log?(message: string): void;
}

/** A session's project, as its own snapshot reports it. */
export function projectIdOf(session: MessagingSession): string | undefined {
  const projectId = session.getHead().metadata?.projectId;
  return typeof projectId === 'string' && projectId ? projectId : undefined;
}

function refusal(code: Extract<SessionMessageResult, { ok: false }>['code'], reason: string): SessionMessageResult {
  return { ok: false, code, reason };
}

export function createSessionMessagingService(deps: SessionMessagingDeps): SessionMessagingProvider {
  const log = deps.log ?? ((message: string) => console.warn(message));

  /** The session that made the call, following a workflow execution id to its session. */
  async function senderFor(contextId: string): Promise<MessagingSession | null> {
    const direct = deps.getSession(contextId);
    if (direct) return direct;
    const sessionId = deps.sessionIdForExecution?.(contextId);
    if (sessionId && sessionId !== contextId) {
      const owning = deps.getSession(sessionId);
      if (owning) return owning;
    }
    return null;
  }

  function restrictedRefusal(sender: MessagingSession, receiver: MessagingSession): SessionMessageResult | null {
    const senderProject = projectIdOf(sender);
    if (!senderProject) return null;
    const project = deps.project?.(senderProject);
    if (!project?.restricted) return null;
    const receiverProject = projectIdOf(receiver);
    if (receiverProject === senderProject) return null;
    return refusal('restricted', receiverProject
      ? `The project "${project.name}" is restricted: its sessions may write only to sessions of that project, and `
        + `session ${receiver.id} belongs to another one.`
      : `The project "${project.name}" is restricted: its sessions may write only to sessions of that project, and `
        + `session ${receiver.id} belongs to no project.`);
  }

  return {
    async send(input: SessionMessageInput): Promise<SessionMessageResult> {
      const content = input.content.trim();
      if (!content) return refusal('refused_by_target', 'A message needs text.');
      const toSessionId = input.toSessionId.trim();
      const mode: SessionMessageMode = input.mode === 'steer' ? 'steer' : 'queue';

      const contextId = getSessionContext()?.sessionId;
      if (!contextId) return refusal('unavailable', SESSION_MESSAGING_UNAVAILABLE);
      const sender = await senderFor(contextId);
      if (!sender) {
        return refusal('unavailable',
          `This session cannot write to another session: the server does not know session '${contextId}' as one of its own.`);
      }
      if (toSessionId === sender.id) return refusal('self', 'A session cannot message itself.');

      // Resolved, never created: a message does not bring a session to life.
      const receiver = deps.getSession(toSessionId) ?? await deps.getOrResumeSession(toSessionId).catch(() => null);
      if (!receiver) {
        return refusal('not_found', `No session '${toSessionId}'. session_list shows the sessions you can write to.`);
      }

      // Before the receiver's own refusal: a busy foreign target answers
      // "restricted", which is the rule the caller must understand.
      const restricted = restrictedRefusal(sender, receiver);
      if (restricted) return restricted;

      const now = Date.now();
      liveLedger(now);
      const hops = (ledger.get(sender.id)?.hops ?? 0) + 1;
      if (hops > SESSION_MESSAGE_MAX_HOPS) {
        return refusal('hop_limit',
          `This message has already been passed between ${SESSION_MESSAGE_MAX_HOPS} sessions. Do not pass it on again: `
          + 'answer what you have to the session that asked, or report to the user.');
      }

      if (receiver.queuedMessages().some((queued) =>
        queued.content === content && queued.from === 'session' && queued.fromSessionId === sender.id)) {
        return refusal('duplicate', `That message is already waiting for session ${receiver.id}.`);
      }

      const targetRefusal = receiver.messageRefusal(mode);
      if (targetRefusal) return refusal('refused_by_target', targetRefusal);

      const previous = ledger.get(receiver.id);
      ledger.set(receiver.id, { hops: Math.max(hops, previous?.hops ?? 0), at: now });

      try {
        // Not awaited: an idle chat's sendMessage waits for the whole turn, and
        // the sender must not be held open for it.
        void receiver.sendMessage(content, undefined, {
          delivery: mode, from: 'session', fromSessionId: sender.id, hops,
        }).catch((error: unknown) => log(`[session-messaging] ${sender.id} → ${receiver.id} failed: ${String(error)}`));
      } catch (error) {
        return refusal('refused_by_target', error instanceof Error ? error.message : String(error));
      }

      // Written to, as by the user: a task paused on the dashboard runs again.
      void deps.dashboard?.clearPause(receiver.id).catch(() => { /* the message is queued either way */ });
      return { ok: true, toSessionId: receiver.id, hops };
    },
  };
}

/** Install the provider the tools call. The server does this at startup. */
export function registerSessionMessaging(deps: SessionMessagingDeps): SessionMessagingProvider {
  const service = createSessionMessagingService(deps);
  setSessionMessagingProvider(service);
  return service;
}
