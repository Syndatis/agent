/**
 * The composer's decisions, kept out of the DOM code so they can be tested:
 * whether it takes a message now and how that message travels. A chat takes
 * one while it works: queued until it comes to rest, or steered into the
 * running turn. Also the strip of messages waiting to be delivered, and the
 * marks a delivered message carries in the transcript.
 */
import { senderLabel } from '@syndatis-agent/session-view';
import type { DeliveryMode, Entry, QueuedMessage, ViewState } from '@syndatis-agent/session-view';

import { escapeHtml } from '../markdown';

export interface ComposerFacts {
  /** Chats always take input; an iterative workflow only while parked at its question. */
  shown: boolean;
  /** A turn is running (or a send is on its way). */
  busy: boolean;
  /** Busy, but the session takes messages: the queue/steer switch is offered. */
  steerable: boolean;
  /** Busy and taking nothing: the input is locked until the run comes to rest. */
  locked: boolean;
  /** How a message sent now goes: set whenever the session is a chat (an idle one ignores it). */
  delivery?: DeliveryMode;
  sendLabel: string;
  placeholder: string;
}

export function composerFacts(
  state: Pick<ViewState, 'sessionType' | 'iterative' | 'awaitingInput' | 'sending' | 'status'>,
  mode: DeliveryMode,
  hasAttachments: boolean,
): ComposerFacts {
  const chat = state.sessionType === 'chat';
  const shown = chat || (state.iterative && state.awaitingInput !== undefined);
  // The optimistic send flag OR a genuinely running turn, so a restored
  // in-flight run reads as busy, and a finished run always unlocks.
  const busy = state.sending || state.status === 'running';
  const steerable = busy && chat;
  // A message with files waits for the turn to end whatever the switch says.
  const delivery: DeliveryMode | undefined = !chat ? undefined : steerable && !hasAttachments ? mode : 'queue';
  return {
    shown,
    busy,
    steerable,
    locked: busy && !chat,
    delivery,
    sendLabel: steerable ? (delivery === 'steer' ? 'Steer' : 'Queue') : busy ? 'Sending…' : 'Send',
    placeholder: steerable
      ? delivery === 'steer'
        ? 'Steer the running turn…'
        : 'Queue a message for when this turn ends…'
      : state.iterative
        ? 'Describe the next iteration…'
        : 'Send a message…',
  };
}

/** What the switch's tooltip says, so the user knows what pressing it does. */
export function steerToggleTitle(delivery: DeliveryMode | undefined, hasAttachments: boolean): string {
  if (hasAttachments) return 'A message with files is queued: it cannot be steered into the running turn.';
  return delivery === 'steer'
    ? 'Steer: the message goes into the running turn, with the next tool result. Switches back to Queue after each steered message.'
    : 'Queue: the message waits until the session comes to rest, then starts a turn of its own. Click to steer the running turn instead.';
}

/**
 * The messages a busy chat holds and has not delivered yet, each with a cross
 * to take it back while that is still possible (Claude Code keeps what it was
 * given).
 */
export function queuedStripHtml(queued: readonly QueuedMessage[]): string {
  return queued
    .map((q) => {
      const mode = q.mode === 'steer' ? 'steer' : 'queued';
      const from = senderLabel(q.from, q.fromSessionId)
        ? `<span class="delivery-badge">from ${escapeHtml(String(senderLabel(q.from, q.fromSessionId)))}</span>` : '';
      const files = q.attachments ? `<span class="queued-note">+${q.attachments} file${q.attachments === 1 ? '' : 's'}</span>` : '';
      const take = q.cancellable === false
        ? '<span class="queued-note" title="The agent already has this message: it can no longer be taken back.">sent</span>'
        : `<button class="chip-remove" data-queued-cancel="${escapeHtml(q.id)}" title="Take this message back" aria-label="Take back: ${escapeHtml(q.content.slice(0, 60))}">✕</button>`;
      return (
        `<div class="queued-item">` +
        `<span class="queued-mode ${mode}">${mode}</span>${from}` +
        `<span class="queued-text" title="${escapeHtml(q.content)}">${escapeHtml(q.content)}</span>${files}${take}` +
        `</div>`
      );
    })
    .join('');
}

/** How a delivered message reached a busy session, and whether a reflection chat sent it. */
export function deliveryBadgesHtml(entry: Extract<Entry, { kind: 'user' }>): string {
  const badges: string[] = [];
  const sender = senderLabel(entry.from, entry.fromSessionId);
  if (sender) badges.push(`<span class="delivery-badge">from ${escapeHtml(sender)}</span>`);
  if (entry.delivery === 'steer') badges.push('<span class="delivery-badge steer" title="Sent while the agent worked, into its running turn">steered in</span>');
  else if (entry.delivery === 'queue') badges.push('<span class="delivery-badge" title="Sent while the agent worked, delivered when it came to rest">sent from queue</span>');
  return badges.join('');
}
