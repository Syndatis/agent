/**
 * The session surface that lives in the editor area — one tab per session.
 *
 * The side panel (`SessionViewProvider`) shows a single session and is the
 * default; this is where a session goes when you want several open at once,
 * or want to drag one into its own window. All the behaviour is in
 * {@link SessionRuntime}; this only manages the panel's lifecycle.
 */
import * as vscode from 'vscode';

import type { ServerLink } from '../server-link';

import { SessionRuntime } from './session-runtime';

export const SESSION_PANEL_VIEW_TYPE = 'syndatis.session';

interface PanelState {
  sessionId: string;
}

export class SessionPanel {
  private static readonly open = new Map<string, SessionPanel>();

  /** Fired whenever any panel observes a run-status change. */
  private static readonly _onDidChangeSessions = new vscode.EventEmitter<void>();
  static readonly onDidChangeSessions = SessionPanel._onDidChangeSessions.event;

  private readonly disposables: vscode.Disposable[] = [];
  private readonly runtime: SessionRuntime;
  private disposed = false;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    link: ServerLink,
    extensionUri: vscode.Uri,
    readonly sessionId: string,
  ) {
    SessionPanel.open.set(sessionId, this);
    this.runtime = new SessionRuntime(link, extensionUri, sessionId);

    this.disposables.push(
      this.runtime.onDidChangeStatus(() => SessionPanel._onDidChangeSessions.fire()),
      this.runtime.onDidChangeTitle((title) => {
        this.panel.title = title;
      }),
      this.runtime.onDidLoadSnapshot((snapshot) => {
        this.panel.title = this.runtime.title;
        this.panel.iconPath = new vscode.ThemeIcon(
          snapshot.type === 'chat' ? 'comment-discussion' : 'type-hierarchy',
        );
      }),
    );

    this.runtime.bind(this.panel.webview);
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  /** Open (or focus) the editor tab for a session. */
  static async show(
    link: ServerLink,
    extensionUri: vscode.Uri,
    sessionId: string,
  ): Promise<SessionPanel> {
    const existing = SessionPanel.open.get(sessionId);
    if (existing) {
      existing.panel.reveal(existing.panel.viewColumn ?? vscode.ViewColumn.Active);
      return existing;
    }

    const panel = vscode.window.createWebviewPanel(
      SESSION_PANEL_VIEW_TYPE,
      'Syndatis Session',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        // Sessions stream continuously; losing the DOM on every tab switch
        // would mean rebuilding the whole transcript each time.
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
      },
    );
    return new SessionPanel(panel, link, extensionUri, sessionId);
  }

  /** Rebuild a panel restored by the workbench after a reload. */
  static revive(
    panel: vscode.WebviewPanel,
    link: ServerLink,
    extensionUri: vscode.Uri,
    state: PanelState,
  ): SessionPanel | undefined {
    if (!state?.sessionId || SessionPanel.open.has(state.sessionId)) {
      panel.dispose();
      return undefined;
    }
    return new SessionPanel(panel, link, extensionUri, state.sessionId);
  }

  static get(sessionId: string): SessionPanel | undefined {
    return SessionPanel.open.get(sessionId);
  }

  /** The session of the editor tab that has focus, if one of ours does. */
  static activeSessionId(): string | undefined {
    for (const panel of SessionPanel.open.values()) if (panel.panel.active) return panel.sessionId;
    return undefined;
  }

  static disposeAll(): void {
    for (const panel of [...SessionPanel.open.values()]) panel.panel.dispose();
    SessionPanel._onDidChangeSessions.dispose();
  }

  /**
   * Close the tab and stop its session. Runs once, whether the user closed
   * the tab (`onDidDispose`) or a command closed it (the session moved to the
   * side panel, or was deleted).
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    SessionPanel.open.delete(this.sessionId);
    this.runtime.dispose();
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    // A no-op when the tab is what is closing; otherwise it takes the tab with it.
    this.panel.dispose();
    SessionPanel._onDidChangeSessions.fire();
  }
}
