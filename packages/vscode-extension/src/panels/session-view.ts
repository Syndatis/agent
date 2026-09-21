/**
 * The session surface in the Syndatis side-bar container.
 *
 * A `WebviewView` is a singleton per view id, so this shows ONE session at a
 * time — opening another switches it, the way a chat sidebar behaves
 * elsewhere. Sessions that want to persist side by side go to the editor
 * area instead, via `SessionPanel`.
 *
 * The view survives being hidden: the runtime keeps streaming and re-seeds
 * the webview when it comes back, so nothing is missed.
 */
import * as vscode from 'vscode';

import type { ServerLink } from '../server-link';

import { SessionRuntime } from './session-runtime';

/**
 * The session pane.
 *
 * Note: Theia and VS Code persist which container a view lives in, keyed on
 * this id, so moving a view between containers in package.json is invisible
 * on an existing install unless the id changes with it. That is why this is
 * `chatPane` and not the older `chat`. It lives in the same container as the Sessions list
 * rather than in a container of its own: two activity-bar containers are
 * mutually exclusive in the side bar, so revealing the chat evicted the
 * list the user had just clicked in, and the list read as lost rather than
 * covered. As sibling sections both stay on screen.
 */
export const SESSION_VIEW_ID = 'syndatis.chatPane';

/**
 * Which half of the container is on screen.
 *
 * The session transcript is not one accordion section among five — it is a
 * mode. Sections would leave a live transcript sharing a narrow panel with
 * four trees, sized by whatever the saved layout happened to be. Two separate
 * activity-bar containers were worse still: only one shows at a time, so
 * opening a session evicted the list it was picked from. So: one container,
 * one icon, and an explicit switch between the two states.
 */
export const MODE_CONTEXT_KEY = 'syndatis.mode';
export type SyndatisMode = 'session' | 'config';

export async function setMode(mode: SyndatisMode): Promise<void> {
  await vscode.commands.executeCommand('setContext', MODE_CONTEXT_KEY, mode);
}

export class SessionViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private runtime: SessionRuntime | undefined;
  private runtimeDisposables: vscode.Disposable[] = [];
  /** Requested before the view existed; shown as soon as it resolves. */
  private pending: string | undefined;

  private readonly _onDidChangeStatus = new vscode.EventEmitter<void>();
  readonly onDidChangeStatus = this._onDidChangeStatus.event;

  constructor(
    private readonly link: ServerLink,
    private readonly extensionUri: vscode.Uri,
  ) {}

  /** The session currently on screen, if any. */
  get sessionId(): string | undefined {
    return this.runtime?.sessionId;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.onDidDispose(() => {
      this.view = undefined;
      // Keep the runtime: the view is recreated when the tab is reopened,
      // and rebinding is cheaper (and less lossy) than starting over.
      this.runtime?.unbind();
    });

    // A session may have been requested before this view existed, or the
    // view may be re-resolving over one we already hold.
    const target = this.pending ?? this.runtime?.sessionId;
    this.pending = undefined;
    if (target) this.attach(target);
    else this.renderEmpty();
  }

  /**
   * Show `sessionId`, switching the container into session mode.
   *
   * The switch is unconditional: loading a transcript into the half of the
   * container that is not on screen looks exactly like nothing happening.
   */
  async show(sessionId: string): Promise<void> {
    this.pending = sessionId;
    // The view only exists in session mode, so the switch has to flip before
    // anything can focus it.
    await setMode('session');
    // Resolves the view the first time. Theia and VS Code both register
    // `<viewId>.focus` for plugin views.
    try {
      await vscode.commands.executeCommand(`${SESSION_VIEW_ID}.focus`);
    } catch {
      // Older hosts may not register it; the view still binds below if it
      // already exists, it just won't come to the front.
    }
    if (!this.view) return; // resolveWebviewView will pick `pending` up
    const target = this.pending;
    this.pending = undefined;
    if (target) this.attach(target);
  }

  /**
   * Switch to session mode, leaving whatever session is already bound in
   * place (or the empty state if there is none).
   */
  async reveal(): Promise<void> {
    await setMode('session');
    try {
      await vscode.commands.executeCommand(`${SESSION_VIEW_ID}.focus`);
    } catch {
      // Same tolerance as `show`: an older host just won't bring it forward.
    }
  }

  /** Bind (or rebind) the runtime for `sessionId` to the resolved view. */
  private attach(sessionId: string): void {
    const view = this.view;
    if (!view) return;

    if (this.runtime?.sessionId !== sessionId) {
      this.disposeRuntime();
      const runtime = new SessionRuntime(this.link, this.extensionUri, sessionId);
      this.runtime = runtime;
      this.runtimeDisposables.push(
        runtime.onDidChangeStatus(() => this._onDidChangeStatus.fire()),
        runtime.onDidLoadSnapshot(() => {
          if (this.view) this.view.title = runtime.title;
        }),
        runtime.onDidChangeTitle((title) => {
          if (this.view) this.view.title = title;
        }),
      );
    }

    this.runtime!.bind(view.webview, 'view');
    view.show?.(true);
    void vscode.commands.executeCommand('setContext', 'syndatis.sessionInView', true);
  }

  private renderEmpty(): void {
    if (!this.view) return;
    this.view.webview.options = { enableScripts: true };
    this.view.webview.html = emptyState();
    this.view.title = 'Session';
  }

  /** Release the current session, e.g. after moving it to the editor. */
  clear(): void {
    this.disposeRuntime();
    this.pending = undefined;
    this.renderEmpty();
    void vscode.commands.executeCommand('setContext', 'syndatis.sessionInView', false);
    // Nothing left to show, so fall back rather than parking on a blank pane.
    void setMode('config');
  }

  private disposeRuntime(): void {
    for (const d of this.runtimeDisposables) d.dispose();
    this.runtimeDisposables = [];
    this.runtime?.dispose();
    this.runtime = undefined;
  }

  dispose(): void {
    this.disposeRuntime();
    this._onDidChangeStatus.dispose();
  }
}

function emptyState(): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8" />
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-descriptionForeground);
         padding: 16px; font-size: var(--vscode-font-size); }
</style>
</head>
<body>No session open. Use the gear icon above to get back to the session list.</body>
</html>`;
}
