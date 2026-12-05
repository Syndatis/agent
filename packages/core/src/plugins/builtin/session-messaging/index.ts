import type { Tool } from '../../../classes/LLMExecutor.js';
import { getSessionContext } from '../../../lib/session-context.js';
import {
  getSessionMessagingProvider,
  SESSION_MESSAGING_UNAVAILABLE,
  type SessionMessageResult,
} from '../../../services/session-messaging.js';
import type { NativePlugin } from '../../types.js';
import { toolFailure } from '../tool-response.js';

/** Ability a workflow state declares to get the messaging tool. */
const SESSION_MESSAGE_ABILITY = 'session:message';

/** The tool's name, wherever it is offered. */
export const SESSION_SEND_MESSAGE_TOOL_NAME = 'session_send_message';

function refusal(result: Extract<SessionMessageResult, { ok: false }>): string {
  return toolFailure(result.reason, { code: result.code });
}

/**
 * Write to another session, in this project or another one. The sender is the
 * session that made the call — the server reads it from the session context,
 * never from these arguments — so the receiver can answer by naming it.
 *
 * Delivered like a message the user types while a session is busy: `steer`
 * puts it into the running turn (read with the next tool result), `queue`
 * delivers it when the session comes to rest, and an idle session starts a
 * turn with it. The receiver's transcript says which session wrote it.
 *
 * A project can be restricted: a session filed under one may write only to
 * sessions of that same project, and the refusal says so.
 */
export function createSessionMessagingTools(): Tool[] {
  return [{
    name: SESSION_SEND_MESSAGE_TOOL_NAME,
    description:
      'Send a message to another session — any chat, workflow run or coding-agent session you can see with ' +
      'session_list, in this project or another one. The message is delivered as if the user had typed it ' +
      'while that session was busy: mode "steer" puts it into the turn it is running now (it reads it with ' +
      'its next tool result), mode "queue" (the default) delivers it when it comes to rest, and an idle ' +
      'session starts a turn with it. It reaches that session marked as coming from you, with your session ' +
      'id, so it can answer with this same tool. Use it to hand a finding to a session working on the other ' +
      'side of it, or to ask one a question; do not use it to repeat what the user already asked, and do not ' +
      'pass a reply back and forth unless each one adds something. A project marked restricted allows ' +
      'messages only to sessions of that same project.',
    readOnly: false,
    parameters: [
      {
        name: 'to',
        type: 'string',
        description: 'The session to write to, as session_list names it.',
        required: true,
      },
      {
        name: 'message',
        type: 'string',
        description: 'The exact text to send. The receiving session sees it as a message from you.',
        required: true,
      },
      {
        name: 'mode',
        type: 'string',
        description: 'queue (default: delivered when the session comes to rest) or steer (into the turn it is running now).',
        required: false,
        enum: ['queue', 'steer'],
      },
    ],
    executor: async (args: Record<string, unknown>): Promise<string> => {
      const toSessionId = typeof args.to === 'string' ? args.to.trim() : '';
      const content = typeof args.message === 'string' ? args.message.trim() : '';
      if (!toSessionId) return toolFailure('`to` is required: the id of the session to write to (session_list shows ids).');
      if (!content) return toolFailure('`message` is required: the text to send.');
      const mode = args.mode === 'steer' ? 'steer' : 'queue';
      if (!getSessionContext()?.sessionId) return toolFailure(SESSION_MESSAGING_UNAVAILABLE, { code: 'unavailable' });
      const provider = getSessionMessagingProvider();
      if (!provider) return toolFailure(SESSION_MESSAGING_UNAVAILABLE, { code: 'unavailable' });
      const result = await provider.send({ toSessionId, content, mode });
      if (!result.ok) return refusal(result);
      return JSON.stringify({ ok: true, toSessionId: result.toSessionId, mode, hops: result.hops });
    },
  }];
}

export function createSessionMessagingPlugin(): NativePlugin {
  return {
    name: 'session-messaging',
    version: '0.1.0',
    description:
      'Write to another session — a chat, a workflow run or a coding-agent run — in this project or another. ' +
      `Tools: ${SESSION_SEND_MESSAGE_TOOL_NAME}.`,
    abilities: {
      [SESSION_MESSAGE_ABILITY]: [SESSION_SEND_MESSAGE_TOOL_NAME],
    },
    tools: createSessionMessagingTools(),
  };
}
