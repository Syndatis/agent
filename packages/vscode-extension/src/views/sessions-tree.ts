/**
 * "Sessions" view: project → task → session.
 *
 * Shows LIVE sessions (in the server's memory) and PAST ones (persisted to
 * sqlite). Both matter: `/api/agent-sessions` only knows what is currently
 * loaded, so listing it alone made every earlier conversation vanish the
 * moment the server restarted — the transcripts were still on disk, just
 * nowhere in the UI. Opening a past chat rehydrates it server-side.
 *
 * The view is no longer scoped to the open folder. A project is the user's
 * own grouping and a DIRECTORY IS NOT A PROJECT, so filtering by the folder
 * hid chats that belonged here and showed ones that did not; the directory
 * survives as each session row's description, where it informs without
 * deciding anything.
 *
 * Refreshed on demand, whenever a session panel sees the run's status
 * change, and on a slow poll while the view is actually visible (sessions
 * started elsewhere — the desktop app, the CLI — should show up here too).
 */
import * as os from 'os';
import * as path from 'path';

import { sessionKindLabel } from '@syndatis-agent/session-view';
import * as vscode from 'vscode';

import type {
  Project,
  RecentChatSummary,
  SessionSnapshot,
  SessionStatus,
  SessionType,
  Task,
} from '../api/types';
import type { RecentWorkflowSummary } from '../api/workspace-types';
import { logError, logInfo } from '../log';
import type { ServerLink } from '../server-link';

import {
  GENERAL_PROJECT_ID,
  groupSessions,
  type ProjectNode,
  type ScopedSession,
  type TaskNode,
} from './session-grouping';

const POLL_INTERVAL_MS = 10_000;
/**
 * How far back the view lists persisted chats. The server caps this at 200;
 * asking for more costs nothing and documents the intent, which is "as much
 * of the back-catalogue as the endpoint will give us".
 */
const RECENT_CHAT_LIMIT = 250;
/**
 * How many persisted workflow runs the view lists. A restart leaves them out
 * of the live list, and an interrupted run is only resumable from where the
 * user can see it.
 */
const RECENT_WORKFLOW_LIMIT = 100;

/** Where the "show archived" toggle is remembered between window reloads. */
const SHOW_ARCHIVED_KEY = 'syndatis.showArchivedScopes';

export class SessionItem extends vscode.TreeItem {
  constructor(
    readonly snapshot: SessionSnapshot,
    /** False for a chat reconstructed from persisted history. */
    readonly live: boolean = true,
  ) {
    super(sessionLabel(snapshot), vscode.TreeItemCollapsibleState.None);
    this.id = snapshot.id;
    const directory = directoryOf(snapshot);
    this.description = sessionDescription(snapshot, live, directory);
    this.tooltip = new vscode.MarkdownString(
      [
        `**${sessionLabel(snapshot)}**`,
        '',
        `- Type: \`${snapshot.type}\`${isIterative(snapshot) ? ' (iterative)' : ''}`,
        `- Status: \`${snapshot.status}\``,
        snapshot.currentState ? `- State: \`${snapshot.currentState}\`` : undefined,
        // The full path, because the row only has room for the tail of it.
        directory ? `- Directory: \`${directory}\`` : undefined,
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
 * A session, in the shape the grouping wants, carrying its rendered row.
 *
 * The row itself cannot be the grouping's unit: `TreeItem.id` is optional in
 * the VS Code API, and the grouping needs an id it can rely on for stable
 * ordering.
 */
interface SessionEntry extends ScopedSession {
  item: SessionItem;
}

function entryOf(item: SessionItem): SessionEntry {
  const scope = item.snapshot.metadata as
    | { projectId?: unknown; taskId?: unknown }
    | undefined;
  return {
    id: item.snapshot.id,
    projectId: typeof scope?.projectId === 'string' ? scope.projectId : undefined,
    taskId: typeof scope?.taskId === 'string' ? scope.taskId : undefined,
    updatedAt: item.snapshot.updatedAt || item.snapshot.createdAt,
    item,
  };
}

/**
 * A project row.
 *
 * `contextValue` spells out both axes the menus key off — `builtin` vs
 * `editable`, `archived` vs `active` — as separate words rather than leaving
 * them to be inferred from an absence. A `when` clause cannot express "does
 * not contain" reliably across VS Code and Theia, so the affirmative marker
 * is what keeps Archive and Delete off the General project.
 */
export class ProjectItem extends vscode.TreeItem {
  constructor(readonly node: ProjectNode<SessionEntry>) {
    super(
      node.project.name,
      // General starts open because it is where unfiled sessions live, and a
      // fresh install has nothing else — a fully collapsed tree would read
      // as an empty one.
      node.project.id === GENERAL_PROJECT_ID
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed,
    );
    const { project } = node;
    this.id = `project:${project.id}`;
    this.description = countLabel(node.sessionCount, project.archived);
    this.tooltip = scopeTooltip(project, node.sessionCount, `${node.tasks.length} task(s)`);
    // Archived keeps the LEVEL glyph and loses its colour instead of turning
    // into a box: a folded-away project and a folded-away task drew the same
    // icon, so the one distinction the row still needed was the one it lost.
    this.iconPath = mutedWhen(project.archived, 'folder-library');
    this.contextValue = scopeContext('project', project);
  }

  get projectId(): string {
    return this.node.project.id;
  }
}

/** A task row, under its project. */
export class TaskItem extends vscode.TreeItem {
  constructor(
    readonly node: TaskNode<SessionEntry>,
    readonly projectName: string,
  ) {
    super(node.task.name, vscode.TreeItemCollapsibleState.Collapsed);
    const { task } = node;
    this.id = `task:${task.id}`;
    this.description = countLabel(node.sessions.length, task.archived);
    this.tooltip = scopeTooltip(task, node.sessions.length, `in ${projectName}`);
    this.iconPath = mutedWhen(task.archived, 'checklist');
    this.contextValue = scopeContext('task', task);
  }

  get taskId(): string {
    return this.node.task.id;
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
 * `contextValue` deliberately does not start with `session`, `project` or
 * `task`, so none of the context-menu entries apply to it.
 */
export class NoticeItem extends vscode.TreeItem {
  constructor(message: string, detail?: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'notice';
    this.iconPath = new vscode.ThemeIcon('info');
    this.tooltip = detail ? new vscode.MarkdownString(detail) : undefined;
  }
}

/** The row's own icon, dimmed when the thing it stands for is archived. */
function mutedWhen(archived: boolean, icon: string): vscode.ThemeIcon {
  return archived
    ? new vscode.ThemeIcon(icon, new vscode.ThemeColor('disabledForeground'))
    : new vscode.ThemeIcon(icon);
}

/** Any row the view can render. */
export type SessionRow = ProjectItem | TaskItem | SessionItem | NoticeItem;

export class SessionsTreeProvider
  implements vscode.TreeDataProvider<SessionRow>, vscode.Disposable
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  /**
   * Where each session is currently DRAWN, recorded as the tree is built.
   *
   * A drop reasons about what the user can see, which is not always what a
   * session's metadata says: one whose task was deleted is drawn under its
   * project's Default, and dropping another session beside it must mean that
   * task, not the dead one.
   */
  private placements = new Map<string, { projectId: string; taskId: string }>();

  private poll: ReturnType<typeof setInterval> | undefined;
  private visible = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly link: ServerLink,
    /** Where the "show archived" toggle is persisted; omit to keep it in RAM. */
    private readonly state?: vscode.Memento,
  ) {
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

  /** Where a session is drawn right now; see {@link placements}. */
  placementOf(sessionId: string): { projectId: string; taskId: string } | undefined {
    return this.placements.get(sessionId);
  }

  get showArchived(): boolean {
    return this.state?.get<boolean>(SHOW_ARCHIVED_KEY) === true;
  }

  async toggleArchived(): Promise<boolean> {
    const next = !this.showArchived;
    await this.state?.update(SHOW_ARCHIVED_KEY, next);
    this.refresh();
    return next;
  }

  getTreeItem(element: SessionRow): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: SessionRow): Promise<SessionRow[]> {
    // The tree is built whole at the root; the two levels below it are served
    // from what that pass produced. Fetching per-level instead would mean one
    // round trip per project and a tree whose counts disagree with its rows.
    if (element instanceof ProjectItem) {
      return element.node.tasks.map((task) => new TaskItem(task, element.node.project.name));
    }
    if (element instanceof TaskItem) return element.node.sessions.map((s) => s.item);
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
      // Three separate stores, each allowed to fail on its own. Losing the
      // live list must not also hide the persisted history (and vice versa),
      // since between them they are the only record the user has that a chat
      // ever existed; and losing the project list must not hide either, which
      // is why the grouping invents General when it has to.
      const [liveResult, recentResult, projectsResult, workflowResult] = await Promise.all([
        attempt('live sessions', () => client.listSessions()),
        attempt('saved chats', () => client.getRecentChats(RECENT_CHAT_LIMIT)),
        // Always asked for WITH archived groups: the grouping needs to tell
        // "archived" from "deleted" to decide whether a session is hidden
        // with its group or has simply lost its home.
        attempt('projects', () => client.listProjects(true)),
        attempt('saved workflow runs', () => client.listRecentWorkflows(RECENT_WORKFLOW_LIMIT)),
      ]);

      const items = new Map<string, SessionItem>();
      // A chat can be in both stores; prefer the live snapshot, which carries
      // the current status.
      for (const snapshot of liveResult.items) {
        items.set(snapshot.id, new SessionItem(snapshot, true));
      }
      for (const chat of recentResult.items) {
        if (items.has(chat.sessionId)) continue;
        items.set(chat.sessionId, new SessionItem(fromHistory(chat), false));
      }
      for (const run of workflowResult.items) {
        if (items.has(run.executionId)) continue;
        items.set(run.executionId, new SessionItem(fromWorkflowHistory(run), false));
      }
      const merged = [...items.values()];

      const showArchived = this.showArchived;
      const tree = groupSessions(projectsResult.items, merged.map(entryOf), {
        includeArchived: showArchived,
      });
      this.placements = new Map(
        tree.flatMap((project) =>
          project.tasks.flatMap((task) =>
            task.sessions.map(
              (s) => [s.id, { projectId: project.project.id, taskId: task.task.id }] as const,
            ),
          ),
        ),
      );
      const shown = tree.reduce((n, p) => n + p.sessionCount, 0);
      const hidden = merged.length - shown;

      // Always logged, not just on failure: when the list comes up short the
      // question is which fetch was thin and whether archiving ate the rest,
      // and that is unanswerable after the fact.
      logInfo(
        `Sessions view: ${shown} session(s) in ${tree.length} project(s) | ` +
          `${describe(liveResult)} | ${describe(recentResult)} | ${describe(workflowResult)} | ${describe(projectsResult)} | ` +
          `archived hidden=${hidden} | showArchived=${showArchived} | ` +
          `server=${this.link.current.status}`,
      );

      if (liveResult.error && recentResult.error) {
        // Nothing was fetched, so a tree of empty groups would claim an
        // emptiness we never established. The diagnostic is the only honest
        // row here.
        return [new NoticeItem(emptyReason(liveResult, recentResult, hidden))];
      }

      const rows: SessionRow[] = tree.map((node) => new ProjectItem(node));
      if (projectsResult.error) {
        rows.push(
          new NoticeItem(
            `Could not list projects: ${projectsResult.error}`,
            'Sessions are grouped under General until the project list can be read.',
          ),
        );
      }
      if (shown === 0) {
        rows.push(
          new NoticeItem(
            emptyReason(liveResult, recentResult, hidden),
            `${describe(liveResult)}\n\n${describe(recentResult)}`,
          ),
        );
      }
      return rows;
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
 * One of the fetches the view merges, with the failure kept rather than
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

/** Why the tree shows no sessions, in the terms that tell the causes apart. */
export function emptyReason(
  live: FetchResult<unknown>,
  recent: FetchResult<unknown>,
  hiddenByArchive: number,
): string {
  if (live.error && recent.error) {
    return `Could not list sessions: ${live.label} failed (${live.error}); ${recent.label} failed (${recent.error})`;
  }
  if (live.error) return `Could not list running sessions: ${live.error}`;
  if (recent.error) return `Could not list saved chats: ${recent.error}`;
  if (hiddenByArchive > 0) {
    return `${hiddenByArchive} session(s) are in archived projects or tasks — turn on Show Archived to see them.`;
  }
  if (live.items.length + recent.items.length === 0) {
    return 'The server reports no running sessions and no saved chats.';
  }
  return 'No sessions yet.';
}

function scopeContext(kind: 'project' | 'task', scope: Project | Task): string {
  return [
    kind,
    scope.builtin ? 'builtin' : 'editable',
    scope.archived ? 'archived' : 'active',
  ].join('.');
}

function countLabel(count: number, archived: boolean): string {
  const sessions = count === 1 ? '1 session' : `${count} sessions`;
  return archived ? `${sessions} · archived` : sessions;
}

function scopeTooltip(scope: Project | Task, count: number, extra: string): vscode.MarkdownString {
  return new vscode.MarkdownString(
    [
      `**${scope.name}**${scope.archived ? ' — _archived_' : ''}`,
      scope.description ? `\n${scope.description}\n` : undefined,
      'defaultDirectory' in scope && scope.defaultDirectory ? `- Default directory: \`${scope.defaultDirectory}\`` : undefined,
      `- ${count} session(s), ${extra}`,
      scope.builtin ? '- Built in: cannot be archived or deleted' : undefined,
      `- Id: \`${scope.id}\``,
    ]
      .filter((l) => l !== undefined)
      .join('\n'),
  );
}

/** The directory a session ran in, read off its snapshot metadata. */
function directoryOf(snapshot: SessionSnapshot): string | undefined {
  const dir = (snapshot.metadata as { projectDirectory?: unknown } | undefined)?.projectDirectory;
  return typeof dir === 'string' && dir ? dir : undefined;
}

/**
 * A path short enough for a tree row: `~` for the home directory, and only
 * the last two segments of anything still long. The row has perhaps thirty
 * characters before the editor elides the middle of the path itself, which
 * is the one part that distinguishes two checkouts of the same repository —
 * so the tail is chosen here rather than left to the renderer. The tooltip
 * carries the whole thing.
 */
export function shortenPath(dir: string, home: string = os.homedir()): string {
  const normalised = dir.replace(/[/\\]+$/, '');
  const relative =
    home && (normalised === home || normalised.startsWith(`${home}${path.sep}`))
      ? `~${normalised.slice(home.length)}`
      : normalised;
  if (relative.length <= 30) return relative;
  const parts = relative.split(/[/\\]/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : relative;
}

/**
 * Present a persisted chat as a snapshot so one renderer serves both.
 * Status is 'idle' because nothing is running — the server rebuilds the
 * session on demand when it is opened. Its scope and directory ride in
 * `metadata`, which is where the grouping and the row description read them
 * from for a live session too.
 */
function fromHistory(chat: RecentChatSummary): SessionSnapshot {
  return {
    id: chat.sessionId,
    type: 'chat',
    status: 'idle',
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt ?? chat.createdAt,
    title: chat.title,
    metadata: {
      ...(chat.projectDirectory ? { projectDirectory: chat.projectDirectory } : {}),
      ...(chat.projectId ? { projectId: chat.projectId } : {}),
      ...(chat.taskId ? { taskId: chat.taskId } : {}),
      ...(chat.reflectionOf ? { reflectionOf: chat.reflectionOf } : {}),
    },
  };
}

/**
 * A persisted workflow run, as a snapshot. A run the server no longer holds
 * cannot be running: one recorded as running or paused was cut off (a
 * restart), and reads as interrupted, which is what Resume is offered on.
 */
export function fromWorkflowHistory(run: RecentWorkflowSummary): SessionSnapshot {
  const status: SessionStatus = run.status === 'running' || run.status === 'paused' ? 'interrupted' : run.status;
  return {
    id: run.executionId,
    type: 'workflow',
    status,
    createdAt: run.startTime,
    updatedAt: run.updatedAt ?? run.startTime,
    title: run.title ?? undefined,
    ...(run.currentState ? { currentState: run.currentState } : {}),
    metadata: {
      workflowPath: run.workflowPath,
      ...(run.projectId ? { projectId: run.projectId } : {}),
      ...(run.taskId ? { taskId: run.taskId } : {}),
      ...(run.parentSessionId ? { parentSessionId: run.parentSessionId } : {}),
    },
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

/** A reflection chat's target title ('' when it has none recorded), or undefined for any other session. */
function reflectedTitle(s: SessionSnapshot): string | undefined {
  const of = (s.metadata as { reflectionOf?: { id?: unknown; title?: unknown } } | undefined)?.reflectionOf;
  return of && typeof of.id === 'string' ? (typeof of.title === 'string' ? of.title : '') : undefined;
}

function sessionDescription(s: SessionSnapshot, live: boolean, directory?: string): string {
  const bits: string[] = [];
  const reflected = reflectedTitle(s);
  if (reflected !== undefined) bits.push(reflected ? `reflection on ${reflected}` : 'reflection');
  if (s.currentState) bits.push(s.currentState);
  bits.push(live ? s.status : new Date(s.createdAt).toLocaleDateString());
  if (!live && s.type === 'workflow') bits.push(s.status);
  if (directory) bits.push(shortenPath(directory));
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

  // A reflection chat keeps its mark, live or past.
  if (reflectedTitle(s) !== undefined) return new vscode.ThemeIcon('mirror', new vscode.ThemeColor('charts.purple'));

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
