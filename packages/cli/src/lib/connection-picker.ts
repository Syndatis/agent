import type { LLMExecutor } from '@syndatis-agent/core/classes/LLMExecutor';
import { ConnectionService } from '@syndatis-agent/core/services/ConnectionService';
import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import inquirer from 'inquirer';

export interface ConnectionPickerOptions {
  connectionId?: string;
  message?: string;
  beforePrompt?: () => void;
  afterPrompt?: () => void;
}

/** Resolve an explicit connection, auto-pick the only one, or show one consistent picker. */
export async function selectConnection(
  options: ConnectionPickerOptions = {},
): Promise<ConnectionConfig> {
  if (options.connectionId) {
    const connection = await ConnectionService.getConnection(options.connectionId);
    if (!connection) throw new Error(`Connection '${options.connectionId}' not found`);
    return connection;
  }

  // A deactivated connection (out of credit, say) is not offered.
  const connections = (await ConnectionService.listConnections()).filter((c) => c.active !== false);
  if (connections.length === 0) {
    throw new Error('No active connections configured. Add or activate one via the desktop app first.');
  }
  if (connections.length === 1) return connections[0];

  options.beforePrompt?.();
  try {
    const { selectedConnection } = await inquirer.prompt<{ selectedConnection: string }>({
      type: 'select',
      name: 'selectedConnection',
      message: options.message ?? 'Select a connection:',
      choices: connections.map((connection) => ({
        name: `${connection.name} (${connection.provider}${connection.model ? `/${connection.model}` : ''})`,
        value: connection.id,
      })),
    });
    const connection = connections.find((candidate) => candidate.id === selectedConnection);
    if (!connection) throw new Error('No connection selected');
    return connection;
  } finally {
    options.afterPrompt?.();
  }
}

export async function selectExecutor(options: ConnectionPickerOptions = {}): Promise<LLMExecutor> {
  return ConnectionService.createExecutor(await selectConnection(options));
}

/** The default native connection (what workflows run on when none is named), or why there is none. */
export async function defaultConnection(): Promise<ConnectionConfig> {
  const id = await ConnectionService.getDefaultExecutorConnectionId();
  const connection = id ? await ConnectionService.getConnection(id) : null;
  if (!connection) {
    throw new Error('No active text connection is configured. Add one for workflows, personas and one-shot requests.');
  }
  return connection;
}
