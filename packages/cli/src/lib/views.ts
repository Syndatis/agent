/**
 * Plain-text views of server answers: the dashboard, disk space, the
 * hardware queue, deliverables, artifacts, goals and MCP servers. Pure
 * functions from a response to lines, so each is tested on its own and the
 * commands and the session REPL print the same thing.
 */
import type {
  ArtifactFiles,
  ArtifactSummary,
  DeliverablesList,
  DiskStatus,
  HardwareQueueStatus,
  NativeDefault,
  RecentDeliverables,
} from '@syndatis-agent/api-client';
import type {
  AgentStatusReport,
  ChatGoal,
  DashboardData,
  DashboardTask,
  ExecutorModelCatalog,
  TaskStatusReport,
} from '@syndatis-agent/session-view';
import chalk from 'chalk';

import { formatBytes } from './attachments.js';
import { shortTime } from './todo-view.js';

/** `3 min`, `1 h 7 min`, `2 d 4 h`. */
export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return `${Math.max(0, Math.floor(ms / 1000))} s`;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  const days = Math.floor(hours / 24);
  return `${days} d${hours % 24 ? ` ${hours % 24} h` : ''}`;
}

/** `3 min ago`, or '' for a time that does not parse. */
export function ago(iso: string | undefined, now: Date = new Date()): string {
  if (!iso) return '';
  const at = Date.parse(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`);
  if (Number.isNaN(at)) return '';
  return `${formatDuration(now.getTime() - at)} ago`;
}

function oneLine(text: string | undefined, max = 160): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// ---- goals ----

/** "Goal (on): "text"", with its outcome and reminders. */
export function formatGoal(goal: Pick<ChatGoal, 'text' | 'state'> & Partial<ChatGoal> | null | undefined): string {
  if (!goal) return 'No goal set. Set one with /goal <text>.\n';
  const lines = [`${chalk.bold('Goal')} (${goalStateLabel(goal.state)}): "${goal.text}"`];
  if (goal.stoppedAt) lines.push(chalk.dim('  on hold: the chat was stopped; reminders resume after its next turn'));
  if (goal.outcome) lines.push(`  ${goal.state === 'realized' ? 'met' : 'why'}: ${goal.outcome}`);
  const counts: string[] = [];
  if (goal.reminders) counts.push(`${goal.reminders} reminder${goal.reminders === 1 ? '' : 's'} sent`);
  if (goal.failedTurns) counts.push(`${goal.failedTurns} failed turn${goal.failedTurns === 1 ? '' : 's'} in a row`);
  if (counts.length) lines.push(chalk.dim(`  ${counts.join(' · ')}`));
  return `${lines.join('\n')}\n`;
}

function goalStateLabel(state: string): string {
  switch (state) {
    case 'on': return chalk.green('on');
    case 'paused': return chalk.yellow('paused');
    case 'realized': return chalk.green('met');
    case 'aborted': return chalk.red('aborted');
    default: return state;
  }
}

// ---- dashboard ----

type DashboardNames = DashboardData['projects'];

function scopeName(projects: DashboardNames, projectId: string, taskId: string): string {
  const project = projects.find((p) => p.id === projectId);
  const task = project?.tasks.find((t) => t.id === taskId);
  return `${project?.name ?? projectId} / ${task?.name ?? taskId}`;
}

function taskBlock(task: DashboardTask, projects: DashboardNames, now: Date): string[] {
  const glyph = task.state === 'paused' ? chalk.yellow('‖') : task.state === 'needs-input' ? chalk.magenta('?') : chalk.green('●');
  const lines = [
    `  ${glyph} ${chalk.bold(task.title || '(untitled)')}  ${chalk.dim(`${task.kind} · ${task.status} · ${ago(task.lastActivityAt, now)}`)}`,
    `      ${chalk.dim(`${scopeName(projects, task.projectId, task.taskId)} · ${task.id}`)}`,
  ];
  if (task.goal) lines.push(`      goal (${goalStateLabel(task.goal.state)}): "${oneLine(task.goal.text, 120)}"`);
  if (task.active.length > 0) {
    const under = task.active.slice(0, 4).map((s) => `${s.title || s.id} (${s.kind}, ${s.status})`).join('; ');
    lines.push(`      ${task.active.length} running under it: ${under}${task.active.length > 4 ? '; …' : ''}`);
  }
  if (task.pause) {
    const by = task.pause.reason === 'restart' ? 'a server restart' : 'you';
    lines.push(`      paused ${ago(task.pause.pausedAt, now)} by ${by}`);
    if (task.pause.stopped.length > 0) {
      lines.push(`      stopped under it: ${task.pause.stopped.map((s) => s.title || s.id).join('; ')}`);
    }
  }
  if (task.summary) lines.push(`      ${chalk.dim(`"${oneLine(task.summary)}"`)}`);
  if (task.report) lines.push(...formatStatusReport(task.report, now).trimEnd().split('\n').map((l) => `      ${l}`));
  return lines;
}

/** Running, needing-you and paused tasks across every project. */
export function formatDashboard(data: DashboardData, now: Date = new Date()): string {
  const running = data.running.filter((t) => t.state !== 'needs-input');
  const needsYou = data.running.filter((t) => t.state === 'needs-input');
  const out: string[] = [];
  const section = (title: string, tasks: DashboardTask[]) => {
    if (tasks.length === 0) return;
    out.push(chalk.cyan(`${title} (${tasks.length})`));
    for (const task of tasks) out.push(...taskBlock(task, data.projects, now));
    out.push('');
  };
  section('Needs you', needsYou);
  section('Running', running);
  section('Paused', data.paused);
  if (out.length === 0) out.push(chalk.dim('Nothing is running or paused.'), '');
  return `${out.join('\n')}`;
}

export function formatStatusReport(report: TaskStatusReport, now: Date = new Date()): string {
  const by = [report.connection, report.model].filter(Boolean).join(' · ');
  return `${chalk.bold('Status')} ${chalk.dim(`(${ago(report.generatedAt, now)}${by ? `, ${by}` : ''})`)}\n${report.text.trim()}\n`;
}

/**
 * A task named by the user: its session id, a unique prefix of one, or
 * (part of) its title, among the tasks the dashboard lists.
 */
export function resolveDashboardTask(data: DashboardData, needle: string): DashboardTask {
  const tasks = [...data.running, ...data.paused];
  const wanted = needle.trim().toLowerCase();
  const exact = tasks.filter((t) => t.id.toLowerCase() === wanted);
  if (exact.length === 1) return exact[0];
  const byPrefix = tasks.filter((t) => t.id.toLowerCase().startsWith(wanted));
  if (byPrefix.length === 1) return byPrefix[0];
  const byTitle = tasks.filter((t) => (t.title ?? '').toLowerCase().includes(wanted));
  if (byTitle.length === 1) return byTitle[0];
  const hits = byPrefix.length > 1 ? byPrefix : byTitle;
  if (hits.length > 1) {
    throw new Error(`'${needle}' matches more than one task: ${hits.map((t) => `${t.title} (${t.id})`).join(', ')}. Name it by id.`);
  }
  const known = tasks.map((t) => `${t.title} (${t.id})`).join(', ') || '(none)';
  throw new Error(`no running or paused task matches '${needle}'. Tasks: ${known}`);
}

// ---- disk space ----

export function formatDisk(status: DiskStatus, now: Date = new Date()): string {
  const c = status.config;
  const out: string[] = [];
  const checked = status.checkedAt ? `checked ${ago(status.checkedAt, now)}` : 'not checked yet';
  out.push(
    `${chalk.bold('Disk space')} · ${status.enabled ? 'watched' : chalk.yellow('not watched')} · ${checked} · ` +
      `alert below ${c.thresholdPercent}% free, every ${c.checkMinutes} min`,
  );
  if (status.error) out.push(chalk.red(`  ${status.error}`));
  const width = Math.max(4, ...status.disks.map((d) => d.mount.length));
  for (const disk of status.disks) {
    const free = `${disk.freePercent.toFixed(1)}% free`;
    const sizes = disk.totalBytes ? ` (${formatBytes(disk.freeBytes)} of ${formatBytes(disk.totalBytes)})` : '';
    out.push(`  ${disk.mount.padEnd(width)}  ${disk.low ? chalk.red(free) : free}${sizes}${disk.low ? chalk.red('  LOW') : ''}  ${chalk.dim(`device ${disk.device}`)}`);
  }
  if (status.cleanups.length > 0) {
    out.push(chalk.cyan(`Cleanups (latest ${Math.min(5, status.cleanups.length)} of ${status.cleanups.length})`));
    const latest = [...status.cleanups].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 5);
    for (const run of latest) {
      const bits = [shortTime(run.startedAt, now), run.mount, run.trigger, run.status ?? '', run.sessionId ?? ''].filter(Boolean);
      out.push(`  ${bits.join('  ')}${run.error ? chalk.red(`  ${run.error}`) : ''}`);
    }
  }
  out.push(chalk.cyan('Settings'));
  out.push(`  extra paths: ${c.paths.length ? c.paths.join(', ') : '(none)'}; session directories ${c.workingDirectories ? 'watched' : 'not watched'}`);
  out.push(`  a cleanup may remove: ${c.kinds.length ? c.kinds.join(', ') : '(nothing)'}; untouched for ${c.minAgeMinutes} min; next automatic one ${c.cooldownMinutes} min after the last`);
  out.push(`  cleanup runs on: ${c.connectionId ?? 'the default connection'}`);
  return `${out.join('\n')}\n`;
}

// ---- hardware queue ----

export function formatHardwareQueue(queues: HardwareQueueStatus[]): string {
  if (queues.length === 0) return 'Nothing has been queued for a resource since the server started.\n';
  const out: string[] = [];
  for (const q of queues) {
    out.push(`${chalk.bold(q.resource)}  ${q.inUse} of ${q.capacity} slot${q.capacity === 1 ? '' : 's'} in use`);
    if (q.holders.length === 0) out.push(chalk.dim('  free'));
    for (const h of q.holders) {
      out.push(`  held by ${h.title ? `"${h.title}"` : chalk.dim('(untitled)')} ${chalk.dim(h.sessionId)} for ${formatDuration(h.heldMs)}${h.label ? ` · ${h.label}` : ''}`);
    }
    for (const w of q.waiters) {
      out.push(`  waiting #${w.position}: ${w.title ? `"${w.title}"` : chalk.dim('(untitled)')} ${chalk.dim(w.sessionId)} for ${formatDuration(w.waitingMs)}${w.label ? ` · ${w.label}` : ''}`);
    }
  }
  return `${out.join('\n')}\n`;
}

// ---- deliverables and artifacts ----

export function formatDeliverables(list: DeliverablesList, now: Date = new Date()): string {
  if (list.entries.length === 0) return `No deliverables yet in ${list.folder}.\n`;
  const out = [`${chalk.bold('Deliverables')} (${list.entries.length}${list.truncated ? '+' : ''}) in ${list.folder}`];
  for (const entry of list.entries) {
    out.push(`  ${entry.path}  ${chalk.dim(`${formatBytes(entry.size)} · ${shortTime(entry.modified, now)}`)}`);
    out.push(`    ${chalk.underline(entry.url)}`);
  }
  out.push(chalk.dim(`Folder: ${list.folderUrl}`));
  out.push(chalk.dim('Anyone with a link can read that folder without signing in.'));
  return `${out.join('\n')}\n`;
}

export function formatRecentDeliverables(recent: RecentDeliverables, now: Date = new Date()): string {
  if (recent.entries.length === 0) return 'No deliverables.\n';
  const out = [`${chalk.bold('Recent deliverables')} (${recent.entries.length}${recent.total && recent.total > recent.entries.length ? ` of ${recent.total}` : ''})`];
  for (const entry of recent.entries) {
    out.push(`  ${entry.path}${entry.isDir ? '/' : ''}  ${chalk.dim(`${entry.projectId} · ${entry.directory} · ${shortTime(entry.modified, now)}`)}`);
    out.push(`    ${chalk.underline(entry.url)}`);
  }
  return `${out.join('\n')}\n`;
}

export function formatArtifacts(artifacts: ArtifactSummary[], now: Date = new Date(), total?: number): string {
  if (artifacts.length === 0) return 'No artifacts.\n';
  const out = [`${chalk.bold('Artifacts')} (${artifacts.length}${total && total > artifacts.length ? ` of ${total}` : ''})`];
  for (const a of artifacts) {
    const where = a.scope === 'global' ? 'global' : a.scope === 'project' ? `project ${a.projectId}` : `task ${a.taskId}`;
    out.push(`  ${chalk.bold(a.name)}  ${chalk.dim(`[${where}] ${a.fileCount} file${a.fileCount === 1 ? '' : 's'}, ${formatBytes(a.size)}, updated ${shortTime(a.modified, now)}`)}`);
    out.push(`    id: ${a.id}`);
    out.push(`    ${chalk.underline(a.url)}`);
    if (a.description) out.push(`    ${chalk.dim(oneLine(a.description))}`);
  }
  return `${out.join('\n')}\n`;
}

export function formatArtifactFiles(files: ArtifactFiles, now: Date = new Date()): string {
  const out = [`${chalk.bold(files.name)} (${files.id})`, `  ${chalk.underline(files.url)}`];
  for (const f of files.files) out.push(`  ${f.path}  ${chalk.dim(`${formatBytes(f.size)} · ${shortTime(f.modified, now)}`)}`);
  if (files.truncated) out.push(chalk.dim('  … more files not listed'));
  return `${out.join('\n')}\n`;
}

// ---- connections ----

export function formatNativeDefault(native: NativeDefault): string {
  if (!native.effectiveId) return 'No default native connection: workflows, personas and titles have nothing to run on.\n';
  const why: Record<NativeDefault['source'], string> = {
    native: 'chosen',
    starred: 'the starred default, a text connection',
    environment: "the server's environment",
    'first-active': 'the first active text connection on disk',
    none: 'none',
  };
  const chosen = native.id && native.id !== native.effectiveId ? ` (chosen: ${native.id}, not usable)` : '';
  return `Default native connection: ${chalk.yellow(native.effectiveId)} — ${why[native.source]}${chosen}\n`;
}

export function formatAgentStatus(id: string, report: AgentStatusReport, now: Date = new Date()): string {
  const { auth, usage, login } = report;
  const out = [`${chalk.bold(id)} (${auth.provider})`];
  // Mistral Agents runs in a Python helper (uv) and takes an API key, not a sign-in.
  const helper = auth.provider === 'mistral-agents';
  out.push(`  ${helper ? 'helper' : 'CLI'}: ${auth.binary.found ? `${auth.binary.path ?? 'found'}${auth.binary.version ? ` ${auth.binary.version}` : ''}` : chalk.red(`not found${auth.binary.error ? `: ${auth.binary.error}` : ''}`)}`);
  if (auth.authenticated) {
    const account = auth.account;
    const who = [account?.email, account?.organization, account?.plan].filter(Boolean).join(' · ');
    out.push(`  ${helper ? 'API key available' : 'signed in'}${who ? `: ${who}` : ''}${account?.expiresAt ? chalk.dim(` (expires ${shortTime(account.expiresAt, now)})`) : ''}`);
  } else {
    const why = auth.error ?? (auth.provider === 'antigravity' ? 'run agy in a terminal on the server to sign in' : undefined);
    out.push(chalk.yellow(`  ${helper ? 'no API key' : 'not signed in'}${why ? `: ${why}` : ''}`));
  }
  if (usage) {
    if (!usage.available) out.push(chalk.dim(`  usage: not available${usage.error ? ` (${usage.error})` : ''}`));
    for (const w of usage.windows) {
      const paint = w.severity === 'critical' ? chalk.red : w.severity === 'warning' ? chalk.yellow : (s: string) => s;
      out.push(`  ${w.label}: ${paint(`${Math.round(w.percent)}% used`)}${w.resetsAt ? chalk.dim(`, resets ${shortTime(w.resetsAt, now)}`) : ''}`);
    }
    if (usage.credits) out.push(`  credits: ${usage.credits.unlimited ? 'unlimited' : usage.credits.balance ?? 'unknown'}`);
  }
  if (login) out.push(`  sign-in ${login.state}${login.url ? `: ${login.url}` : ''}${login.code ? ` (code ${login.code})` : ''}`);
  return `${out.join('\n')}\n`;
}

/** The models and efforts of a coding-agent executor, the current ones marked. */
export function formatModelCatalog(catalog: ExecutorModelCatalog, current: { model?: string; effort?: string } = {}): string {
  const out: string[] = [];
  if (catalog.warning) out.push(chalk.yellow(catalog.warning));
  for (const m of catalog.models) {
    const marks = [m.id === current.model ? 'current' : '', m.id === catalog.defaultModel ? 'default' : ''].filter(Boolean);
    const efforts = m.efforts.length ? chalk.dim(`  efforts: ${m.efforts.join(', ')}${m.defaultEffort ? ` (default ${m.defaultEffort})` : ''}`) : '';
    out.push(`  ${m.id === current.model ? chalk.green('●') : ' '} ${m.id}  ${chalk.dim(m.name)}${marks.length ? chalk.yellow(` [${marks.join(', ')}]`) : ''}${efforts}`);
  }
  out.push(chalk.dim(`Current effort: ${current.effort ?? 'the model default'}`));
  return `${out.join('\n')}\n`;
}
