/**
 * Artifacts (folders runs keep up to date for the user: a dashboard, a
 * results table) and the deliverables of a whole project, from the editor.
 *
 * Both open in the browser through their own links, which carry a bearer
 * credential and need no sign-in; `asExternalUri` maps a loopback server
 * through a remote editor's port proxy. An artifact can also have its link
 * copied, or be deleted.
 */
import * as vscode from 'vscode';

import type { ArtifactScope, ArtifactSummary, RecentDeliverable } from '../api/workspace-types';
import type { ServerLink } from '../server-link';

import { pickSort, rememberedSort, rememberSort, sortDeliverables, sortRow } from './deliverable-sort';
import { formatSize, openLink } from './session-actions';

export interface ArtifactFilter {
  projectId?: string;
  taskId?: string;
  scope?: ArtifactScope;
  /** What the list is of, for the picker's title. */
  title: string;
}

const SCOPE_ICON: Record<ArtifactScope, string> = { global: 'globe', project: 'folder-library', task: 'checklist' };

export function artifactItems(artifacts: ArtifactSummary[], now: Date = new Date()): Array<vscode.QuickPickItem & { artifact: ArtifactSummary }> {
  return artifacts.map((artifact) => ({
    label: `$(${SCOPE_ICON[artifact.scope] ?? 'package'}) ${artifact.name}`,
    description: [
      artifact.scope === 'global' ? 'global' : artifact.taskId ?? artifact.projectId,
      `${artifact.fileCount} ${artifact.fileCount === 1 ? 'file' : 'files'}`,
      formatSize(artifact.size),
      `updated ${relativeTime(artifact.modified, now)}`,
    ]
      .filter(Boolean)
      .join(' · '),
    detail: artifact.description,
    artifact,
  }));
}

export function deliverableItems(entries: RecentDeliverable[]): Array<vscode.QuickPickItem & { entry: RecentDeliverable }> {
  return entries.map((entry) => ({
    label: `$(${entry.isDir ? 'folder' : 'file-media'}) ${entry.path}`,
    description: `${entry.isDir ? 'folder' : formatSize(entry.size)} · ${new Date(entry.modified).toLocaleString()}`,
    detail: entry.directory,
    entry,
  }));
}

/** "just now", "5 min ago", "3 h ago", "2 days ago". */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const ms = now.getTime() - Date.parse(iso);
  if (!Number.isFinite(ms)) return 'at an unknown time';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export async function showArtifacts(link: ServerLink, filter: ArtifactFilter): Promise<void> {
  const client = await link.requireClient();
  if (!client) return;
  let list;
  try {
    list = await client.listArtifacts({ projectId: filter.projectId, taskId: filter.taskId, scope: filter.scope, limit: 200 });
  } catch (err) {
    showError('list the artifacts', err);
    return;
  }
  if (list.artifacts.length === 0) {
    vscode.window.showInformationMessage(`No artifacts for ${filter.title} yet. Runs create them with artifact_create.`);
    return;
  }
  const picked = await vscode.window.showQuickPick(artifactItems(list.artifacts), {
    title: `Artifacts · ${filter.title}${list.truncated ? ` (newest ${list.artifacts.length} of ${list.total ?? 'more'})` : ''}`,
    placeHolder: 'Pick one to open, copy its link or delete it',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!picked) return;
  const { artifact } = picked;
  const action = await vscode.window.showQuickPick(
    [
      { label: '$(link-external) Open in the browser', act: 'open' as const },
      { label: '$(copy) Copy its link', description: 'anyone with the link can read it without signing in', act: 'copy' as const },
      { label: '$(trash) Delete…', description: `${artifact.fileCount} files at ${artifact.path}`, act: 'delete' as const },
    ],
    { title: artifact.name, placeHolder: artifact.description },
  );
  if (!action) return;
  try {
    switch (action.act) {
      case 'open':
        await openLink(client.linkUrl(artifact.href));
        return;
      case 'copy':
        await vscode.env.clipboard.writeText(client.linkUrl(artifact.href));
        vscode.window.setStatusBarMessage('Link copied.', 3000);
        return;
      case 'delete': {
        const confirmed = await vscode.window.showWarningMessage(
          `Delete the artifact “${artifact.name}”?`,
          { modal: true, detail: `Its ${artifact.fileCount} files go with it, and its links stop working. This cannot be undone.` },
          'Delete',
        );
        if (confirmed !== 'Delete') return;
        await client.deleteArtifact(artifact.id);
        vscode.window.setStatusBarMessage(`Deleted “${artifact.name}”.`, 4000);
        return;
      }
    }
  } catch (err) {
    showError(`${action.act} the artifact`, err);
  }
}

/**
 * What the deliverables folders of a project's working directories hold,
 * newest first unless the user sorted them otherwise (the sort row at the
 * top; `memory` keeps the choice). Typing filters.
 */
export async function showRecentDeliverables(link: ServerLink, project?: { id: string; name: string }, memory?: vscode.Memento): Promise<void> {
  const client = await link.requireClient();
  if (!client) return;
  try {
    const recent = await client.listRecentDeliverables({ projectId: project?.id, limit: 200 });
    if (recent.entries.length === 0) {
      vscode.window.showInformationMessage(`Nothing published for ${project ? project.name : 'any project'} yet.`);
      return;
    }
    let sort = rememberedSort(memory, 'recent');
    for (;;) {
      const picked = await vscode.window.showQuickPick([sortRow(sort), ...deliverableItems(sortDeliverables(recent.entries, sort))], {
        title: `Deliverables · ${project ? project.name : 'all projects'}${recent.truncated ? ` (newest ${recent.entries.length} of ${recent.total ?? 'more'})` : ''}`,
        placeHolder: 'Open one in the browser, or type to filter',
        matchOnDescription: true,
        matchOnDetail: true,
      });
      if (!picked) return;
      if ('entry' in picked) {
        await openLink(client.linkUrl(picked.entry.href));
        return;
      }
      const next = await pickSort(sort);
      if (next) {
        sort = next;
        await rememberSort(memory, 'recent', sort);
      }
    }
  } catch (err) {
    showError('list the deliverables', err);
  }
}

function showError(action: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  vscode.window.showErrorMessage(`Syndatis: could not ${action} — ${detail}`);
}
