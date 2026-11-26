/**
 * Restart the server the extension talks to (`POST /api/system/restart`),
 * and wait for its new boot to answer before reconnecting.
 *
 * The server answers the request, then goes; a new boot is told apart from
 * the old one by its `bootId` on the unauthenticated `/api/health`.
 */
import { waitForNewBoot } from '@syndatis-agent/api-client';
import * as vscode from 'vscode';

import { showError } from '../log';
import type { ServerLink } from '../server-link';

const RESTART_TIMEOUT_MS = 90_000;

export async function restartServer(link: ServerLink, onBack: () => void): Promise<void> {
  const client = await link.requireClient();
  if (!client) return;
  const confirmed = await vscode.window.showWarningMessage(
    `Restart the Syndatis server at ${client.server}?`,
    {
      modal: true,
      detail:
        'Running chats and workflows are stopped and recorded; after the restart they wait on the dashboard under Paused, ' +
        'with a Resume button. Every client of this server (desktop, CLI, other editors) loses its connection for a while.',
    },
    'Restart',
  );
  if (confirmed !== 'Restart') return;
  let bootId: string;
  try {
    ({ bootId } = await client.restartServer());
  } catch (err) {
    showError('restart the server', err);
    return;
  }
  const back = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Restarting the Syndatis server…' },
    () => waitForNewBoot((signal) => client.getServerHealth(signal), bootId, { timeoutMs: RESTART_TIMEOUT_MS }).then(
      () => true,
      () => false,
    ),
  );
  if (!back) {
    vscode.window.showErrorMessage('Syndatis: no new server boot answered within 90 s. Check the server before retrying.');
    return;
  }
  // The new boot holds no session for our cookie: log in again.
  await link.connect();
  onBack();
  vscode.window.setStatusBarMessage('The Syndatis server restarted.', 5000);
}
