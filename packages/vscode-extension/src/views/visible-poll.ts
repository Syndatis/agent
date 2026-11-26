/**
 * Refresh a tree on a timer while it is on screen and the link is up, and
 * whenever either changes. Looking at the view is also the moment to retry a
 * dead link, rather than making the user wait out the reconnect backoff.
 */
import * as vscode from 'vscode';

import type { ServerLink } from '../server-link';

export class VisiblePoll implements vscode.Disposable {
  private timer: ReturnType<typeof setInterval> | undefined;
  private visible = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly link: ServerLink,
    private readonly intervalMs: number,
    private readonly refresh: () => void,
  ) {
    this.disposables.push(
      link.onDidChange(() => {
        // The link coming up (or going down) re-decides polling: a view that
        // became visible while the link was still connecting must start.
        this.sync();
        this.refresh();
      }),
    );
  }

  /** Follow the created view's visibility. */
  attach(view: vscode.TreeView<unknown>): void {
    this.visible = view.visible;
    this.sync();
    this.disposables.push(
      view.onDidChangeVisibility((e) => {
        this.visible = e.visible;
        this.sync();
        if (!e.visible) return;
        if (this.link.current.status === 'error') void this.link.connect();
        this.refresh();
      }),
    );
  }

  private sync(): void {
    const shouldPoll = this.visible && this.link.current.status === 'connected';
    if (shouldPoll && !this.timer) {
      this.timer = setInterval(() => this.refresh(), this.intervalMs);
    } else if (!shouldPoll && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const d of this.disposables) d.dispose();
  }
}
