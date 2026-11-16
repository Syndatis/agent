/**
 * "Dashboard" view: every task across the projects, the way the desktop's
 * dashboard lists them. A task is a top-level session and everything it
 * spawned; it is running, waiting for the user, or paused (by the user, or by
 * a server restart).
 *
 * Rows: one group per state, a row per task (its goal, its project, what it
 * last said), and under it what is running beneath it. Pause, resume (with a
 * note) and a status report are on the task's context menu; the timeline is
 * the desktop's alone.
 *
 * Polled while the view is visible, like the Sessions view.
 */
import type { DashboardData, DashboardSessionRef, DashboardTask } from '@syndatis-agent/session-view';
import * as vscode from 'vscode';

import { logError } from '../log';
import type { ServerLink } from '../server-link';

import { defaultTaskId } from './session-grouping';

const POLL_INTERVAL_MS = 15_000;

export type DashboardGroupKey = 'needs-input' | 'running' | 'paused';

export interface DashboardGroup {
  key: DashboardGroupKey;
  label: string;
  tasks: DashboardTask[];
}

/** The tasks by state, the ones waiting on the user first; empty groups left out. */
export function dashboardGroups(data: Pick<DashboardData, 'running' | 'paused'>): DashboardGroup[] {
  const groups: DashboardGroup[] = [
    { key: 'needs-input', label: 'Needs you', tasks: data.running.filter((t) => t.state === 'needs-input') },
    { key: 'running', label: 'Running', tasks: data.running.filter((t) => t.state !== 'needs-input') },
    { key: 'paused', label: 'Paused', tasks: data.paused },
  ];
  return groups.filter((g) => g.tasks.length > 0);
}

/** Where a task is filed, by name. */
export function taskScopeLabel(task: Pick<DashboardTask, 'projectId' | 'taskId'>, projects: DashboardData['projects']): string {
  const project = projects.find((p) => p.id === task.projectId);
  const scope = project?.tasks.find((t) => t.id === task.taskId);
  const projectName = project?.name ?? task.projectId;
  return scope && scope.id !== defaultTaskId(task.projectId) ? `${projectName} / ${scope.name}` : projectName;
}

export function taskDescription(task: DashboardTask, projects: DashboardData['projects']): string {
  const bits = [taskScopeLabel(task, projects)];
  if (task.goal) bits.push(`goal ${task.goal.state === 'on' && task.goal.stoppedAt ? 'on hold' : task.goal.state}`);
  if (task.active.length > 0) bits.push(`${task.active.length} running under it`);
  if (task.pause) bits.push(task.pause.reason === 'restart' ? 'stopped by a restart' : 'paused');
  return bits.join(' · ');
}

export class DashboardGroupItem extends vscode.TreeItem {
  constructor(readonly group: DashboardGroup, readonly projects: DashboardData['projects']) {
    super(group.label, vscode.TreeItemCollapsibleState.Expanded);
    this.id = `dashboard:${group.key}`;
    this.description = String(group.tasks.length);
    this.contextValue = 'dashboard.group';
    this.iconPath = new vscode.ThemeIcon(
      group.key === 'needs-input' ? 'question' : group.key === 'running' ? 'loading~spin' : 'debug-pause',
      group.key === 'needs-input' ? new vscode.ThemeColor('charts.yellow') : undefined,
    );
  }
}

export class DashboardTaskItem extends vscode.TreeItem {
  constructor(readonly task: DashboardTask, projects: DashboardData['projects']) {
    super(task.title || task.id, task.active.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    this.id = `dashboard:task:${task.id}`;
    this.description = taskDescription(task, projects);
    this.tooltip = new vscode.MarkdownString(
      [
        `**${task.title || task.id}** — ${task.state}`,
        '',
        `- Filed under: ${taskScopeLabel(task, projects)}`,
        `- Last activity: ${new Date(task.lastActivityAt).toLocaleString()}`,
        task.goal ? `- Goal (${task.goal.state}): ${task.goal.text}` : undefined,
        task.pause ? `- Paused ${new Date(task.pause.pausedAt).toLocaleString()}${task.pause.reason === 'restart' ? ' by a server restart' : ''}` : undefined,
        task.report ? `\n**Status** (${new Date(task.report.generatedAt).toLocaleTimeString()}): ${task.report.text}` : undefined,
        task.summary ? `\n${task.summary}` : undefined,
      ]
        .filter((l) => l !== undefined)
        .join('\n'),
    );
    this.iconPath = new vscode.ThemeIcon(task.kind === 'workflow' ? 'type-hierarchy' : task.kind === 'chat' ? 'comment-discussion' : 'terminal');
    // Word-delimited for the `when` clauses: Pause on a running task, Resume on a paused one.
    this.contextValue = `dashboard.task.${task.state === 'paused' ? 'paused' : 'active'}`;
    this.command = { command: 'syndatis.openSession', title: 'Open Session', arguments: [task.id] };
  }
}

export class DashboardChildItem extends vscode.TreeItem {
  constructor(readonly ref: DashboardSessionRef) {
    super(ref.title || ref.id, vscode.TreeItemCollapsibleState.None);
    this.id = `dashboard:child:${ref.id}`;
    this.description = `${ref.kind} · ${ref.status}`;
    this.contextValue = 'dashboard.child';
    this.iconPath = new vscode.ThemeIcon('debug-stackframe');
    this.command = { command: 'syndatis.openSession', title: 'Open Session', arguments: [ref.id] };
  }
}

class DashboardNotice extends vscode.TreeItem {
  constructor(message: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'notice';
    this.iconPath = new vscode.ThemeIcon('info');
  }
}

export type DashboardRow = DashboardGroupItem | DashboardTaskItem | DashboardChildItem | DashboardNotice;

export class DashboardTreeProvider implements vscode.TreeDataProvider<DashboardRow>, vscode.Disposable {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private poll: ReturnType<typeof setInterval> | undefined;
  private visible = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly link: ServerLink) {
    this.disposables.push(
      link.onDidChange(() => {
        this.syncPolling();
        this.refresh();
      }),
    );
  }

  attach(view: vscode.TreeView<DashboardRow>): void {
    this.visible = view.visible;
    this.syncPolling();
    this.disposables.push(
      view.onDidChangeVisibility((e) => {
        this.visible = e.visible;
        this.syncPolling();
        if (e.visible) this.refresh();
      }),
    );
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: DashboardRow): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: DashboardRow): Promise<DashboardRow[]> {
    if (element instanceof DashboardGroupItem) return element.group.tasks.map((t) => new DashboardTaskItem(t, element.projects));
    if (element instanceof DashboardTaskItem) return element.task.active.map((ref) => new DashboardChildItem(ref));
    if (element) return [];
    const client = await this.link.ensureClient();
    if (!client) return [new DashboardNotice(`Not connected to the Syndatis server (${this.link.current.status}).`)];
    try {
      const data = await client.getDashboard(1);
      const groups = dashboardGroups(data);
      if (groups.length === 0) return [new DashboardNotice('Nothing is running or paused.')];
      return groups.map((g) => new DashboardGroupItem(g, data.projects));
    } catch (err) {
      logError('Dashboard view: failed to load', err);
      return [new DashboardNotice(`Could not load the dashboard: ${err instanceof Error ? err.message : String(err)}`)];
    }
  }

  private syncPolling(): void {
    const shouldPoll = this.visible && this.link.current.status === 'connected';
    if (shouldPoll && !this.poll) this.poll = setInterval(() => this.refresh(), POLL_INTERVAL_MS);
    else if (!shouldPoll && this.poll) {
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

// ---- commands ----------------------------------------------------------------

function taskOf(arg: DashboardTaskItem | string | undefined): { id: string; title: string } | undefined {
  if (typeof arg === 'string') return { id: arg, title: arg };
  return arg?.task ? { id: arg.task.id, title: arg.task.title || arg.task.id } : undefined;
}

export async function pauseTask(link: ServerLink, arg: DashboardTaskItem | string | undefined, refresh: () => void): Promise<void> {
  const task = taskOf(arg);
  const client = await link.requireClient();
  if (!task || !client) return;
  try {
    const pause = await client.pauseTask(task.id);
    vscode.window.setStatusBarMessage(
      `Paused “${task.title}”${pause.stopped.length ? ` and ${pause.stopped.length} session(s) under it` : ''}.`,
      5000,
    );
    refresh();
  } catch (err) {
    showError('pause the task', err);
  }
}

export async function resumeTask(
  link: ServerLink,
  arg: DashboardTaskItem | string | undefined,
  refresh: () => void,
  opts: { askNote: boolean },
): Promise<void> {
  const task = taskOf(arg);
  const client = await link.requireClient();
  if (!task || !client) return;
  let note: string | undefined;
  if (opts.askNote) {
    note = await vscode.window.showInputBox({
      title: `Resume “${task.title}”`,
      prompt: 'A note sent with where it stood (optional)',
      ignoreFocusOut: true,
    });
    if (note === undefined) return;
  }
  try {
    await client.resumeTask(task.id, note?.trim() || undefined);
    vscode.window.setStatusBarMessage(`Resumed “${task.title}”.`, 4000);
    refresh();
  } catch (err) {
    showError('resume the task', err);
  }
}

/** A short report on a task from the default native connection's model; the task is not touched. */
export async function taskStatusReport(link: ServerLink, arg: DashboardTaskItem | string | undefined, refresh: () => void): Promise<void> {
  const task = taskOf(arg);
  const client = await link.requireClient();
  if (!task || !client) return;
  try {
    const report = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Asking for a status report on “${task.title}”…` },
      () => client.getTaskStatusReport(task.id),
    );
    refresh();
    const pick = await vscode.window.showInformationMessage(
      `Status of “${task.title}”`,
      { modal: true, detail: `${report.text}\n\n— ${report.connection}${report.model ? ` · ${report.model}` : ''}, ${new Date(report.generatedAt).toLocaleTimeString()}` },
      'Open Session',
      'Copy',
    );
    if (pick === 'Open Session') await vscode.commands.executeCommand('syndatis.openSession', task.id);
    if (pick === 'Copy') await vscode.env.clipboard.writeText(report.text);
  } catch (err) {
    showError('get a status report', err);
  }
}

/** The dashboard's own coordinator chat, created on first use. */
export async function openDashboardChat(link: ServerLink): Promise<void> {
  const client = await link.requireClient();
  if (!client) return;
  try {
    const sessionId = await client.getDashboardChat();
    await vscode.commands.executeCommand('syndatis.openSession', sessionId);
  } catch (err) {
    showError('open the dashboard chat', err);
  }
}

function showError(action: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  vscode.window.showErrorMessage(`Syndatis: could not ${action} — ${detail}`);
}
