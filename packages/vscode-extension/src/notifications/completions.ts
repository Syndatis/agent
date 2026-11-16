/**
 * "Finished" notifications: a top-level session that completes or fails
 * while the editor is open gets a notification with an Open button.
 *
 * The bookkeeping is the desktop's (`lib/completion-notifications.ts`): the
 * first poll is a baseline (everything finished before it is read), a
 * session's finish is shown once, sessions a run spawned and upkeep runs are
 * never shown, and the session on screen is read as it finishes. Polled
 * every 15 s while connected; `syndatis.notifyOnCompletion` turns it off.
 */
import * as vscode from 'vscode';

import type { CompletionNotice } from '../api/workspace-types';
import { logInfo } from '../log';
import type { ServerLink } from '../server-link';

export const COMPLETION_POLL_MS = 15_000;

export interface NotificationState {
  baselineAt?: string;
  read: Record<string, string>;
  unread: Record<string, CompletionNotice>;
}

export const emptyNotifications = (): NotificationState => ({ read: {}, unread: {} });

export type NotificationAction =
  | { type: 'poll'; completions: CompletionNotice[]; generatedAt: string; openId?: string }
  | { type: 'read'; id: string; at?: string }
  | { type: 'read-all' };

export function notificationReducer(state: NotificationState, action: NotificationAction): NotificationState {
  const next = { ...state, read: { ...state.read }, unread: { ...state.unread } };
  if (action.type === 'read' || action.type === 'read-all') {
    for (const id of action.type === 'read' ? [action.id] : Object.keys(next.unread)) {
      const at = action.type === 'read' ? action.at ?? next.unread[id]?.finishedAt : next.unread[id]?.finishedAt;
      if (at && (!next.read[id] || at > next.read[id])) next.read[id] = at;
      delete next.unread[id];
    }
    return next;
  }
  const baseline = !state.baselineAt;
  next.baselineAt ??= action.generatedAt;
  for (const row of action.completions) {
    if (row.parentSessionId || row.maintenance || !Number.isFinite(Date.parse(row.finishedAt))) {
      delete next.unread[row.id];
      continue;
    }
    if (baseline || row.id === action.openId || row.finishedAt <= next.baselineAt!) {
      if (!next.read[row.id] || row.finishedAt > next.read[row.id]) next.read[row.id] = row.finishedAt;
      delete next.unread[row.id];
    } else if (row.finishedAt > (next.read[row.id] ?? '') && row.finishedAt > (next.unread[row.id]?.finishedAt ?? '')) {
      next.unread[row.id] = row;
    }
  }
  return next;
}

/** What a poll made unread that was not unread before: what to announce. */
export function newlyUnread(before: NotificationState, after: NotificationState): CompletionNotice[] {
  return Object.values(after.unread).filter((row) => before.unread[row.id]?.finishedAt !== row.finishedAt);
}

export function completionMessage(row: CompletionNotice): string {
  const kind = row.kind === 'workflow' ? 'Workflow' : row.kind === 'chat' ? 'Chat' : 'Session';
  return `${kind} “${row.title || row.id}” ${row.error ? 'failed' : 'finished'}.`;
}

export class CompletionNotifier implements vscode.Disposable {
  private state = emptyNotifications();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private polling = false;
  private server: string | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly link: ServerLink,
    /** The session on screen, read as it finishes. */
    private readonly openId: () => string | undefined,
  ) {
    this.disposables.push(
      link.onDidChange(() => this.sync()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('syndatis.notifyOnCompletion')) this.sync();
      }),
    );
    this.sync();
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration('syndatis').get<boolean>('notifyOnCompletion') !== false;
  }

  private sync(): void {
    const client = this.link.client;
    const on = this.enabled() && this.link.current.status === 'connected' && !!client;
    // Another server is another history: start over with a fresh baseline.
    if (client && client.server !== this.server) {
      this.server = client.server;
      this.state = emptyNotifications();
    }
    if (on && !this.timer && !this.polling) this.schedule(0);
    if (!on && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.poll();
    }, ms);
  }

  private async poll(): Promise<void> {
    const client = this.link.client;
    if (!client || !this.enabled() || this.link.current.status !== 'connected') return;
    this.polling = true;
    try {
      // The first poll only sets the baseline; it need not fetch the whole history to do so.
      const result = await client.getSessionCompletions(this.state.baselineAt ?? new Date(Date.now() - 60_000).toISOString());
      const before = this.state;
      this.state = notificationReducer(this.state, { type: 'poll', ...result, openId: this.openId() });
      for (const row of newlyUnread(before, this.state)) void this.announce(row);
    } catch (err) {
      logInfo(`Completion poll failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.polling = false;
      if (this.enabled() && this.link.current.status === 'connected' && !this.timer) this.schedule(COMPLETION_POLL_MS);
    }
  }

  private async announce(row: CompletionNotice): Promise<void> {
    // Shown once: read as soon as it is announced.
    this.state = notificationReducer(this.state, { type: 'read', id: row.id, at: row.finishedAt });
    const show = row.error ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    const pick = await show(completionMessage(row), 'Open');
    if (pick === 'Open') await vscode.commands.executeCommand('syndatis.openSession', row.id);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
  }
}
