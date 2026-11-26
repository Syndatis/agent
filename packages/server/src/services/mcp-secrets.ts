import { McpService } from '@syndatis-agent/core/services';
import type { McpServerConfig } from '@syndatis-agent/core/types/mcp';

import { badRequest } from '../server/http-error.js';

/**
 * An MCP server's `env` values (stdio) and `headers` values (http, sse) carry
 * tokens, so they never leave the server in a list or a read, as connection
 * keys do not (services/connection-keys.ts). Each saved value goes out as a
 * placeholder naming its server, field and key, and every route that takes a
 * configuration back (update, create, test) reads a placeholder as "the value
 * on file". A form that loads a server and sends its maps back unchanged keeps
 * every value; an entry it leaves out of a map it sends is gone, as before.
 */
export const STORED_VALUE_PREFIX = '********stored-value:';

const SECRET_FIELDS = ['env', 'headers'] as const;
type SecretField = typeof SECRET_FIELDS[number];
type Secrets = Pick<McpServerConfig, 'name' | SecretField>;

export function storedValuePlaceholder(server: string, field: SecretField, key: string): string {
  return `${STORED_VALUE_PREFIX}${encodeURIComponent(server)}:${field}:${encodeURIComponent(key)}`;
}

export function isStoredValuePlaceholder(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(STORED_VALUE_PREFIX);
}

/** The server as a client may see it: each saved env and header value replaced by its placeholder. */
export function withoutSecrets<T extends Secrets>(server: T): T;
export function withoutSecrets<T extends Secrets>(server: T | null | undefined): T | null | undefined;
export function withoutSecrets<T extends Secrets>(server: T | null | undefined): T | null | undefined {
  if (!server || typeof server.name !== 'string') return server;
  const masked: T = { ...server };
  for (const field of SECRET_FIELDS) {
    const values = server[field];
    if (!values || typeof values !== 'object') continue;
    masked[field] = Object.fromEntries(Object.entries(values).map(([key, value]) =>
      [key, typeof value === 'string' && value ? storedValuePlaceholder(server.name, field, key) : value])) as T[SecretField];
  }
  return masked;
}

/** The value a placeholder stands for, or a 400 when nothing is on file for it. */
async function storedValue(placeholder: string, servers: Map<string, McpServerConfig | null>): Promise<string> {
  const [server, field, key] = placeholder.slice(STORED_VALUE_PREFIX.length).split(':').map((part) => {
    try { return decodeURIComponent(part); } catch { return ''; }
  });
  if (!servers.has(server)) servers.set(server, server ? await McpService.getServer(server).catch(() => null) : null);
  const values = (field === 'env' || field === 'headers') ? servers.get(server)?.[field] : undefined;
  const value = key && values && Object.hasOwn(values, key) ? values[key] : undefined;
  if (typeof value !== 'string') {
    throw badRequest(`The ${field === 'headers' ? 'header' : 'variable'} '${key}' saved with MCP server '${server}' is not available. Enter it again.`);
  }
  return value;
}

/**
 * A configuration about to be saved or tested: each placeholder in its `env`
 * and `headers` becomes the value it names (its own server's, or another's
 * when copied). Other values, and a field set to null, pass as sent.
 */
export async function withStoredSecrets<T extends Partial<Record<SecretField, unknown>>>(config: T): Promise<T> {
  const servers = new Map<string, McpServerConfig | null>();
  let resolved = config;
  for (const field of SECRET_FIELDS) {
    const values = config[field];
    if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
    const entries = Object.entries(values as Record<string, unknown>);
    if (!entries.some(([, value]) => isStoredValuePlaceholder(value))) continue;
    const next: Record<string, unknown> = {};
    for (const [key, value] of entries) next[key] = isStoredValuePlaceholder(value) ? await storedValue(value, servers) : value;
    resolved = { ...resolved, [field]: next };
  }
  return resolved;
}
