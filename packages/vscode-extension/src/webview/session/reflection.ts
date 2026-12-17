/**
 * Reflection chats in the session pane: a chat opened on a session that reads
 * its status and whole history and can nudge it while it runs. A reflection
 * chat names what it reflects on at the top, with a link; any other session
 * offers Reflect, and "Reflections (N)" once it has some.
 */
import type { FollowupTarget, ReflectionTarget } from '../../session-capabilities';
import { escapeHtml } from '../markdown';

/** A hand mirror, the mark of a reflection chat (the webview has no codicons). */
const MIRROR_ICON =
  '<svg class="mirror-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
  '<ellipse cx="12" cy="9" rx="6" ry="7" stroke="currentColor" stroke-width="2"/>' +
  '<path d="M12 16v6M9 22h6M9.5 6.5 12 5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

const FOLLOWUP_ICON =
  '<svg class="followup-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
  '<path d="M5 6v6a4 4 0 0 0 4 4h10" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="m15 12 4 4-4 4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** The banner over a reflection chat: what it reflects on, as a link the host opens. */
export function reflectionBannerHtml(target: ReflectionTarget): string {
  return (
    `${MIRROR_ICON}<span>Reflection on</span>` +
    `<a href="#" class="reflection-link" data-open-session="${escapeHtml(target.id)}" title="Open the session this chat reflects on">` +
    `${escapeHtml(target.title || target.id)}</a>`
  );
}

/** The banner over a followup chat: the previous session it continues from, as a link the host opens. */
export function followupBannerHtml(target: FollowupTarget): string {
  const prev = [target.connectionName || target.provider, target.model].filter(Boolean).join(' · ');
  return (
    `${FOLLOWUP_ICON}<span>Followup to</span>` +
    `<a href="#" class="reflection-link" data-open-session="${escapeHtml(target.id)}" title="Open the previous session this chat follows up on">` +
    `${escapeHtml(target.title || target.id)}</a>` +
    (prev ? `<span class="followup-meta">(${escapeHtml(prev)})</span>` : '')
  );
}

/** "Reflections (N)" beside Reflect, or nothing while there are none. */
export function reflectionsLabel(count: number): string | undefined {
  return count > 0 ? `Reflections (${count})` : undefined;
}
