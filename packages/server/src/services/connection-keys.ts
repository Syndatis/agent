import { ConnectionService } from '@syndatis-agent/core/services';

import { badRequest } from '../server/http-error.js';

/**
 * Connection API keys never leave the server in a list or a read. A saved
 * key goes out as a placeholder naming its connection, and every route that
 * takes a key back (update, create, test, model discovery) reads that
 * placeholder as "the key on file". The forms of every client load a
 * connection, show the key field, and send it back unchanged, so they keep
 * working without knowing about it. Export is the exception: it is the
 * explicit way to move a connection with its key.
 */
export const STORED_KEY_PREFIX = '********stored-key:';

interface Keyed { id?: unknown; apiKey?: unknown }

export function storedKeyPlaceholder(connectionId: string): string {
  return `${STORED_KEY_PREFIX}${connectionId}`;
}

export function isStoredKeyPlaceholder(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(STORED_KEY_PREFIX);
}

/** The connection as a client may see it: a saved key replaced by its placeholder. */
export function withoutKey<T extends Keyed>(connection: T): T;
export function withoutKey<T extends Keyed>(connection: T | null | undefined): T | null | undefined;
export function withoutKey<T extends Keyed>(connection: T | null | undefined): T | null | undefined {
  if (!connection || typeof connection.apiKey !== 'string' || !connection.apiKey || typeof connection.id !== 'string' || !connection.id) return connection;
  return { ...connection, apiKey: storedKeyPlaceholder(connection.id) };
}

/** The key a placeholder stands for, or a 400 when its connection has none. */
export async function storedKey(placeholder: string): Promise<string> {
  const id = placeholder.slice(STORED_KEY_PREFIX.length);
  const connection = id ? await ConnectionService.getConnection(id).catch(() => null) : null;
  if (!connection?.apiKey) {
    throw badRequest(`The API key saved with connection '${id}' is not available. Enter the key again.`);
  }
  return connection.apiKey;
}

/** A body about to be saved as a new connection or tested: a placeholder becomes the key it names. */
export async function withStoredKey<T extends Keyed>(config: T): Promise<T> {
  if (!isStoredKeyPlaceholder(config.apiKey)) return config;
  return { ...config, apiKey: await storedKey(config.apiKey) };
}

/**
 * An update to connection `id`: its own placeholder means "keep the key",
 * so it is left out of the update (a field left out is kept); another
 * connection's placeholder copies that key. `null` (clear the key) and a new
 * key pass through as sent.
 */
export async function keyUpdate<T extends Keyed>(id: string, updates: T): Promise<T> {
  if (!isStoredKeyPlaceholder(updates.apiKey)) return updates;
  if (updates.apiKey === storedKeyPlaceholder(id)) {
    const { apiKey: _kept, ...rest } = updates;
    return rest as T;
  }
  return { ...updates, apiKey: await storedKey(updates.apiKey) };
}
