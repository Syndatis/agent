/**
 * "Knowledge" view: scope → type → topic → entry.
 *
 * The user's own window onto the knowledge base. Agents read it under the
 * scope of the session they run in — one project's knowledge never reaches
 * another's — but the user owns all of it, so nothing here is scope-filtered:
 * the scopes are the top level precisely so the shape of the base is the first
 * thing visible.
 *
 * Fetched level by level rather than whole, because a base can hold thousands
 * of entries across scopes the user never opens, and the engine is a Python
 * process behind an MCP stdio pipe — not something to sweep on a timer. For
 * the same reason this view does NOT poll: it refreshes when asked, when the
 * link changes, and when the user looks at it.
 */
import * as vscode from 'vscode';

import type { KnowledgeEntry, KnowledgeScopeSummary } from '../api/types';
import { logError, logInfo } from '../log';
import type { ServerLink } from '../server-link';

import {
  buildEntryRows,
  buildScopeRows,
  buildTopicRows,
  buildTypeRows,
  topicPath,
  type EntryRow,
  type IconSpec,
  type KnowledgeFetch,
  type KnowledgeRow,
  type ScopeRow,
  type TopicRow,
  type TypeRow,
} from './knowledge-grouping';

/** Where the "show superseded" toggle is remembered between window reloads. */
const SHOW_SUPERSEDED_KEY = 'syndatis.knowledge.showSuperseded';

/**
 * How many entries one topic lists. The server clamps this to 50 whatever we
 * ask, so the number documents the intent rather than raising the ceiling.
 */
const ENTRY_LIMIT = 50;

export class KnowledgeScopeItem extends vscode.TreeItem {
  constructor(readonly row: ScopeRow) {
    super(row.label, vscode.TreeItemCollapsibleState.Collapsed);
    const { summary } = row;
    this.id = row.key;
    this.description = row.description;
    this.iconPath = icon(row.icon);
    this.tooltip = new vscode.MarkdownString(
      [
        `**${row.label}**${summary.orphaned ? ' — _orphaned_' : ''}`,
        '',
        `- Scope: \`${summary.scope}\`${summary.scopeId ? ` \`${summary.scopeId}\`` : ''}`,
        `- Entries: ${summary.entries}`,
        summary.conflicts > 0 ? `- Unresolved conflicts: ${summary.conflicts}` : undefined,
        summary.updatedAt ? `- Last written: ${new Date(summary.updatedAt).toLocaleString()}` : undefined,
        summary.orphaned
          ? '\nThe project or task this knowledge was filed under no longer exists. ' +
            'The entries are still live — re-file or retire them.'
          : undefined,
      ]
        .filter((line) => line !== undefined)
        .join('\n'),
    );
    this.contextValue = summary.orphaned ? 'knowledge.scope.orphaned' : 'knowledge.scope';
  }
}

export class KnowledgeTypeItem extends vscode.TreeItem {
  constructor(
    readonly row: TypeRow,
    /** The scope whose branch this row sits in; its topics' entries are fetched with it. */
    readonly scope: KnowledgeScopeSummary,
  ) {
    super(row.label, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = row.key;
    this.description = row.description;
    this.iconPath = icon(row.icon);
    this.tooltip = new vscode.MarkdownString(`**${row.label}** — ${row.description}`);
    this.contextValue = 'knowledge.type';
  }
}

export class KnowledgeTopicItem extends vscode.TreeItem {
  constructor(
    readonly row: TopicRow,
    /** The scope whose branch this row sits in; its entries are fetched with it. */
    readonly scope: KnowledgeScopeSummary,
  ) {
    super(row.label, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = row.key;
    this.description = row.description;
    this.iconPath = icon(row.icon);
    this.tooltip = new vscode.MarkdownString(
      [
        `**${row.label}**`,
        '',
        `- Path: \`${topicPath(row.topic)}\``,
        `- Entries: ${row.topic.count}`,
        row.topic.conflicts > 0 ? `- Unresolved conflicts: ${row.topic.conflicts}` : undefined,
      ]
        .filter((line) => line !== undefined)
        .join('\n'),
    );
    this.contextValue = 'knowledge.topic';
  }
}

export class KnowledgeEntryItem extends vscode.TreeItem {
  constructor(readonly row: EntryRow) {
    super(row.label, vscode.TreeItemCollapsibleState.None);
    const { entry } = row;
    this.id = row.key;
    this.description = row.description;
    this.iconPath = icon(row.icon);
    this.tooltip = new vscode.MarkdownString(
      [
        `**${row.label}**`,
        '',
        `- Path: \`${topicPath(entry)}\``,
        `- Scope: \`${entry.scope}\`${entry.scopeId ? ` \`${entry.scopeId}\`` : ''}`,
        `- Confidence: \`${entry.confidence}\` · status \`${entry.status}\` · v${entry.version}`,
        entry.tags.length ? `- Tags: ${entry.tags.join(', ')}` : undefined,
        entry.origin ? `- Recorded by: \`${entry.origin}\`` : undefined,
        `- Updated: ${new Date(entry.updatedAt).toLocaleString()}`,
        entry.conflictNote ? `\n**Unresolved conflict:** ${entry.conflictNote}` : undefined,
      ]
        .filter((line) => line !== undefined)
        .join('\n'),
    );
    // Word-delimited, so `viewItem =~ /\bconflict\b/` works in a `when` clause.
    this.contextValue = `knowledge.entry.${entry.status}`;
    this.command = {
      command: 'syndatis.knowledge.openEntry',
      title: 'Open Knowledge Entry',
      arguments: [entry.id],
    };
  }

  get entry(): KnowledgeEntry {
    return this.row.entry;
  }
}

/**
 * A non-entry row explaining why there is nothing else here.
 *
 * A row, never `TreeView.message`, for the reason spelled out on the Sessions
 * view's NoticeItem: assigning that property from inside `getChildren`
 * re-enters the refresh it is being called from. It matters more here than
 * there — an unreachable engine is the single most likely state of this view,
 * and rendering it as an empty tree tells the user their knowledge base is
 * empty when it is merely out of reach.
 */
export class KnowledgeNoticeItem extends vscode.TreeItem {
  constructor(message: string, detail?: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.contextValue = 'notice';
    this.iconPath = new vscode.ThemeIcon('info');
    this.tooltip = detail ? new vscode.MarkdownString(detail) : undefined;
  }
}

export type KnowledgeTreeRow =
  | KnowledgeScopeItem
  | KnowledgeTypeItem
  | KnowledgeTopicItem
  | KnowledgeEntryItem
  | KnowledgeNoticeItem;

export class KnowledgeTreeProvider
  implements vscode.TreeDataProvider<KnowledgeTreeRow>, vscode.Disposable
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly link: ServerLink,
    /** Where the "show superseded" toggle is persisted; omit to keep it in RAM. */
    private readonly state?: vscode.Memento,
  ) {
    this.disposables.push(link.onDidChange(() => this.refresh()));
  }

  /** Bind to the created view so a look at it retries a dead link. */
  attach(view: vscode.TreeView<KnowledgeTreeRow>): void {
    this.disposables.push(
      view.onDidChangeVisibility((e) => {
        if (!e.visible) return;
        if (this.link.current.status === 'error') void this.link.connect();
        this.refresh();
      }),
    );
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  get showSuperseded(): boolean {
    return this.state?.get<boolean>(SHOW_SUPERSEDED_KEY) === true;
  }

  async toggleSuperseded(): Promise<boolean> {
    const next = !this.showSuperseded;
    await this.state?.update(SHOW_SUPERSEDED_KEY, next);
    this.refresh();
    return next;
  }

  getTreeItem(element: KnowledgeTreeRow): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: KnowledgeTreeRow): Promise<KnowledgeTreeRow[]> {
    const client = await this.link.ensureClient();
    if (!client) {
      return [
        new KnowledgeNoticeItem(
          `Not connected to the Syndatis server (${this.link.current.status}).`,
        ),
      ];
    }

    if (element instanceof KnowledgeScopeItem) {
      // Narrowed to this exact project or task, not merely to its kind: with
      // two projects on file, asking by kind returned the union of both and
      // the foreign topics opened onto empty branches.
      const topics = await attempt(`topics of ${element.row.label}`, () =>
        client.listKnowledgeTopics({
          scope: element.row.summary.scope,
          scopeId: element.row.summary.scopeId,
        }),
      );
      return render(buildTypeRows(element.row.key, topics), element.row.summary);
    }

    if (element instanceof KnowledgeTypeItem) {
      return render(buildTopicRows(element.row.key, { items: element.row.topics }), element.scope);
    }

    if (element instanceof KnowledgeTopicItem) {
      const { topic } = element.row;
      const entries = await attempt(`entries of ${element.row.label}`, () =>
        client.listKnowledgeEntries({
          type: topic.type,
          subtype: topic.subtype,
          topic: topic.topic,
          scope: element.scope.scope,
          scopeId: element.scope.scopeId,
          limit: ENTRY_LIMIT,
          includeSuperseded: this.showSuperseded,
        }),
      );
      return render(buildEntryRows(element.row.key, entries), element.scope);
    }

    if (element) return [];

    // Status first: every other route answers 503 when the engine is down, and
    // only this one says why in terms the user can act on.
    const status = await client.getKnowledgeStatus().catch((err: unknown) => {
      logError('Knowledge view: could not read the engine status', err);
      return undefined;
    });
    const scopes = status?.available === false
      ? { items: [] as KnowledgeScopeSummary[] }
      : await attempt('scopes', () => client.listKnowledgeScopes());

    logInfo(
      `Knowledge view: available=${status?.available ?? 'unknown'} | ` +
        `scopes=${scopes.error ? `FAILED (${scopes.error})` : scopes.items.length} | ` +
        `showSuperseded=${this.showSuperseded} | server=${this.link.current.status}`,
    );
    return render(buildScopeRows(status, scopes));
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
    for (const d of this.disposables) d.dispose();
  }
}

// ---- helpers ---------------------------------------------------------------

/**
 * Turn the plain rows into tree items. The scope travels down with them
 * because an entry's fetch needs the scope id, which neither the topic nor the
 * entry row carries on its own.
 */
function render(rows: KnowledgeRow[], scope?: KnowledgeScopeSummary): KnowledgeTreeRow[] {
  return rows.map((row) => {
    switch (row.kind) {
      case 'scope':
        return new KnowledgeScopeItem(row);
      case 'type':
        return new KnowledgeTypeItem(row, scope!);
      case 'topic':
        return new KnowledgeTopicItem(row, scope!);
      case 'entry':
        return new KnowledgeEntryItem(row);
      default:
        return new KnowledgeNoticeItem(row.message, row.detail);
    }
  });
}

async function attempt<T>(label: string, run: () => Promise<T[]>): Promise<KnowledgeFetch<T>> {
  try {
    return { items: await run() };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logError(`Knowledge view: could not fetch ${label}`, err);
    return { items: [], error };
  }
}

function icon(spec: IconSpec): vscode.ThemeIcon {
  return spec.color
    ? new vscode.ThemeIcon(spec.icon, new vscode.ThemeColor(spec.color))
    : new vscode.ThemeIcon(spec.icon);
}
