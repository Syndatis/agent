/**
 * Everything a session surface needs, independent of where it is rendered.
 *
 * A session can be shown in the side panel (a `WebviewView`, one at a time)
 * or as an editor tab (a `WebviewPanel`, one per session). Those two host
 * objects have different lifecycles but identical needs — fetch the
 * snapshot, stream events, relay composer actions — so the behaviour lives
 * here and each surface just binds a `Webview` to it.
 *
 * Division of labour is unchanged: the extension host owns every byte of
 * network traffic, the webview owns rendering, and raw `SessionEvent`s cross
 * `postMessage` untouched.
 *
 * The runtime keeps its own bounded copy of the event log, so a webview that
 * is torn down and rebuilt — a hidden view, a window reload, a panel moved
 * between surfaces — re-seeds without replaying from the server.
 */
import { sessionKindLabel, type SessionAttachment } from '@syndatis-agent/session-view';
import * as vscode from 'vscode';

import type { SseSubscription } from '../api/sse';
import type { SessionEvent, SessionSnapshot } from '../api/types';
import { logInfo } from '../log';
import type { ServerLink } from '../server-link';

import { renderWebviewDocument } from './webview-document';

/** Which surface a runtime is rendered on; drives surface-specific CSS. */
export type SessionSurface = 'view' | 'panel';

/**
 * Beyond this the oldest events are dropped from the host's copy. A webview
 * re-seeded from a copy that has lost its head would show only the tail of a
 * long run — every earlier delegation gone — so once the copy is truncated a
 * re-seed replays from the server instead (see `seed`).
 */
const MAX_BUFFERED_EVENTS = 2000;

/** Events that can move a session between statuses. */
const STATUS_EVENTS = new Set([
  'done',
  'error',
  'workflow_started',
  'workflow_completed',
  'workflow_interrupted',
  'workflow_failed',
  'agent_response',
  'human_input_required',
  'human_input_received',
  // The end of the replay carries the session's actual status.
  'replay_complete',
  // Not a status change, but the Sessions view shows titles — nudge it to
  // repaint when an auto/generated title lands mid-session.
  'title_updated',
]);

export class SessionRuntime {
  private subscription: SseSubscription | undefined;
  private events: SessionEvent[] = [];
  /** The head of `events` has been dropped; the copy no longer seeds a full transcript. */
  private truncated = false;
  private snapshot: SessionSnapshot | undefined;

  private webview: vscode.Webview | undefined;
  private webviewReady = false;
  private binding: vscode.Disposable | undefined;
  private bootstrapped = false;

  private readonly _onDidChangeStatus = new vscode.EventEmitter<void>();
  /** Fires when the run's status may have changed, for the Sessions view. */
  readonly onDidChangeStatus = this._onDidChangeStatus.event;

  private readonly _onDidLoadSnapshot = new vscode.EventEmitter<SessionSnapshot>();
  /** Fires once the snapshot arrives, so a host can set its title/icon. */
  readonly onDidLoadSnapshot = this._onDidLoadSnapshot.event;
  private readonly _onDidChangeTitle = new vscode.EventEmitter<string>();
  /**
   * Fires when the session is titled mid-run. A chat is titled after its
   * first turn, so a session opened in its own window before that kept the
   * generic tab title for good.
   */
  readonly onDidChangeTitle = this._onDidChangeTitle.event;

  constructor(
    private readonly link: ServerLink,
    private readonly extensionUri: vscode.Uri,
    readonly sessionId: string,
  ) {}

  get title(): string {
    return this.snapshot ? sessionTitle(this.snapshot) : 'Syndatis Session';
  }

  /**
   * Render into `webview` and start (or continue) streaming. Rebinding to a
   * different webview moves the session between surfaces without dropping
   * the SSE subscription or the buffered transcript.
   */
  bind(webview: vscode.Webview, surface: SessionSurface = 'panel'): void {
    this.binding?.dispose();
    this.webview = webview;
    this.webviewReady = false;

    webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview')],
    };
    webview.html = this.render(webview, surface);
    this.binding = webview.onDidReceiveMessage((msg) => void this.onWebviewMessage(msg));
    logInfo(`Session ${this.sessionId}: bound to ${surface} webview (html ${webview.html.length} chars, bootstrapped=${this.bootstrapped}).`);

    if (!this.bootstrapped) {
      this.bootstrapped = true;
      void this.bootstrap();
    }
  }

  /** Stop rendering, but keep streaming so nothing is missed while hidden. */
  unbind(): void {
    this.binding?.dispose();
    this.binding = undefined;
    this.webview = undefined;
    this.webviewReady = false;
  }

  private async bootstrap(): Promise<void> {
    const client = this.link.client;
    if (!client) {
      this.post({ type: 'fatal', message: 'Not connected to a Syndatis server.' });
      return;
    }

    try {
      this.snapshot = await client.getSession(this.sessionId);
      logInfo(`Session ${this.sessionId}: snapshot loaded (${this.snapshot.messages?.length ?? (this.snapshot.metadata as { messageCount?: number } | undefined)?.messageCount ?? 0} messages, status ${this.snapshot.status}).`);
      this._onDidLoadSnapshot.fire(this.snapshot);
      this.seed();
    } catch (err) {
      logInfo(`Session ${this.sessionId}: snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
      this.post({
        type: 'fatal',
        message: `Could not load session: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    this.subscribe(client);
  }

  /** Open the event stream; the server replays its whole log first, then streams. */
  private subscribe(client: NonNullable<ServerLink['client']>): void {
    this.subscription = client.subscribeSession(
      this.sessionId,
      (event) => this.onSessionEvent(event),
      // A dropped stream is not shown to the user: the session is untouched and
      // resumable, so a persistent bar was pure noise. Keep it in the log for
      // when live updates genuinely stop arriving.
      (err) =>
        logInfo(
          `Session ${this.sessionId} stream dropped: ${err instanceof Error ? err.message : String(err)}`,
        ),
    );
  }

  private onSessionEvent(event: SessionEvent): void {
    this.events.push(event);
    if (this.events.length > MAX_BUFFERED_EVENTS) {
      this.events.splice(0, this.events.length - MAX_BUFFERED_EVENTS);
      this.truncated = true;
    }
    this.post({ type: 'event', event });
    if (event.type === 'title_updated') this.applyTitle(event);
    if (STATUS_EVENTS.has(event.type)) this._onDidChangeStatus.fire();
  }

  private applyTitle(event: SessionEvent): void {
    const title = (event.data as { title?: unknown } | undefined)?.title;
    if (typeof title !== 'string' || !title.trim()) return;
    // The stream opens after the snapshot resolves, so it is always here.
    if (this.snapshot) this.snapshot.title = title.trim();
    this._onDidChangeTitle.fire(this.title);
  }

  /**
   * Hand a (re)built webview the transcript. From the host's copy when that is
   * complete; otherwise from the server, by seeding the snapshot alone and
   * opening a fresh stream, whose replay from #0 delivers every event again.
   * Seen live: a session of 11k events re-seeded from a 2000-event copy showed
   * only its last delegation, with the whole earlier run missing.
   */
  private seed(): void {
    if (!this.webviewReady || !this.snapshot) return;
    if (!this.truncated) {
      logInfo(`Session ${this.sessionId}: seeding webview from the host copy (${this.events.length} events).`);
      this.post({ type: 'seed', snapshot: this.snapshot, events: this.events });
      return;
    }
    const client = this.link.client;
    if (!client) {
      this.post({ type: 'seed', snapshot: this.snapshot, events: this.events });
      return;
    }
    logInfo(`Session ${this.sessionId}: host copy truncated; seeding the snapshot and replaying from the server.`);
    this.post({ type: 'seed', snapshot: this.snapshot, events: [] });
    this.subscription?.close();
    this.subscription = undefined;
    this.events = [];
    this.truncated = false;
    this.subscribe(client);
  }

  private async onWebviewMessage(msg: unknown): Promise<void> {
    if (typeof msg !== 'object' || msg === null || !('type' in msg)) return;
    const message = msg as { type: string; [k: string]: unknown };
    const client = this.link.client;

    switch (message.type) {
      case 'ready':
        logInfo(`Session ${this.sessionId}: webview reported ready.`);
        this.webviewReady = true;
        this.seed();
        return;

      case 'send': {
        const content = String(message.content ?? '');
        // Attachment-only messages are legal: empty text with files attached.
        const attachments = Array.isArray(message.attachments)
          ? (message.attachments as SessionAttachment[]).filter(
              (a): a is SessionAttachment =>
                typeof a === 'object' && a !== null && typeof a.data === 'string' && typeof a.mimeType === 'string',
            )
          : [];
        if (!content.trim() && attachments.length === 0) return;
        // Never drop a send silently: the webview has already echoed the
        // message and locked its composer, so a silent return leaves it
        // "Sending…" for ever with nothing on the server. A link without a
        // client is an error the user has to see, like any other.
        if (!client) {
          logInfo(`Session ${this.sessionId}: send refused — link state is '${this.link.current.status}'.`);
          this.reportActionError('send message', new Error(`not connected to the server (${this.link.current.status})`));
          return;
        }
        logInfo(
          `Session ${this.sessionId}: sending ${content.length} chars` +
            (attachments.length ? ` with ${attachments.length} attachment(s)` : '') +
            '.',
        );
        try {
          await client.sendMessage(this.sessionId, content, attachments);
          logInfo(`Session ${this.sessionId}: send accepted.`);
        } catch (err) {
          logInfo(`Session ${this.sessionId}: send failed: ${err instanceof Error ? err.message : String(err)}`);
          this.reportActionError('send message', err);
        }
        return;
      }

      case 'input': {
        if (!client) return;
        try {
          await client.provideInput(
            this.sessionId,
            String(message.option ?? ''),
            (message.params ?? undefined) as Record<string, unknown> | undefined,
          );
        } catch (err) {
          this.reportActionError('submit input', err);
        }
        return;
      }

      case 'interrupt': {
        if (!client) return;
        try {
          await client.interruptSession(this.sessionId, 'Interrupted from the editor');
        } catch (err) {
          this.reportActionError('interrupt the session', err);
        }
        return;
      }

      case 'compact': {
        if (!client) return;
        try {
          const result = await client.compactSession(this.sessionId);
          vscode.window.showInformationMessage(result.message);
        } catch (err) {
          this.reportActionError('compact the context', err);
        }
        return;
      }

      case 'copy':
        await vscode.env.clipboard.writeText(String(message.text ?? ''));
        vscode.window.setStatusBarMessage('Copied to clipboard', 2000);
        return;

      case 'open-file': {
        const raw = String(message.path ?? '');
        if (!raw) return;
        try {
          const uri = raw.startsWith('/') ? vscode.Uri.file(raw) : vscode.Uri.parse(raw);
          await vscode.window.showTextDocument(uri, { preview: true });
        } catch {
          vscode.window.showWarningMessage(`Could not open ${raw}.`);
        }
        return;
      }

      case 'detach':
        // The webview's "open in editor" affordance.
        await vscode.commands.executeCommand('syndatis.openSessionInEditor', this.sessionId);
        return;
    }
  }

  private reportActionError(action: string, err: unknown): void {
    const detail = err instanceof Error ? err.message : String(err);
    // Re-enable the composer — the webview optimistically locked it.
    this.post({ type: 'action-failed', message: detail });
    vscode.window.showErrorMessage(`Syndatis: could not ${action} — ${detail}`);
  }

  private post(message: unknown): void {
    void this.webview?.postMessage(message);
  }

  private render(webview: vscode.Webview, surface: SessionSurface): string {
    const base = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(base, 'session.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(base, 'style.css'));
    return renderWebviewDocument(webview, {
      script,
      style,
      title: 'Syndatis Session',
      bodyClass: `session surface-${surface}`,
    });
  }

  dispose(): void {
    this.subscription?.close();
    this.subscription = undefined;
    this.binding?.dispose();
    this.binding = undefined;
    this.webview = undefined;
    this._onDidChangeStatus.dispose();
    this._onDidLoadSnapshot.dispose();
    this._onDidChangeTitle.dispose();
  }
}

export function sessionTitle(snapshot: SessionSnapshot): string {
  if (snapshot.title?.trim()) return snapshot.title.trim();
  const iterative =
    (snapshot.metadata as { iterative?: boolean } | undefined)?.iterative === true;
  return sessionKindLabel(snapshot.type, iterative);
}
