/**
 * Closing a session's editor tab from a command (the session moved to the
 * side panel, or was deleted) closes the tab itself, not only its runtime:
 * otherwise the tab stays open with a frozen transcript and a composer that
 * sends to nobody.
 */
import { describe, expect, it, vi } from 'vitest';

import { SessionPanel } from '../../src/panels/session-panel';

import { fakeLink } from './fake-link';

function panelStub() {
  let onDispose: (() => void) | undefined;
  const bindingDispose = vi.fn();
  const panel = {
    webview: {
      options: {},
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (u: unknown) => u,
      postMessage: vi.fn(() => Promise.resolve(true)),
      onDidReceiveMessage: vi.fn(() => ({ dispose: bindingDispose })),
    },
    title: '',
    active: false,
    // A real panel tells its listeners once, on the first dispose.
    dispose: vi.fn(() => {
      const fire = onDispose;
      onDispose = undefined;
      fire?.();
    }),
    onDidDispose: vi.fn((cb: () => void) => {
      onDispose = cb;
      return { dispose: vi.fn() };
    }),
    reveal: vi.fn(),
  };
  return { panel, bindingDispose };
}

describe('SessionPanel', () => {
  it('closes its tab when a command disposes it', () => {
    const { panel, bindingDispose } = panelStub();
    SessionPanel.revive(panel as any, fakeLink(undefined) as any, { path: '/ext' } as any, { sessionId: 's1' });
    SessionPanel.get('s1')!.dispose();
    expect(panel.dispose).toHaveBeenCalledTimes(1);
    expect(bindingDispose).toHaveBeenCalled();
    expect(SessionPanel.get('s1')).toBeUndefined();
  });

  it('cleans up once when the user closes the tab', () => {
    const { panel } = panelStub();
    SessionPanel.revive(panel as any, fakeLink(undefined) as any, { path: '/ext' } as any, { sessionId: 's2' });
    panel.dispose();
    expect(SessionPanel.get('s2')).toBeUndefined();
  });
});
