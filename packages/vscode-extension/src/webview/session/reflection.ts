/**
 * Reflection chats in the session pane: a chat opened on a session that reads
 * its status and whole history and can nudge it while it runs. A reflection
 * chat names what it reflects on at the top, with a link; any other session
 * offers Reflect, and "Reflections (N)" once it has some.
 */
import { escapeHtml } from '../markdown';

/** The session a reflection chat reflects on (`metadata.reflectionOf`). */
export interface ReflectionTarget {
  id: string;
  title: string;
}

export function reflectionTargetOf(metadata: unknown): ReflectionTarget | undefined {
  const of = (metadata as { reflectionOf?: { id?: unknown; title?: unknown } } | undefined)?.reflectionOf;
  return of && typeof of.id === 'string' && of.id
    ? { id: of.id, title: typeof of.title === 'string' ? of.title : '' }
    : undefined;
}

/** A hand mirror, the mark of a reflection chat (the webview has no codicons). */
export const MIRROR_ICON =
  '<svg class="mirror-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
  '<ellipse cx="12" cy="9" rx="6" ry="7" stroke="currentColor" stroke-width="2"/>' +
  '<path d="M12 16v6M9 22h6M9.5 6.5 12 5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

/** The banner over a reflection chat: what it reflects on, as a link the host opens. */
export function reflectionBannerHtml(target: ReflectionTarget): string {
  return (
    `${MIRROR_ICON}<span>Reflection on</span>` +
    `<a href="#" class="reflection-link" data-open-session="${escapeHtml(target.id)}" title="Open the session this chat reflects on">` +
    `${escapeHtml(target.title || target.id)}</a>`
  );
}

/** "Reflections (N)" beside Reflect, or nothing while there are none. */
export function reflectionsLabel(count: number): string | undefined {
  return count > 0 ? `Reflections (${count})` : undefined;
}
