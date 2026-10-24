/**
 * A read-only webview showing one knowledge entry.
 *
 * A webview rather than a virtual document because an entry is mostly two
 * blocks of agent-written Markdown (the claim and the evidence) plus a
 * conflict note that has to be impossible to miss — rendering it as a preview
 * gets the Markdown for free from the transcript's own renderer and lets the
 * conflict banner carry a colour a plain text document could not.
 *
 * The document carries NO script: nothing here talks back to the extension,
 * so the CSP forbids scripts outright rather than nonce'ing one that would do
 * nothing. Editing an entry is a command on the tree, not a form on this page,
 * which is what keeps this panel free of any state to lose.
 */
import * as vscode from 'vscode';

import type { KnowledgeEntry, KnowledgeRelations } from '../api/types';
import { topicPath } from '../views/knowledge-grouping';
import { renderKnowledgeEntry } from '../webview/knowledge-entry';

const VIEW_TYPE = 'syndatis.knowledgeEntry';

export class KnowledgePanel {
  /** One panel per entry, so opening the same entry twice reveals the first. */
  private static readonly open = new Map<string, KnowledgePanel>();

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    entryId: string,
  ) {
    KnowledgePanel.open.set(entryId, this);
    this.panel.onDidDispose(() => KnowledgePanel.open.delete(entryId));
  }

  static show(
    extensionUri: vscode.Uri,
    view: { entry: KnowledgeEntry; relations: KnowledgeRelations; relatedTitles?: Record<string, string> },
  ): void {
    const existing = KnowledgePanel.open.get(view.entry.id);
    const panel =
      existing?.panel ??
      vscode.window.createWebviewPanel(VIEW_TYPE, panelTitle(view.entry), vscode.ViewColumn.Active, {
        enableScripts: false,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')],
      });
    panel.title = panelTitle(view.entry);
    panel.iconPath = new vscode.ThemeIcon(view.entry.status === 'conflict' ? 'warning' : 'book');
    panel.webview.html = render(panel.webview, extensionUri, view);
    if (existing) {
      panel.reveal();
      return;
    }
    new KnowledgePanel(panel, view.entry.id);
  }

  /** Close the panel for an entry that no longer exists. */
  static close(entryId: string): void {
    KnowledgePanel.open.get(entryId)?.panel.dispose();
  }

  static disposeAll(): void {
    for (const panel of [...KnowledgePanel.open.values()]) panel.panel.dispose();
    KnowledgePanel.open.clear();
  }
}

function panelTitle(entry: KnowledgeEntry): string {
  return entry.title?.trim() || topicPath(entry);
}

function render(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  view: { entry: KnowledgeEntry; relations: KnowledgeRelations; relatedTitles?: Record<string, string> },
): string {
  const style = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'style.css'),
  );
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'none'; font-src ${webview.cspSource};" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${style}" />
<title>${escapeTitle(panelTitle(view.entry))}</title>
</head>
<body class="knowledge">
${renderKnowledgeEntry(view)}
</body>
</html>`;
}

/** The title sits in an element, so only the tag-opening characters matter. */
function escapeTitle(title: string): string {
  return title.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] ?? c);
}
