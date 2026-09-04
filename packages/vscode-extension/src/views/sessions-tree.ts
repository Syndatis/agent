/**
 * "Sessions" view.
 *
 * Shows LIVE sessions (in the server's memory) and PAST ones (persisted to
 * sqlite). Both matter: `/api/agent-sessions` only knows what is currently
 * loaded, so listing it alone made every earlier conversation vanish the
 * moment the server restarted — the transcripts were still on disk, just
 * nowhere in the UI. Opening a past chat rehydrates it server-side.
 *
 * Refreshed on demand, whenever a session panel sees the run's status
 * change, and on a slow poll while the view is actually visible (sessions
 * started elsewhere — the desktop app, the CLI — should show up here too).
 */
import { sessionKindLabel } from '@syndatis-agent/session-view';
import * as vscode from 'vscode';

import type {
  RecentChatSummary,
  SessionSnapshot,
  SessionStatus,
  SessionType,
} from '../api/types';
import { logError, logInfo } from '../log';
import { resolveProjectDirectory, type ServerLink } from '../server-link';

const POLL_INTERVAL_MS = 10_000;
/**
 * How far back the view lists persisted chats. Fetched globally and then
 * scoped to the open project, so this has to be well clear of the number of
 * rows actually shown — too low and a project whose chats are all older than
 * the cut-off lists nothing at all.
 */
const RECENT_CHAT_LIMIT = 250;

export class SessionItem extends vscode.TreeItem {
  constructor(
    readonly snapshot: SessionSnapshot,
    /** False for a chat reconstructed from persisted history. */
    readonly live: boolean = true,
  ) {
    super(sessionLabel(snapshot), vscode.TreeItemCollapsibleState.None);
    this.id = snapshot.id;
    this.description = sessionDescription(snapshot, live);
    this.tooltip = new vscode.MarkdownString(
      [
        `**${sessionLabel(snapshot)}**`,
        '',
        `- Type: \`${snapshot.type}\`${isIterative(snapshot) ? ' (iterative)' : ''}`,
        `- Status: \`${snapshot.status}\``,
        snapshot.currentState ? `- State: \`${snapshot.currentState}\`` : undefined,
        `- Created: ${new Date(snapshot.createdAt).toLocaleString()}`,
        live ? undefined : '- Not loaded — opening it will restore the transcript',
        `- Id: \`${snapshot.id}\``,
        snapshot.error ? `\n**Error:** ${snapshot.error}` : undefined,
      ]
        .filter((l) => l !== undefined)
        .join('\n'),
    );
    this.iconPath = sessionIcon(snapshot, live);
    // Consumed by the `when` clauses in package.json — keep the segments
    // word-delimited so `viewItem =~ /\brunning\b/` works.
    this.contextValue = `session.${snapshot.type}.${snapshot.status}.${live ? 'live' : 'past'}`;
    this.command = {
      command: 'syndatis.openSession',
      title: 'Open Session',
      arguments: [snapshot.id],
    };
  }
}

/**
 * A non-session row explaining why there are no sessions.
 *
 * This is deliberately a tree row and NOT `TreeView.message`. Assigning that
 * property from inside `getChildren` re-enters the tree refresh, which awaits
 * `getChildren` — a deadlock that left the view rendering nothing at all: no
 * rows, no welcome view, no message. It only bit when the result was empty,
 * since that was the only path assigning a non-undefined message, which is
 * what made it look intermittent. A row is plain data and cannot re-enter.
 *
 * `contextValue` deliberately does not start with `session`, so none of the
 * session context-menu entries apply to it.
 */
export class NoticeItem extends vscode.TreeItem {
  constructor(message: string, detail?: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'notice';
    this.iconPath = new vscode.ThemeIcon('info');
    this.tooltip = detail ? new vscode.MarkdownString(detail) : undefined;
  }
}

/** Either a real session or the notice explaining why there are none. */
export type SessionRow = SessionItem | NoticeItem;

export class SessionsTreeProvider
  implements vscode.TreeDataProvider<SessionRow>, vscode.Disposable
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private poll: ReturnType<typeof setInterval> | undefined;
  private visible = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly link: ServerLink) {
    this.disposables.push(
      link.onDidChange(() => {
        // Polling is gated on being connected, so the link coming up (or
        // going down) has to re-evaluate it — otherwise a view that became
        // visible while the link was still connecting never starts polling.
        this.syncPolling();
        this.refresh();
      }),
    );
  }

  /** Bind to the created view so polling can follow its visibility. */
  attach(view: vscode.TreeView<SessionRow>): void {
    this.visible = view.visible;
    this.syncPolling();
    this.disposables.push(
      view.onDidChangeVisibility((e) => {
        this.visible = e.visible;
        this.syncPolling();
        if (!e.visible) return;
        // Looking at the view is the moment to retry a dead link, rather
        // than making the user wait out the reconnect backoff.
        if (this.link.current.status === 'error') void this.link.connect();
        this.refresh();
      }),
    );
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: SessionRow): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: SessionRow): Promise<SessionRow[]> {
    if (element) return [];
    // Await the initial connection so the first render doesn't show an empty
    // list until a manual reload (the link connects asynchronously).
    const client = await this.link.ensureClient();
    if (!client) {
      logInfo(`Sessions view: not connected (${this.link.current.status}).`);
      // An empty tree is indistinguishable from "no sessions", so say which
      // it is. Without this, every failure mode looks like lost history.
      return [
        new NoticeItem(`Not connected to the Syndatis server (${this.link.current.status}).`),
      ];
    }
    try {
      // Live sessions and persisted history are separate stores; a chat can
      // be in either or both. Fetch both and merge, preferring the live
      // snapshot where they overlap since it carries the current status.
      // Each store is allowed to fail on its own: losing the live list must
      // not also hide the persisted history (and vice versa), since between
      // them they are the only record the user has that a chat ever existed.
      const [liveResult, recentResult] = await Promise.all([
        attempt('live sessions', () => client.listSessions()),
        attempt('saved chats', () => client.getRecentChats(RECENT_CHAT_LIMIT)),
      ]);
      const live = liveResult.items;
      const recent = recentResult.items;

      // Scope the list to the project the panel is open in: a chat from
      // another project's directory is noise here.
      const currentProject = resolveProjectDirectory();
      const items = new Map<string, SessionItem>();
      for (const snapshot of live) {
        if (!inProject(currentProject, projectOf(snapshot.metadata))) continue;
        items.set(snapshot.id, new SessionItem(snapshot, true));
      }
      for (const chat of recent) {
        if (items.has(chat.sessionId)) continue;
        if (!inProject(currentProject, chat.projectDirectory)) continue;
        items.set(chat.sessionId, new SessionItem(fromHistory(chat), false));
      }

      const merged = [...items.values()];
      // Newest first — the one you just started should be at the top.
      merged.sort(
        (a, b) => Date.parse(b.snapshot.createdAt) - Date.parse(a.snapshot.createdAt),
      );
      const hidden = live.length + recent.length - merged.length;
      // Always logged, not just on failure: when the list comes up short the
      // question is which of the two fetches was thin and whether scoping ate
      // the rest, and that is unanswerable after the fact.
      logInfo(
        `Sessions view: ${merged.length} shown | ${describe(liveResult)} | ` +
          `${describe(recentResult)} | project=${currentProject ?? '(none)'} | ` +
          `scoped out=${hidden} | server=${this.link.current.status}`,
      );
      if (merged.length === 0) {
        const reason = emptyReason(liveResult, recentResult, currentProject, hidden);
        return [new NoticeItem(reason, `${describe(liveResult)}\n\n${describe(recentResult)}`)];
      }
      return merged;
    } catch (err) {
      // The status bar already reports link failures; an empty tree beats an
      // error toast on every poll, but the reason belongs in the log.
      logError('Sessions view: failed to list sessions', err);
      const detail = err instanceof Error ? err.message : String(err);
      return [new NoticeItem(`Could not list sessions: ${detail}`)];
    }
  }

  private syncPolling(): void {
    const shouldPoll = this.visible && this.link.current.status === 'connected';
    if (shouldPoll && !this.poll) {
      this.poll = setInterval(() => this.refresh(), POLL_INTERVAL_MS);
    } else if (!shouldPoll && this.poll) {
      clearInterval(this.poll);
      this.poll = undefined;
    }
  }

  dispose(): void {
    if (this.poll) clearInterval(this.poll);
    this._onDidChangeTreeData.dispose();
    for (const d of this.disposables) d.dispose();
  }
}

/**
 * One of the two fetches the view merges, with the failure kept rather than
 * collapsed to an empty array — "returned nothing" and "could not ask" look
 * identical in the tree but need different fixes.
 */
export interface FetchResult<T> {
  label: string;
  items: T[];
  error?: string;
}

async function attempt<T>(label: string, run: () => Promise<T[]>): Promise<FetchResult<T>> {
  try {
    return { label, items: await run() };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logError(`Sessions view: could not fetch ${label}`, err);
    return { label, items: [], error };
  }
}

function describe(result: FetchResult<unknown>): string {
  return result.error ? `${result.label}=FAILED (${result.error})` : `${result.label}=${result.items.length}`;
}

/** Why the tree is empty, in the terms that tell the two causes apart. */
export function emptyReason(
  live: FetchResult<unknown>,
  recent: FetchResult<unknown>,
  project: string | undefined,
  hidden: number,
): string {
  if (live.error && recent.error) {
    return `Could not list sessions: ${live.label} failed (${live.error}); ${recent.label} failed (${recent.error})`;
  }
  if (live.error) return `Could not list running sessions: ${live.error}`;
  if (recent.error) return `Could not list saved chats: ${recent.error}`;
  if (live.items.length + recent.items.length === 0) {
    return 'The server reports no running sessions and no saved chats.';
  }
  return project
    ? `No sessions for ${project} — ${hidden} belong to other projects.`
    : 'No sessions yet.';
}

/** The project a live session ran in, read off its snapshot metadata. */
function projectOf(metadata: unknown): string | undefined {
  const dir = (metadata as { projectDirectory?: unknown } | undefined)?.projectDirectory;
  return typeof dir === 'string' ? dir : undefined;
}

/**
 * Whether a session belongs in the current project's list. With no project
 * open (no directory resolved) nothing is scoped out.
 *
 * Two rules earn their keep here. A chat with no recorded directory is shown
 * rather than hidden: the field was added late, so most of the back-catalogue
 * predates it, and treating "unknown provenance" as "belongs to some other
 * project" hid nearly all of a user's history behind an empty view. And a
 * chat run in a subdirectory belongs to the workspace above it — running one
 * in `<repo>/packages/foo` shouldn't drop it out of `<repo>`'s list.
 */
export function inProject(current: string | undefined, dir: string | undefined): boolean {
  if (!current) return true;
  if (!dir) return true;
  const norm = (p: string): string => p.replace(/[/\\]+$/, '');
  const [a, b] = [norm(dir), norm(current)];
  return a === b || a.startsWith(`${b}/`) || a.startsWith(`${b}\\`);
}

/**
 * Present a persisted chat as a snapshot so one renderer serves both.
 * Status is 'idle' because nothing is running — the server rebuilds the
 * session on demand when it is opened.
 */
function fromHistory(chat: RecentChatSummary): SessionSnapshot {
  return {
    id: chat.sessionId,
    type: 'chat',
    status: 'idle',
    createdAt: chat.createdAt,
    updatedAt: chat.createdAt,
    title: chat.title,
  };
}

function isIterative(s: SessionSnapshot): boolean {
  return (s.metadata as { iterative?: boolean } | undefined)?.iterative === true;
}

function sessionLabel(s: SessionSnapshot): string {
  if (s.title && s.title.trim()) return s.title.trim();
  const kind = sessionKindLabel(s.type, isIterative(s));
  return `${kind} ${s.id.slice(0, 8)}`;
}

function sessionDescription(s: SessionSnapshot, live = true): string {
  const bits: string[] = [];
  if (s.currentState) bits.push(s.currentState);
  bits.push(live ? s.status : new Date(s.createdAt).toLocaleDateString());
  return bits.join(' · ');
}

function sessionIcon(s: SessionSnapshot, live = true): vscode.ThemeIcon {
  const byStatus: Partial<Record<SessionStatus, vscode.ThemeIcon>> = {
    running: new vscode.ThemeIcon(
      'loading~spin',
      new vscode.ThemeColor('charts.blue'),
    ),
    'waiting-input': new vscode.ThemeIcon(
      'question',
      new vscode.ThemeColor('charts.yellow'),
    ),
    error: new vscode.ThemeIcon(
      'error',
      new vscode.ThemeColor('list.errorForeground'),
    ),
  };
  const hit = byStatus[s.status];
  if (hit) return hit;

  // Past chats read as history, not as something you can interrupt.
  if (!live) return new vscode.ThemeIcon('history');

  const byType: Record<SessionType, string> = {
    chat: 'comment-discussion',
    workflow: 'type-hierarchy',
  };
  const name = isIterative(s) ? 'sync' : byType[s.type];
  return s.status === 'completed'
    ? new vscode.ThemeIcon(name, new vscode.ThemeColor('charts.green'))
    : new vscode.ThemeIcon(name);
}
