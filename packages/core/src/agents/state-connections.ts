/**
 * The connection a workflow state names: a connection id, or a `${param}`
 * reference resolved against the run's parameters (`${mainConnection}`).
 * One resolution for every state type that takes a `connectionId`.
 */
import type { ConnectionConfig } from '../types/connection.js';
import { substituteParams } from '../types/provider.js';

/**
 * The connection id `ref` names under `params`; `undefined` when `ref` is
 * empty or still holds a `${param}` the run did not supply.
 */
export function connectionRefId(ref: string | undefined, params: Map<string, unknown>): string | undefined {
  if (!ref?.trim()) return undefined;
  const id = substituteParams(ref, params).trim();
  return id && !id.includes('${') ? id : undefined;
}

export interface ResolvedStateConnection {
  /** The id `ref` resolved to. */
  id?: string;
  /** The stored connection, or null when there is none under `id`. */
  connection: ConnectionConfig | null;
  /** `ref` was given but names a `${param}` the run did not supply. */
  unresolved?: boolean;
}

/** Resolve `ref` (see {@link connectionRefId}) and load the connection it names. */
export async function resolveStateConnection(
  ref: string | undefined,
  params: Map<string, unknown>,
): Promise<ResolvedStateConnection> {
  if (!ref?.trim()) return { connection: null };
  const id = connectionRefId(ref, params);
  if (!id) return { connection: null, unresolved: true };
  const { ConnectionService } = await import('../services/ConnectionService.js');
  const connection = ((await ConnectionService.getConnection(id)) as ConnectionConfig | null) ?? null;
  return { id, connection };
}
