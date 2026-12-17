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
import { serverLinkPath, type SseStream } from '@syndatis-agent/api-client';
import {
  TodoSync,
  sessionKindLabel,
  shownTodoList,
  todoCallFinished,
  type SessionAttachment,
  type TodoSyncState,
} from '@syndatis-agent/session-view';
import * as vscode from 'vscode';

import type { ReflectionSummary, SyndatisClient } from '../api/client';
import type { SessionEvent, SessionSnapshot, TodoScopeKind } from '../api/types';
import { errorText, logInfo } from '../log';
import type { LinkState, ServerLink } from '../server-link';

import { renderWebviewDocument } from './webview-document';

/**
 * Commands the webview may ask the host to run on its session. Anything else
 * a message names is ignored: the webview renders agent output, and a command
 * id taken from it unchecked would let that output drive the editor.
 */
export const WEBVIEW_SESSION_COMMANDS: ReadonlySet<string> = new Set([
  'syndatis.session.actions',
  'syndatis.session.goal',
  'syndatis.session.changeConnection',
  'syndatis.session.changeModel',
  'syndatis.session.setWorkingDirectory',
  'syndatis.session.browseFiles',
  'syndatis.session.resume',
  'syndatis.session.reflect',
  'syndatis.session.followup',
  'syndatis.openDeliverable',
]);

/** A session id the webview may ask to open (a reflection's target): nothing else is passed on. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,200}$/;

/** How often an in-progress TODO element is re-read: `stale` moves with time and nothing announces it. */
const TODO_STALE_REFRESH_MS = 5 * 60_000;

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
  /** Every runtime alive, so a command run elsewhere can tell the surfaces of a session it changed it. */
  private static readonly live = new Set<SessionRuntime>();

  /** Re-read the snapshot of `sessionId` on every surface showing it (a connection or directory changed). */
  static async refreshSnapshot(sessionId: string): Promise<void> {
    await Promise.all([...SessionRuntime.live].filter((r) => r.sessionId === sessionId).map((r) => r.reloadSnapshot()));
  }

  /** Re-read the reflections of `sessionId` on every surface showing it (one was just opened). */
  static async refreshReflections(sessionId: string): Promise<void> {
    await Promise.all([...SessionRuntime.live].filter((r) => r.sessionId === sessionId).map((r) => r.loadReflections()));
  }

  /** The snapshot a surface holds for `sessionId`, if one is open. */
  static snapshotOf(sessionId: string): SessionSnapshot | undefined {
    for (const runtime of SessionRuntime.live) if (runtime.sessionId === sessionId && runtime.snapshot) return runtime.snapshot;
    return undefined;
  }

  private subscription: SseStream | undefined;
  private events: SessionEvent[] = [];
  /** The head of `events` has been dropped; the copy no longer seeds a full transcript. */
  private truncated = false;
  private snapshot: SessionSnapshot | undefined;
  /** The reflection chats opened on this session, for the header's "Reflections (N)". */
  private reflections: ReflectionSummary[] | undefined;

  /** The session's TODO lists, kept current while the surface lives. */
  private todo: TodoSync | undefined;
  private todoState: TodoSyncState | undefined;
  /** TODO calls seen in the stream and not yet answered. */
  private readonly todoPending = new Set<string>();
  private todoTimer: ReturnType<typeof setInterval> | undefined;

  private webview: vscode.Webview | undefined;
  private webviewReady = false;
  private binding: vscode.Disposable | undefined;
  /** The snapshot is loaded and the stream is open. */
  private bootstrapped = false;
  /** A load is in flight. */
  private loading = false;
  /** Why the session could not be shown; re-posted to every webview that binds, until a load succeeds. */
  private failure: string | undefined;
  /** The client the stream and the TODO lists run on. */
  private streamClient: SyndatisClient | undefined;
  private readonly linkListener: vscode.Disposable;
  private disposed = false;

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
  ) {
    SessionRuntime.live.add(this);
    this.linkListener = link.onDidChange((state) => this.onLinkChange(state));
  }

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

    // A failure with the link still down is told again on `ready`; with the
    // link back, binding is a retry.
    if (!this.bootstrapped && !this.loading && (!this.failure || this.link.client)) void this.bootstrap();
  }

  /** Stop rendering, but keep streaming so nothing is missed while hidden. */
  unbind(): void {
    this.binding?.dispose();
    this.binding = undefined;
    this.webview = undefined;
    this.webviewReady = false;
  }

  /**
   * Load the snapshot, seed the webview and open the stream. A failure is
   * shown and kept: the next webview to bind is told again, and the load is
   * retried when the link comes up.
   */
  private async bootstrap(): Promise<void> {
    const client = this.link.client;
    if (!client) {
      this.fail('Not connected to a Syndatis server.');
      return;
    }

    this.loading = true;
    let snapshot: SessionSnapshot;
    try {
      snapshot = await client.getSession(this.sessionId);
    } catch (err) {
      this.loading = false;
      logInfo(`Session ${this.sessionId}: snapshot failed: ${errorText(err)}`);
      this.fail(`Could not load session: ${errorText(err)}`);
      return;
    }
    this.loading = false;
    if (this.disposed) return;
    this.snapshot = snapshot;
    this.failure = undefined;
    this.bootstrapped = true;
    this.streamClient = client;
    logInfo(`Session ${this.sessionId}: snapshot loaded (${snapshot.messages?.length ?? (snapshot.metadata as { messageCount?: number } | undefined)?.messageCount ?? 0} messages, status ${snapshot.status}).`);
    this._onDidLoadSnapshot.fire(snapshot);
    this.seed();

    this.subscribe(client);
    this.startTodo(client);
    void this.loadReflections();
  }

  private fail(message: string): void {
    this.failure = message;
    this.post({ type: 'fatal', message });
  }

  /**
   * Follow the link: a surface that could not load retries once the link is
   * up, and one streaming from a server or key the link has moved off starts
   * over on the new client. A reconnect to the same server keeps the stream,
   * which resumes on its own from the last event it saw.
   */
  private onLinkChange(state: LinkState): void {
    if (this.disposed || state.status !== 'connected') return;
    if (!this.bootstrapped) {
      if (!this.loading) void this.bootstrap();
      return;
    }
    if (this.streamClient && !this.streamClient.sameServerAs(state.client)) {
      logInfo(`Session ${this.sessionId}: the link moved to ${state.client.server}; reloading the session there.`);
      this.stopStreaming();
      this.events = [];
      this.truncated = false;
      void this.bootstrap();
    }
  }

  /** Close the stream and the TODO lists, keeping the surface bound. */
  private stopStreaming(): void {
    this.subscription?.close();
    this.subscription = undefined;
    this.todo?.stop();
    this.todo = undefined;
    if (this.todoTimer) clearInterval(this.todoTimer);
    this.todoTimer = undefined;
    this.streamClient = undefined;
    this.bootstrapped = false;
  }

  /** Read the reflections opened on this session and hand them to the webview. */
  private async loadReflections(): Promise<void> {
    const client = this.link.client;
    if (!client) return;
    try {
      this.reflections = await client.listReflections(this.sessionId);
      this.post({ type: 'reflections', reflections: this.reflections });
    } catch (err) {
      // A server without reflections: the header offers Reflect alone.
      logInfo(`Session ${this.sessionId}: reflections not listed: ${errorText(err)}`);
    }
  }

  /**
   * Open the event stream. The server replays the log in outline first (a
   * finished subagent run as its start and its end, long results cut), then
   * streams. A run's steps and a cut result are read when the user asks.
   */
  private subscribe(client: SyndatisClient): void {
    this.subscription = client.subscribeSession(
      this.sessionId,
      (event) => this.onSessionEvent(event),
      // A dropped stream is not shown to the user: the session is untouched and
      // resumable, and the stream reconnects on its own. The log keeps it for
      // when live updates stop arriving.
      (err) => logInfo(`Session ${this.sessionId} stream dropped: ${errorText(err)}`),
      {
        outline: true,
        // Deleted elsewhere (the desktop app, the CLI): stop asking for it.
        onGone: (status) => {
          logInfo(`Session ${this.sessionId}: the stream answered ${status}; the session is gone.`);
          this.stopStreaming();
          this.fail('This session no longer exists on the server.');
        },
      },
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
    if (todoCallFinished(this.todoPending, event)) this.todo?.refresh();
  }

  /** Follow the session's TODO lists and hand every change to the webview. */
  private startTodo(client: SyndatisClient): void {
    if (this.todo) return;
    this.todo = new TodoSync(
      this.sessionId,
      {
        snapshot: (id) => client.getTodoSnapshot(id),
        list: (address) => client.getTodoList(address),
        subscribe: async (lists, onChange, handlers) => {
          const sub = client.subscribeTodoLists(lists, onChange, handlers);
          return () => sub.close();
        },
      },
      (state) => {
        this.todoState = state;
        this.post({ type: 'todo', state });
      },
    );
    this.todo.start();
    this.todoTimer = setInterval(() => {
      const shown = this.todoState ? shownTodoList(this.todoState) : undefined;
      if (shown?.elements.some((element) => element.status === 'in_progress')) this.todo?.refresh();
    }, TODO_STALE_REFRESH_MS);
  }

  /** Read the snapshot again and hand its metadata to the webview (connection, directory, goal). */
  private async reloadSnapshot(): Promise<void> {
    const client = this.link.client;
    if (!client) return;
    try {
      this.snapshot = await client.getSession(this.sessionId);
      this.post({ type: 'meta', snapshot: this.snapshot });
      this._onDidChangeStatus.fire();
    } catch (err) {
      logInfo(`Session ${this.sessionId}: snapshot reload failed: ${errorText(err)}`);
    }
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
   * A copy that has lost its head would show only the tail of a long run.
   */
  private seed(): void {
    if (!this.webviewReady || !this.snapshot) return;
    if (!this.truncated) {
      logInfo(`Session ${this.sessionId}: seeding webview from the host copy (${this.events.length} events).`);
      this.post({ type: 'seed', snapshot: this.snapshot, events: this.events, todo: this.todoState, reflections: this.reflections });
      return;
    }
    const client = this.link.client;
    if (!client) {
      this.post({ type: 'seed', snapshot: this.snapshot, events: this.events, todo: this.todoState, reflections: this.reflections });
      return;
    }
    logInfo(`Session ${this.sessionId}: host copy truncated; seeding the snapshot and replaying from the server.`);
    this.post({ type: 'seed', snapshot: this.snapshot, events: [], todo: this.todoState, reflections: this.reflections });
    this.subscription?.close();
    this.subscription = undefined;
    this.events = [];
    this.truncated = false;
    this.streamClient = client;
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
        if (this.failure) this.post({ type: 'fatal', message: this.failure });
        else this.seed();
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
        // How a busy chat takes it: queued until it comes to rest, or steered into the running turn.
        const delivery = message.delivery === 'queue' || message.delivery === 'steer' ? message.delivery : undefined;
        // Echoed back on failure, so the webview takes its echo out and gives the text back.
        const sendId = typeof message.sendId === 'string' ? message.sendId : undefined;
        // Never drop a send silently: the webview has already echoed the
        // message and locked its composer, so a silent return leaves it
        // "Sending…" for ever with nothing on the server. A link without a
        // client is an error the user has to see, like any other.
        if (!client) {
          logInfo(`Session ${this.sessionId}: send refused — link state is '${this.link.current.status}'.`);
          this.reportActionError('send message', new Error(`not connected to the server (${this.link.current.status})`), { action: 'send', sendId });
          return;
        }
        logInfo(
          `Session ${this.sessionId}: sending ${content.length} chars` +
            (attachments.length ? ` with ${attachments.length} attachment(s)` : '') +
            (delivery ? ` (${delivery})` : '') +
            '.',
        );
        try {
          if (delivery) await client.sendMessage(this.sessionId, content, attachments, undefined, delivery);
          else await client.sendMessage(this.sessionId, content, attachments);
          logInfo(`Session ${this.sessionId}: send accepted.`);
          this.post({ type: 'sent', sendId });
        } catch (err) {
          logInfo(`Session ${this.sessionId}: send failed: ${errorText(err)}`);
          this.reportActionError('send message', err, { action: 'send', sendId });
        }
        return;
      }

      case 'open-session': {
        // The session a reflection chat reflects on, from its banner.
        const id = String(message.id ?? '');
        if (!SESSION_ID.test(id)) return;
        await vscode.commands.executeCommand('syndatis.openSessionInEditor', id);
        return;
      }

      case 'cancel-queued': {
        // Take back a message the busy chat has not delivered yet; the stream
        // reports it gone (`message_unqueued`).
        const queueId = String(message.id ?? '');
        if (!client || !queueId) return;
        try {
          await client.cancelQueuedMessage(this.sessionId, queueId);
        } catch (err) {
          // Usually delivered a moment ago: say so, without touching the composer.
          vscode.window.showWarningMessage(`Syndatis: could not take the message back — ${errorText(err)}`);
        }
        return;
      }

      case 'input': {
        // The webview has already taken the form down: a failure has to put it back.
        if (!client) {
          this.reportActionError('submit input', new Error(`not connected to the server (${this.link.current.status})`), { action: 'input' });
          return;
        }
        try {
          await client.provideInput(
            this.sessionId,
            // A question that takes several options is answered with all of them.
            Array.isArray(message.options) ? message.options.map(String) : String(message.option ?? ''),
            (message.params ?? undefined) as Record<string, unknown> | undefined,
          );
        } catch (err) {
          this.reportActionError('submit input', err, { action: 'input' });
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

      case 'open-server-link': {
        // A deliverable or artifact link from a message names the server's
        // own address (127.0.0.1 by default). It is opened on the address
        // this editor reaches the server by, and asExternalUri maps a
        // loopback server through a remote editor's port proxy.
        const path = serverLinkPath(String(message.url ?? ''));
        if (!client || path === null) return;
        const external = await vscode.env.asExternalUri(vscode.Uri.parse(client.linkUrl(path)));
        await vscode.env.openExternal(external);
        return;
      }

      case 'detach':
        // The webview's "open in editor" affordance.
        await vscode.commands.executeCommand('syndatis.openSessionInEditor', this.sessionId);
        return;

      case 'load-run': {
        // A subagent run the outline replay left closed: its steps, read now.
        const runId = String(message.runId ?? '');
        const from = Number(message.from);
        const to = Number(message.to);
        if (!client || !runId || !Number.isInteger(from) || !Number.isInteger(to)) return;
        try {
          const { events, omitted } = await client.getRunEvents(this.sessionId, runId, from, to);
          this.post({ type: 'run-loaded', runId, events, omitted });
        } catch (err) {
          this.post({ type: 'run-failed', runId, message: errorText(err) });
        }
        return;
      }

      case 'load-event': {
        // A tool result or argument the outline cut short, read whole.
        const seq = Number(message.seq);
        if (!client || !Number.isInteger(seq) || seq < 1) return;
        try {
          const { event } = await client.getSessionEvent(this.sessionId, seq);
          this.post({ type: 'event-loaded', seq, event });
        } catch (err) {
          this.post({ type: 'event-failed', seq, message: errorText(err) });
        }
        return;
      }

      case 'todo-select': {
        const scope = String(message.scope ?? '');
        if (scope === 'session' || scope === 'task' || scope === 'project') this.todo?.select(scope as TodoScopeKind);
        return;
      }

      case 'todo-refresh':
        this.todo?.refresh();
        return;

      case 'command': {
        const command = String(message.command ?? '');
        if (!WEBVIEW_SESSION_COMMANDS.has(command)) {
          logInfo(`Session ${this.sessionId}: refused webview command '${command}'.`);
          return;
        }
        // The webview's view of the goal is newer than the snapshot's: it
        // follows `goal_updated` events.
        await vscode.commands.executeCommand(command, this.sessionId, { goal: message.goal });
        return;
      }
    }
  }

  /** `context` says which webview action failed, so it can undo what it did ahead of the answer. */
  private reportActionError(action: string, err: unknown, context: { action?: 'send' | 'input'; sendId?: string } = {}): void {
    const detail = errorText(err);
    // Re-enable the composer — the webview optimistically locked it.
    this.post({ type: 'action-failed', message: detail, ...context });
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
    this.disposed = true;
    SessionRuntime.live.delete(this);
    this.linkListener.dispose();
    this.stopStreaming();
    this.binding?.dispose();
    this.binding = undefined;
    this.webview = undefined;
    this._onDidChangeStatus.dispose();
    this._onDidLoadSnapshot.dispose();
    this._onDidChangeTitle.dispose();
  }
}

function sessionTitle(snapshot: SessionSnapshot): string {
  if (snapshot.title?.trim()) return snapshot.title.trim();
  const iterative =
    (snapshot.metadata as { iterative?: boolean } | undefined)?.iterative === true;
  return sessionKindLabel(snapshot.type, iterative);
}
