/**
 * What the server's upkeep passes (knowledge consolidation, disk cleanup)
 * share: they start a maintenance workflow as a session of this server, follow
 * its status, and pick the connection it runs on.
 */
import { ConnectionService } from '@syndatis-agent/core/services';
import { isAgentProvider } from '@syndatis-agent/core/types/connection';

/** What the passes need of the session manager. */
export interface MaintenanceSessions {
  createWorkflowSession(params: {
    workflowId: string;
    projectId: string;
    taskId: string;
    title: string;
    connectionId: string;
    params: Record<string, unknown>;
  }): Promise<string>;
  getSession(id: string): { getSnapshot(): { status: string } } | null;
}

export type MaintenanceConnection = { id: string; error?: undefined } | { id?: undefined; error: string };

/** A run's status, or 'gone' once the server no longer has it loaded. */
export function maintenanceRunStatus(manager: MaintenanceSessions, sessionId: string): string {
  return manager.getSession(sessionId)?.getSnapshot().status ?? 'gone';
}

/**
 * The connection a maintenance workflow runs on: the configured one, else the
 * default native connection. A missing or deactivated connection is refused,
 * and so is a CLI connection, since a workflow cannot run on one.
 *
 * @param setting where the user sets the connection, for the message when none is found.
 * @param workflow the workflow's name in the messages, e.g. "the cleanup workflow".
 */
export async function resolveMaintenanceConnection(
  configured: string | undefined,
  { setting, workflow }: { setting: string; workflow: string },
): Promise<MaintenanceConnection> {
  const id = configured ?? (await ConnectionService.getDefaultExecutorConnectionId());
  if (!id) return { error: `No connection to run it on: set ${setting}, or star a default connection.` };
  const connection = await ConnectionService.getConnection(id);
  if (!connection) return { error: `The connection '${id}' does not exist.` };
  const name = connection.name || id;
  if (!(await ConnectionService.canRun(connection))) return { error: `The connection '${name}' is deactivated.` };
  if (isAgentProvider(connection.provider)) {
    return { error: `The connection '${name}' runs a CLI and cannot run ${workflow}: pick a text connection.` };
  }
  return { id };
}
