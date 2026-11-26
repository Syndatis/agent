/**
 * Disk space: a status-bar warning while a watched disk is low or a cleanup
 * runs, and the commands behind it (the disks and cleanups, a cleanup now,
 * the settings in `~/.synagent/disk.json`).
 *
 * The server measures; this only reads `/api/disk`, every few minutes while
 * connected. The item is hidden while nothing needs attention, the way the
 * desktop's red disk icon is.
 */
import * as vscode from 'vscode';

import type { SyndatisClient } from '../api/client';
import type { DiskConfig, DiskReading, DiskStatus, ReclaimKind } from '../api/types';
import { pickDirectory } from '../commands/server-files';
import { formatSize } from '../commands/session-actions';
import { errorText, logInfo, showError } from '../log';
import type { ServerLink } from '../server-link';

/** What a disk cleanup may remove (core `services/disk-space.ts`), as the settings name it. */
const RECLAIM_KINDS: ReadonlyArray<{ kind: ReclaimKind; label: string }> = [
  { kind: 'build-trees', label: 'Build trees git ignores' },
  { kind: 'scratch-logs', label: 'Scratch and log folders' },
  { kind: 'work-artifacts', label: 'Working-directory artifacts' },
];

const POLL_INTERVAL_MS = 5 * 60_000;

export interface DiskAlert {
  visible: boolean;
  text: string;
  tooltip: string;
}

/** A cleanup still going, by the status the server reports for its run. */
function cleanupRunning(status: string): boolean {
  return status === 'running' || status === 'waiting-input';
}

function diskLine(disk: DiskReading): string {
  return `${disk.mount}: ${disk.freePercent.toFixed(1)}% free (${formatSize(disk.freeBytes)} of ${formatSize(disk.totalBytes)})`;
}

/** What the status bar shows: nothing while every disk has room and no cleanup runs. */
export function diskAlert(status: DiskStatus | undefined): DiskAlert {
  if (!status || !status.enabled) return { visible: false, text: '', tooltip: '' };
  const low = status.disks.filter((d) => d.low);
  const running = status.cleanups.filter((c) => cleanupRunning(c.status));
  if (low.length === 0 && running.length === 0) return { visible: false, text: '', tooltip: '' };
  const fullest = [...low].sort((a, b) => a.freePercent - b.freePercent)[0];
  const text = running.length > 0
    ? `$(sync~spin) Disk cleanup${fullest ? ` · ${fullest.freePercent.toFixed(0)}% free` : ''}`
    : `$(warning) Disk ${fullest!.freePercent.toFixed(0)}% free`;
  const tooltip = [
    ...low.map((d) => `Low: ${diskLine(d)}`),
    ...running.map((c) => `Cleaning up ${c.mount} (started ${new Date(c.startedAt).toLocaleTimeString()})`),
    `A disk is low under ${status.config.thresholdPercent}% free. Click for the disks and cleanups.`,
  ].join('\n');
  return { visible: true, text, tooltip };
}

export class DiskWatch implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private last: DiskStatus | undefined;

  constructor(private readonly link: ServerLink) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.item.command = 'syndatis.disk.show';
    this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    this.disposables.push(this.item, link.onDidChange(() => this.sync()));
    this.sync();
  }

  get status(): DiskStatus | undefined {
    return this.last;
  }

  private sync(): void {
    const connected = this.link.current.status === 'connected';
    if (connected && !this.timer) {
      this.timer = setInterval(() => void this.refresh(), POLL_INTERVAL_MS);
      void this.refresh();
    } else if (!connected && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.item.hide();
    }
  }

  async refresh(status?: DiskStatus): Promise<DiskStatus | undefined> {
    const client = this.link.client;
    if (!client) return undefined;
    try {
      this.last = status ?? (await client.getDiskStatus());
    } catch (err) {
      // A server without the route, or a measurement that failed: say nothing.
      logInfo(`Disk status unavailable: ${errorText(err)}`);
      this.item.hide();
      return undefined;
    }
    const alert = diskAlert(this.last);
    if (!alert.visible) {
      this.item.hide();
      return this.last;
    }
    this.item.text = alert.text;
    this.item.tooltip = alert.tooltip;
    this.item.show();
    return this.last;
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    for (const d of this.disposables) d.dispose();
  }
}

// ---- commands ------------------------------------------------------------------

export async function showDiskSpace(link: ServerLink, watch: DiskWatch): Promise<void> {
  const client = await link.requireClient();
  if (!client) return;
  let status: DiskStatus | undefined;
  try {
    status = await watch.refresh(await client.getDiskStatus());
  } catch (err) {
    showError('read the disk status', err);
    return;
  }
  if (!status) return;
  type Row = vscode.QuickPickItem & { act?: 'cleanup' | 'settings' | 'session'; sessionId?: string };
  const rows: Row[] = [
    ...status.disks.map((d) => ({
      label: `$(${d.low ? 'warning' : 'database'}) ${diskLine(d)}`,
      description: d.low ? 'low' : undefined,
      detail: d.paths.join(', '),
    })),
    ...status.cleanups.slice(0, 5).map((c) => ({
      label: `$(history) ${c.trigger === 'auto' ? 'Automatic' : 'Manual'} cleanup of ${c.mount}`,
      description: `${c.status} · ${new Date(c.startedAt).toLocaleString()}`,
      detail: c.error,
      act: c.sessionId ? ('session' as const) : undefined,
      sessionId: c.sessionId,
    })),
    { label: '$(trash) Clean up now…', act: 'cleanup' as const },
    { label: '$(settings-gear) Settings…', description: status.enabled ? `low under ${status.config.thresholdPercent}% free` : 'watching is off', act: 'settings' as const },
  ];
  const picked = await vscode.window.showQuickPick(rows, {
    title: `Disk space${status.checkedAt ? ` · checked ${new Date(status.checkedAt).toLocaleTimeString()}` : ''}`,
    placeHolder: status.error ?? 'The disks the server watches, and its cleanups',
  });
  if (!picked?.act) return;
  if (picked.act === 'session' && picked.sessionId) await vscode.commands.executeCommand('syndatis.openSession', picked.sessionId);
  if (picked.act === 'cleanup') await startCleanup(link, watch, status);
  if (picked.act === 'settings') await editDiskSettings(link, watch);
}

export async function startCleanup(link: ServerLink, watch: DiskWatch, known?: DiskStatus): Promise<void> {
  const client = await link.requireClient();
  if (!client) return;
  const status = known ?? (await client.getDiskStatus().catch(() => undefined));
  let device: string | undefined;
  if (status && status.disks.length > 1) {
    const picked = await vscode.window.showQuickPick(
      [
        { label: '$(arrow-down) The fullest disk', device: undefined as string | undefined },
        ...status.disks.map((d) => ({ label: `$(database) ${diskLine(d)}`, device: d.device })),
      ],
      { title: 'Clean up which disk?' },
    );
    if (!picked) return;
    device = picked.device;
  }
  const confirmed = await vscode.window.showWarningMessage(
    'Start a disk cleanup now?',
    {
      modal: true,
      detail:
        'An agent surveys the disk and removes only what the cleanup may remove (build trees git ignores, ' +
        'scratch and log folders, working-directory artifacts, as the settings allow), until the disk has twice the threshold free.',
    },
    'Clean Up',
  );
  if (confirmed !== 'Clean Up') return;
  try {
    const record = await client.startDiskCleanup(device);
    await watch.refresh();
    const open = await vscode.window.showInformationMessage(`Cleaning up ${record.mount}.`, ...(record.sessionId ? ['Open'] : []));
    if (open === 'Open' && record.sessionId) await vscode.commands.executeCommand('syndatis.openSession', record.sessionId);
  } catch (err) {
    showError('start a cleanup', err);
  }
}

type SettingKey = 'enabled' | 'thresholdPercent' | 'checkMinutes' | 'minAgeMinutes' | 'cooldownMinutes' | 'workingDirectories' | 'kinds' | 'paths';

/** The settings as rows of a picker, each with its current value. */
export function settingRows(config: DiskConfig): Array<vscode.QuickPickItem & { key: SettingKey }> {
  const kinds = RECLAIM_KINDS.filter((k) => config.kinds.includes(k.kind)).map((k) => k.label);
  return [
    { key: 'enabled', label: 'Watch disk space', description: config.enabled ? 'on' : 'off' },
    { key: 'thresholdPercent', label: 'Low under (% free)', description: String(config.thresholdPercent) },
    { key: 'checkMinutes', label: 'Check every (minutes)', description: String(config.checkMinutes) },
    { key: 'workingDirectories', label: 'Watch the directories sessions work in', description: config.workingDirectories ? 'on' : 'off' },
    { key: 'paths', label: 'Other paths to watch', description: config.paths.length ? config.paths.join(', ') : 'none' },
    { key: 'kinds', label: 'What a cleanup may remove', description: kinds.length ? kinds.join(', ') : 'nothing' },
    { key: 'minAgeMinutes', label: 'Leave anything changed in the last (minutes)', description: String(config.minAgeMinutes) },
    { key: 'cooldownMinutes', label: 'Between automatic cleanups of a disk (minutes)', description: String(config.cooldownMinutes) },
  ];
}

export async function editDiskSettings(link: ServerLink, watch: DiskWatch): Promise<void> {
  const client = await link.requireClient();
  if (!client) return;
  let status: DiskStatus;
  try {
    status = await client.getDiskStatus();
  } catch (err) {
    showError('read the disk settings', err);
    return;
  }
  for (;;) {
    const picked = await vscode.window.showQuickPick(settingRows(status.config), {
      title: 'Disk space settings',
      placeHolder: 'Pick a setting to change; each change is saved at once',
    });
    if (!picked) return;
    const patch = await askSetting(client, picked.key, status.config);
    if (!patch) continue;
    try {
      status = await client.saveDiskSettings(patch);
      await watch.refresh(status);
    } catch (err) {
      showError('save the disk settings', err);
    }
  }
}

async function askSetting(client: SyndatisClient, key: SettingKey, config: DiskConfig): Promise<Partial<DiskConfig> | undefined> {
  switch (key) {
    case 'enabled':
      return { enabled: !config.enabled };
    case 'workingDirectories':
      return { workingDirectories: !config.workingDirectories };
    case 'kinds': {
      const picked = await vscode.window.showQuickPick(
        RECLAIM_KINDS.map((k) => ({ label: k.label, reclaim: k.kind, picked: config.kinds.includes(k.kind) })),
        { title: 'What a cleanup may remove', canPickMany: true },
      );
      return picked ? { kinds: picked.map((p): ReclaimKind => p.reclaim) } : undefined;
    }
    case 'paths': {
      const picked = await vscode.window.showQuickPick(
        [
          { label: '$(add) Add a path…', path: undefined as string | undefined },
          ...config.paths.map((p) => ({ label: `$(close) ${p}`, description: 'remove', path: p })),
        ],
        { title: 'Other paths to watch' },
      );
      if (!picked) return undefined;
      if (picked.path !== undefined) return { paths: config.paths.filter((p) => p !== picked.path) };
      const added = await pickDirectory(client, { title: 'A path to watch' });
      return added && !config.paths.includes(added) ? { paths: [...config.paths, added] } : undefined;
    }
    default: {
      const label = settingRows(config).find((r) => r.key === key)?.label ?? key;
      const raw = await vscode.window.showInputBox({
        title: label,
        value: String(config[key]),
        ignoreFocusOut: true,
        validateInput: (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 && v.trim() !== '' ? undefined : 'A number, 0 or more.'),
      });
      return raw === undefined ? undefined : { [key]: Number(raw) };
    }
  }
}
