/**
 * Restart the server the extension talks to (`POST /api/system/restart`),
 * and wait for its new boot to answer before reconnecting.
 *
 * The server answers the request, then goes; a new boot is told apart from
 * the old one by its `bootId` on the unauthenticated `/api/health`.
 */
import * as vscode from 'vscode';

import type { ServerHealth } from '../api/workspace-types';
import type { ServerLink } from '../server-link';

const RESTART_TIMEOUT_MS = 90_000;
const HEALTH_POLL_MS = 1_000;

/** Whether `health` comes from a boot other than `previousBootId`. */
export function isNewBoot(previousBootId: string, health: ServerHealth | undefined): boolean {
  return health?.status === 'ok' && !!health.bootId && health.bootId !== previousBootId;
}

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
    const detail = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Syndatis: could not restart the server — ${detail}`);
    return;
  }
  const back = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Restarting the Syndatis server…' },
    async () => {
      const deadline = Date.now() + RESTART_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, HEALTH_POLL_MS));
        const health = await client.getServerHealth().catch(() => undefined);
        if (isNewBoot(bootId, health)) return true;
      }
      return false;
    },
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
