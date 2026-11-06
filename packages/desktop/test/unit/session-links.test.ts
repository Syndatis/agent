/** @vitest-environment jsdom */
import { afterEach, expect, test } from 'vitest';

import { initialViewFromLinks, projectHref, readDashboardLink, readProjectLink, readSessionLink, sessionHref, updateDashboardLink, updateProjectLink, updateSessionLink } from '../../src/lib/session-links';

afterEach(() => window.history.replaceState(null, '', '/'));

test.each([
  ['', 'dashboard'], ['?session=sess_a', 'session'], ['?view=dashboard', 'dashboard'],
  ['?view=dashboard&session=sess_a', 'session'], ['?project=my-project', 'dashboard'],
])('initial view for %s is %s', (search, expected) => {
  window.history.replaceState(null, '', `/${search}`);
  expect(initialViewFromLinks()).toBe(expected);
});

test('dashboard persistence keeps project scope and the next launch on the dashboard', () => {
  window.history.replaceState(null, '', '/agent/?project=my-project&surface=desktop#anchor');
  updateDashboardLink();
  expect(readProjectLink()).toBe('my-project');
  expect(readDashboardLink()).toBe(true);
  expect(initialViewFromLinks()).toBe('dashboard');
  expect(window.location.hash).toBe('#anchor');
  updateSessionLink('sess_a');
  expect(initialViewFromLinks()).toBe('session');
  expect(readDashboardLink()).toBe(false);
});

test('session links preserve the web base path and surface and replace the current session', () => {
  window.history.replaceState(null, '', '/agent/?surface=desktop&session=old');
  expect(sessionHref('sess_child')).toBe('/agent/?surface=desktop&session=sess_child');
  window.history.replaceState(null, '', sessionHref('sess_child'));
  expect(readSessionLink()).toBe('sess_child');
});

test.each(['', '?session=', '?session=..%2Fother', '?session=javascript%3Aalert(1)'])('ignores missing or invalid session links: %s', (search) => {
  window.history.replaceState(null, '', `/${search}`);
  expect(readSessionLink()).toBeNull();
});

test('keeps the reload destination current and clears it on leaving the session', () => {
  window.history.replaceState({ screen: 'session' }, '', '/agent/?surface=desktop&session=parent');
  updateSessionLink('child');
  expect(readSessionLink()).toBe('child');
  updateSessionLink(null);
  expect(window.location.search).toBe('?surface=desktop');
  expect(window.history.state).toEqual({ screen: 'session' });
});

test('project links select the dashboard and replace the session without changing the surface or base path', () => {
  window.history.replaceState(null, '', '/agent/?surface=mobile&session=old');
  const href = projectHref('my-project');
  expect(href).toBe('/agent/?surface=mobile&project=my-project');
  window.history.replaceState(null, '', href);
  expect(readProjectLink()).toBe('my-project');
  expect(readSessionLink()).toBeNull();
  expect(sessionHref('sess_child')).toBe('/agent/?surface=mobile&session=sess_child');
  updateProjectLink('another-project');
  expect(readProjectLink()).toBe('another-project');
  updateSessionLink('sess_child');
  expect(readProjectLink()).toBeNull();
  expect(readSessionLink()).toBe('sess_child');
});
