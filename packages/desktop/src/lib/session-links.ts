/**
 * A left click with no modifier: the app opens the link itself. Anything else
 * (a middle click, ctrl or cmd for a new tab) is left to the browser.
 */
export function isPlainClick(event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(value);
}

export function sessionHref(sessionId: string): string {
  const url = new URL(window.location.href);
  url.searchParams.delete('project');
  url.searchParams.set('session', sessionId);
  return `${url.pathname}${url.search}`;
}

export function readSessionLink(): string | null {
  const id = new URLSearchParams(window.location.search).get('session');
  return isSessionId(id) ? id : null;
}

export function initialViewFromLinks(sessionId = readSessionLink()): 'session' | 'dashboard' | 'map' {
  if (sessionId) return 'session';
  return new URLSearchParams(window.location.search).get('view') === 'map' ? 'map' : 'dashboard';
}

export function updateSessionLink(sessionId: string | null): void {
  const url = new URL(window.location.href);
  url.searchParams.delete('project');
  url.searchParams.delete('view');
  if (sessionId) url.searchParams.set('session', sessionId);
  else url.searchParams.delete('session');
  try { window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`); }
  catch { /* Some embedded webviews do not expose browser history. */ }
}

export function projectHref(projectId: string): string {
  const url = new URL(window.location.href);
  url.searchParams.delete('session');
  url.searchParams.set('project', projectId);
  return `${url.pathname}${url.search}`;
}

export function readProjectLink(): string | null {
  const id = new URLSearchParams(window.location.search).get('project');
  return id && /^[a-z0-9-]{1,100}$/.test(id) ? id : null;
}

export function updateProjectLink(projectId: string | null): void {
  const url = new URL(window.location.href);
  url.searchParams.delete('session');
  url.searchParams.delete('view');
  if (projectId) url.searchParams.set('project', projectId);
  else url.searchParams.delete('project');
  try { window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`); }
  catch { /* Some embedded webviews do not expose browser history. */ }
}

/** `?view=dashboard`: the dashboard was open, so a reload returns to it. */
export function readDashboardLink(): boolean {
  return new URLSearchParams(window.location.search).get('view') === 'dashboard';
}

/** The dashboard, or the research map (`?view=map`). */
export function updateDashboardLink(view: 'dashboard' | 'map' = 'dashboard'): void {
  const url = new URL(window.location.href);
  url.searchParams.delete('session');
  url.searchParams.set('view', view);
  try { window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`); }
  catch { /* Some embedded webviews do not expose browser history. */ }
}
