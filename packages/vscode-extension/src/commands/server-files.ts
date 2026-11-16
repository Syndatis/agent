/**
 * The server's file system, from the editor: picking a directory on it (a
 * chat's working directory, a project's default) and browsing a session's
 * working directory.
 *
 * The server may not run where the editor does, so both go through
 * `/api/project-files`. A file is opened from the local disk only when the
 * server is on this machine (a loopback URL); there it is the same file, and
 * the editor can change it. Otherwise it is read through the server and
 * opened as an untitled, unsaved copy.
 */
import * as vscode from 'vscode';

import type { SyndatisClient } from '../api/client';
import type { ProjectListResult } from '../api/workspace-types';

/** Whether the server answers on this machine, so its paths are this machine's paths. */
export function isLoopbackServer(serverUrl: string): boolean {
  try {
    const host = new URL(serverUrl).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127\./.test(host);
  } catch {
    return false;
  }
}

/** The server's language names (prism's) as VS Code language ids. */
export function languageIdFor(language: string): string {
  switch (language) {
    case 'text':
      return 'plaintext';
    case 'markup':
      return 'html';
    case 'bash':
      return 'shellscript';
    case 'tsx':
      return 'typescriptreact';
    case 'jsx':
      return 'javascriptreact';
    default:
      return language;
  }
}

export type FolderPick =
  | { kind: 'use'; path: string }
  | { kind: 'open'; path: string }
  | { kind: 'file'; path: string };

/**
 * The rows of one step of a server-side browser: the directory itself (when
 * picking one), its parent (unless at `root`), its folders, and its files
 * when browsing.
 */
export function folderItems(
  listing: ProjectListResult,
  mode: { pick: 'directory' | 'file'; root?: string },
): Array<vscode.QuickPickItem & { action: FolderPick }> {
  const atRoot = listing.parent === listing.path || (mode.root !== undefined && listing.path === mode.root);
  const rows: Array<vscode.QuickPickItem & { action: FolderPick }> = [];
  if (mode.pick === 'directory') rows.push({ label: '$(check) Use this folder', description: listing.path, action: { kind: 'use', path: listing.path } });
  if (!atRoot) rows.push({ label: '$(arrow-up) ..', description: listing.parent, action: { kind: 'open', path: listing.parent } });
  for (const entry of listing.entries) {
    if (entry.type === 'dir') rows.push({ label: `$(folder) ${entry.name}`, action: { kind: 'open', path: entry.path } });
    else if (mode.pick === 'file') {
      rows.push({
        label: `$(file) ${entry.name}`,
        description: entry.size !== undefined ? `${(entry.size / 1024).toFixed(1)} KB` : undefined,
        action: { kind: 'file', path: entry.path },
      });
    }
  }
  return rows;
}

/**
 * Pick a directory on the server: type a path, browse the server's file
 * system, or take a folder this editor has open. Undefined when cancelled.
 */
export async function pickDirectory(
  client: SyndatisClient,
  /** `emptyChoice` labels a row that answers '' (no directory, or none yet). */
  opts: { title: string; current?: string; emptyChoice?: string },
): Promise<string | undefined> {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
  type Row = vscode.QuickPickItem & { choice: 'browse' | 'type' | 'folder' | 'clear'; path?: string };
  const rows: Row[] = [
    { label: '$(folder-opened) Browse the server…', description: opts.current, choice: 'browse' },
    { label: '$(edit) Type a path…', choice: 'type' },
    ...folders.map((path) => ({ label: `$(root-folder) ${path}`, description: 'open in this editor', choice: 'folder' as const, path })),
    ...(opts.emptyChoice ? [{ label: `$(circle-slash) ${opts.emptyChoice}`, choice: 'clear' as const }] : []),
  ];
  const picked = await vscode.window.showQuickPick(rows, { title: opts.title, placeHolder: opts.current ? `Now: ${opts.current}` : 'Where should it work?' });
  if (!picked) return undefined;
  switch (picked.choice) {
    case 'folder':
      return picked.path;
    case 'clear':
      return '';
    case 'type': {
      const typed = await vscode.window.showInputBox({
        title: opts.title,
        prompt: 'An absolute path on the server',
        value: opts.current ?? '',
        ignoreFocusOut: true,
        validateInput: (v) => (/^(\/|~|[A-Za-z]:[\\/]|\\\\)/.test(v.trim()) ? undefined : 'An absolute path, please.'),
      });
      return typed?.trim() || undefined;
    }
    case 'browse':
      return browseServerFolders(client, opts.title, opts.current);
  }
}

async function browseServerFolders(client: SyndatisClient, title: string, start?: string): Promise<string | undefined> {
  let path = start;
  for (;;) {
    let listing: ProjectListResult;
    try {
      listing = await client.listProjectFiles(path);
    } catch (err) {
      if (path === undefined) {
        showError('list the server’s folders', err);
        return undefined;
      }
      // Gone or unreadable: start again from the server's home directory.
      path = undefined;
      continue;
    }
    const picked = await vscode.window.showQuickPick(folderItems(listing, { pick: 'directory' }), {
      title,
      placeHolder: listing.path,
      matchOnDescription: true,
    });
    if (!picked) return undefined;
    if (picked.action.kind === 'use') return picked.action.path;
    path = picked.action.path;
  }
}

/** Walk a session's working directory on the server and open the file picked. */
export async function browseSessionFiles(client: SyndatisClient, sessionId: string, root: string): Promise<void> {
  let path = root;
  for (;;) {
    let listing: ProjectListResult;
    try {
      listing = await client.listProjectFiles(path, sessionId);
    } catch (err) {
      showError('list the files', err);
      return;
    }
    const picked = await vscode.window.showQuickPick(folderItems(listing, { pick: 'file', root }), {
      title: `Files · ${root}`,
      placeHolder: listing.path,
    });
    if (!picked) return;
    if (picked.action.kind === 'file') {
      await openServerFile(client, sessionId, picked.action.path);
      return;
    }
    path = picked.action.path;
  }
}

export async function openServerFile(client: SyndatisClient, sessionId: string, path: string): Promise<void> {
  if (isLoopbackServer(client.server)) {
    const uri = vscode.Uri.file(path);
    try {
      await vscode.workspace.fs.stat(uri);
      await vscode.commands.executeCommand('vscode.open', uri, { preview: true });
      return;
    } catch {
      // Not readable from the editor's side: read it through the server.
    }
  }
  try {
    const result = await client.readProjectFile(path, sessionId);
    if (result.kind === 'text') {
      const doc = await vscode.workspace.openTextDocument({ content: result.content, language: languageIdFor(result.language) });
      await vscode.window.showTextDocument(doc, { preview: true });
    } else if (result.kind === 'image') {
      vscode.window.showInformationMessage(`${path} is an image the server holds; it cannot be shown from here.`);
    } else {
      vscode.window.showInformationMessage(
        result.reason === 'too-large'
          ? `${path} is too large to read through the server (${(result.size / 1024 / 1024).toFixed(1)} MB).`
          : `${path} is a binary file.`,
      );
    }
  } catch (err) {
    showError(`open ${path}`, err);
  }
}

function showError(action: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  vscode.window.showErrorMessage(`Syndatis: could not ${action} — ${detail}`);
}
