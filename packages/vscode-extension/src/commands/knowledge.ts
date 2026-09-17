/**
 * Knowledge-base commands: open, search, list conflicts, re-file, retire and
 * delete an entry.
 *
 * Two rules shape everything here. An entry is never edited in place — a
 * correction is a new version and the old one stays as history, which is why
 * the server demands a reason and why these commands ask for one rather than
 * inventing it. And retiring is not deleting: a retired claim is still on file
 * and can be read back, while a hard delete takes its history with it. The
 * confirmations below say which is which, because from the tree they look like
 * the same action.
 */
import * as vscode from 'vscode';

import type { SyndatisClient } from '../api/client';
import {
  ApiError,
  type KnowledgeEntry,
  type KnowledgeScope,
  type ProjectWithTasks,
} from '../api/types';
import { logInfo } from '../log';
import { KnowledgePanel } from '../panels/knowledge-panel';
import type { ServerLink } from '../server-link';
import { entryDescription, topicPath } from '../views/knowledge-grouping';
import { KnowledgeEntryItem } from '../views/knowledge-tree';

/** How many entries a search lists. The server clamps anything above 50. */
const SEARCH_LIMIT = 50;

/**
 * How many related entries are resolved to titles when an entry is opened.
 * One request each, so a long supersession chain is truncated rather than
 * turning a click into fifty round trips; the rest still show their ids.
 */
const RELATION_TITLE_LIMIT = 12;

export interface KnowledgeCommandDeps {
  link: ServerLink;
  refresh: () => void;
  extensionUri: vscode.Uri;
}

// ---- opening ---------------------------------------------------------------

export async function openEntry(
  { link, extensionUri }: KnowledgeCommandDeps,
  arg: KnowledgeEntryItem | string | undefined,
): Promise<void> {
  const id = entryIdOf(arg);
  if (!id) return;
  const client = await link.requireClient();
  if (!client) return;
  try {
    const { entry, relations } = await client.getKnowledgeEntry(id);
    KnowledgePanel.show(extensionUri, {
      entry,
      relations,
      relatedTitles: await relatedTitles(client, relations),
    });
  } catch (err) {
    showError('open the knowledge entry', err);
  }
}

/**
 * Titles for the ids an entry's relations name, best effort.
 *
 * A relation can point at an entry that is gone, and the page renders the bare
 * id for those — so every failure here is swallowed rather than costing the
 * user the page they asked for.
 */
async function relatedTitles(
  client: SyndatisClient,
  relations: { supersededBy: string[]; supersedes: string[]; conflictsWith: string[] },
): Promise<Record<string, string>> {
  const ids = [
    ...(relations?.supersededBy ?? []),
    ...(relations?.supersedes ?? []),
    ...(relations?.conflictsWith ?? []),
  ].slice(0, RELATION_TITLE_LIMIT);
  const titles: Record<string, string> = {};
  await Promise.all(
    ids.map(async (id) => {
      const related = await client.getKnowledgeEntry(id).catch(() => undefined);
      if (related?.entry?.title) titles[id] = related.entry.title;
    }),
  );
  return titles;
}

// ---- finding ---------------------------------------------------------------

/**
 * Ask the base a question. `q` is matched by meaning rather than as a
 * substring, so the prompt asks for a question and not for a search term —
 * "how does ggml allocate tensors" finds an entry titled nothing like it.
 */
export async function searchKnowledge(deps: KnowledgeCommandDeps): Promise<void> {
  const client = await deps.link.requireClient();
  if (!client) return;
  const question = await vscode.window.showInputBox({
    title: 'Search the knowledge base',
    prompt: 'A question or a description — matched by meaning, not by substring',
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : 'Type something to look for.'),
  });
  if (!question?.trim()) return;

  try {
    const entries = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'Searching the knowledge base…' },
      () => client.listKnowledgeEntries({ q: question.trim(), limit: SEARCH_LIMIT }),
    );
    logInfo(`Knowledge search for "${question.trim()}": ${entries.length} result(s).`);
    await offer(deps, entries, {
      title: `Knowledge: ${question.trim()}`,
      empty: 'Nothing on file matches that.',
    });
  } catch (err) {
    showError('search the knowledge base', err);
  }
}

/** The conflicts nobody has settled — the list the user owes a decision on. */
export async function showConflicts(deps: KnowledgeCommandDeps): Promise<void> {
  const client = await deps.link.requireClient();
  if (!client) return;
  try {
    const entries = await client.listKnowledgeConflicts();
    await offer(deps, entries, {
      title: 'Unresolved conflicts',
      empty: 'No unresolved conflicts — every claim on file agrees with itself.',
    });
  } catch (err) {
    showError('list the unresolved conflicts', err);
  }
}

interface EntryPickItem extends vscode.QuickPickItem {
  entry: KnowledgeEntry;
}

/** Show a list of entries and open whichever one is picked. */
async function offer(
  deps: KnowledgeCommandDeps,
  entries: KnowledgeEntry[],
  opts: { title: string; empty: string },
): Promise<void> {
  if (entries.length === 0) {
    vscode.window.showInformationMessage(opts.empty);
    return;
  }
  const picked = await vscode.window.showQuickPick<EntryPickItem>(
    entries.map((entry) => ({
      label: `${entry.status === 'conflict' ? '$(warning) ' : ''}${entry.title || topicPath(entry)}`,
      description: entryDescription(entry),
      // The filing path and the scope are what tell two similar claims apart,
      // so they go on the row rather than only on the page behind it.
      detail: `${topicPath(entry)} · ${entry.scope}${entry.scopeId ? `: ${entry.scopeId}` : ''}`,
      entry,
    })),
    { title: opts.title, placeHolder: 'Pick an entry to read it', matchOnDetail: true },
  );
  if (!picked) return;
  await openEntry(deps, picked.entry.id);
}

// ---- curating --------------------------------------------------------------

/**
 * Move an entry to another scope.
 *
 * Re-filing is a correction like any other, so it goes through PATCH and
 * produces a new version with the reason attached — the entry's history says
 * where it used to live and why it moved.
 */
export async function refileEntry(
  deps: KnowledgeCommandDeps,
  arg: KnowledgeEntryItem | string | undefined,
): Promise<void> {
  const client = await deps.link.requireClient();
  const entry = await resolveEntry(client, arg);
  if (!client || !entry) return;

  const target = await pickKnowledgeScope(client, entry);
  if (!target) return;
  if (target.scope === entry.scope && (target.scopeId ?? '') === (entry.scopeId ?? '')) return;

  const reason = await askReason(
    'Why is this entry being re-filed?',
    `e.g. this is only true inside ${target.name}`,
  );
  if (!reason) return;

  try {
    await client.updateKnowledgeEntry(entry.id, {
      reason,
      scope: target.scope,
      ...(target.scopeId ? { scopeId: target.scopeId } : {}),
    });
    vscode.window.setStatusBarMessage(`Re-filed “${entry.title}” into ${target.name}.`, 5_000);
    deps.refresh();
  } catch (err) {
    showError('re-file the entry', err);
  }
}

/** Retire an entry: it stops being returned, and stays on file as history. */
export async function retireEntry(
  deps: KnowledgeCommandDeps,
  arg: KnowledgeEntryItem | string | undefined,
): Promise<void> {
  const client = await deps.link.requireClient();
  const entry = await resolveEntry(client, arg);
  if (!client || !entry) return;

  const reason = await askReason(
    'Why is this entry being retired?',
    'e.g. the API changed in 2.0 and this no longer holds',
  );
  if (!reason) return;

  const confirmed = await vscode.window.showWarningMessage(
    `Retire “${entry.title || topicPath(entry)}”?`,
    {
      modal: true,
      detail:
        'Agents stop being given it. The entry itself is kept as superseded history and stays ' +
        'readable with Show Superseded Entries turned on.',
    },
    'Retire',
  );
  if (confirmed !== 'Retire') return;

  try {
    await client.retireKnowledgeEntry(entry.id, reason);
    logInfo(`Retired knowledge entry '${entry.id}'.`);
    deps.refresh();
  } catch (err) {
    showError('retire the entry', err);
  }
}

/**
 * Destroy an entry and its history.
 *
 * Deliberately harder to reach than retiring, and the confirmation names what
 * is lost: the versions behind this one go too, so a claim deleted here leaves
 * no record that it was ever believed.
 */
export async function deleteEntry(
  deps: KnowledgeCommandDeps,
  arg: KnowledgeEntryItem | string | undefined,
): Promise<void> {
  const client = await deps.link.requireClient();
  const entry = await resolveEntry(client, arg);
  if (!client || !entry) return;

  const confirmed = await vscode.window.showWarningMessage(
    `Permanently delete “${entry.title || topicPath(entry)}”?`,
    {
      modal: true,
      detail:
        'The entry and its version history are destroyed. This cannot be undone — retiring it ' +
        'instead keeps the record of what was once believed and why it stopped being true.',
    },
    'Delete Permanently',
  );
  if (confirmed !== 'Delete Permanently') return;

  try {
    await client.deleteKnowledgeEntry(entry.id);
    KnowledgePanel.close(entry.id);
    logInfo(`Deleted knowledge entry '${entry.id}'.`);
    deps.refresh();
  } catch (err) {
    showError('delete the entry', err);
  }
}

// ---- helpers ---------------------------------------------------------------

interface ScopeTarget {
  scope: KnowledgeScope;
  scopeId?: string;
  name: string;
}

interface ScopePickItem extends vscode.QuickPickItem {
  target: ScopeTarget;
}

/**
 * Global, then every project and task the registry knows.
 *
 * Global leads because it is the right answer far more often than it looks:
 * knowledge ABOUT a public project is true for anyone who reads that code.
 * `project` scope is for what is only true inside the user's own work, and
 * getting that backwards is the easy mistake — hence the hint on the row.
 */
async function pickKnowledgeScope(
  client: SyndatisClient,
  entry: KnowledgeEntry,
): Promise<ScopeTarget | undefined> {
  const projects: ProjectWithTasks[] = await client.listProjects(true).catch(() => []);
  const items: ScopePickItem[] = [
    {
      label: '$(globe) Global',
      description: current(entry, 'global'),
      detail: 'True anywhere — including knowledge about someone else’s project',
      target: { scope: 'global', name: 'Global' },
    },
  ];
  for (const project of projects) {
    items.push({
      label: `$(folder-library) ${project.name}`,
      description: current(entry, 'project', project.id),
      detail: 'Only true inside this project of yours',
      target: { scope: 'project', scopeId: project.id, name: project.name },
    });
    for (const task of project.tasks ?? []) {
      items.push({
        label: `$(checklist) ${project.name} / ${task.name}`,
        description: current(entry, 'task', task.id),
        target: { scope: 'task', scopeId: task.id, name: `${project.name} / ${task.name}` },
      });
    }
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: `Re-file “${entry.title || topicPath(entry)}”`,
    placeHolder: 'Where is this claim valid?',
    matchOnDetail: true,
  });
  return picked?.target;
}

function current(entry: KnowledgeEntry, scope: KnowledgeScope, scopeId?: string): string | undefined {
  return entry.scope === scope && (entry.scopeId ?? '') === (scopeId ?? '') ? 'current' : undefined;
}

/** The entry a command was invoked on, whether from a row or by id. */
async function resolveEntry(
  client: SyndatisClient | undefined,
  arg: KnowledgeEntryItem | string | undefined,
): Promise<KnowledgeEntry | undefined> {
  if (arg instanceof KnowledgeEntryItem) return arg.entry;
  const id = entryIdOf(arg);
  if (!client || !id) return undefined;
  try {
    return (await client.getKnowledgeEntry(id)).entry;
  } catch (err) {
    showError('read the entry', err);
    return undefined;
  }
}

function entryIdOf(arg: KnowledgeEntryItem | string | undefined): string | undefined {
  if (typeof arg === 'string') return arg;
  return arg instanceof KnowledgeEntryItem ? arg.entry.id : undefined;
}

/** Undefined when the user escapes; the server rejects an empty reason. */
async function askReason(prompt: string, placeHolder: string): Promise<string | undefined> {
  const reason = await vscode.window.showInputBox({
    title: 'Reason',
    prompt,
    placeHolder,
    ignoreFocusOut: true,
    validateInput: (v) =>
      v.trim() ? undefined : 'A reason is required — the entry keeps its history, and history needs a why.',
  });
  return reason?.trim() || undefined;
}

function showError(action: string, err: unknown): void {
  // A 503 is the engine being unreachable rather than the request being wrong,
  // and the server's own message names the engine and the install hint.
  const unavailable = err instanceof ApiError && err.status === 503;
  const detail = err instanceof Error ? err.message : String(err);
  vscode.window.showErrorMessage(
    unavailable
      ? `Syndatis: the knowledge base is not available — ${detail}`
      : `Syndatis: could not ${action} — ${detail}`,
  );
}
