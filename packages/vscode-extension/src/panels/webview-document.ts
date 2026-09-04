import { randomBytes } from 'node:crypto';

import type * as vscode from 'vscode';

export interface WebviewDocumentOptions {
  script: vscode.Uri;
  style: vscode.Uri;
  title: string;
  bodyClass: string;
}

export function renderWebviewDocument(
  webview: vscode.Webview,
  options: WebviewDocumentOptions,
): string {
  const nonce = randomBytes(24).toString('base64url');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${options.style}" />
<title>${options.title}</title>
</head>
<body class="${options.bodyClass}">
<div id="root"></div>
<script nonce="${nonce}" src="${options.script}"></script>
</body>
</html>`;
}
