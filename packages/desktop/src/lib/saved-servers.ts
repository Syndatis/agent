/**
 * The servers this phone knows, each with its API key, and moving between
 * them. The one in use stays under `syndatis.serverUrl` / `syndatis.apiKey`,
 * where the rest of the client reads it; an address appears once in the list.
 */
import {
  API_KEY_STORAGE_KEY,
  checkServer,
  describeLoginFailure,
  getStoredServerUrl,
  setApiKey,
  setServerUrl,
  storeApiKey,
  verifyApiKey,
} from './api';
import { readSetting, writeSetting } from './local-setting';

export const SAVED_SERVERS_KEY = 'syndatis.savedServers';

export interface SavedServer {
  url: string;
  key: string;
  /** What the user calls it; empty shows the host. */
  name: string;
}

/** The address as it is kept and compared, or null when it is not a full http(s) URL. */
export function normalizeServerUrl(value: string): string | null {
  const trimmed = value.trim().replace(/\/+$/, '');
  try {
    const { protocol, host } = new URL(trimmed);
    return host && (protocol === 'http:' || protocol === 'https:') ? trimmed : null;
  } catch {
    return null;
  }
}

export function serverLabel(server: Pick<SavedServer, 'name' | 'url'>): string {
  if (server.name) return server.name;
  try {
    return new URL(server.url).host;
  } catch {
    return server.url;
  }
}

function isSavedServer(value: unknown): value is SavedServer {
  const v = value as Partial<SavedServer> | null;
  return !!v && typeof v.url === 'string' && typeof v.key === 'string' && typeof v.name === 'string';
}

/**
 * The saved servers. The one in use is among them even when it was entered
 * before there was a list.
 */
export function readSavedServers(currentUrl: string | null = getStoredServerUrl()): SavedServer[] {
  let saved: SavedServer[] = [];
  try {
    const stored: unknown = JSON.parse(readSetting(SAVED_SERVERS_KEY) ?? '[]');
    if (Array.isArray(stored)) saved = stored.filter(isSavedServer);
  } catch {
    // An unreadable list is an empty one.
  }
  const current = currentUrl ? normalizeServerUrl(currentUrl) : null;
  if (current && !saved.some((s) => s.url === current)) {
    saved = [{ url: current, key: readSetting(API_KEY_STORAGE_KEY) ?? '', name: '' }, ...saved];
  }
  return saved;
}

/** Save a server in place of the entry for `replaces` (its own address by default), or at the end. */
export function saveServer(list: SavedServer[], server: SavedServer, replaces = server.url): SavedServer[] {
  const at = list.findIndex((s) => s.url === replaces);
  const next = at < 0 ? [...list, server] : list.map((s, i) => (i === at ? server : s));
  const unique = next.filter((s) => s === server || s.url !== server.url);
  writeSetting(SAVED_SERVERS_KEY, JSON.stringify(unique));
  return unique;
}

export function removeServer(list: SavedServer[], url: string): SavedServer[] {
  const next = list.filter((s) => s.url !== url);
  writeSetting(SAVED_SERVERS_KEY, JSON.stringify(next));
  return next;
}

/** Why the server cannot be used, or null when it answered and took the key. */
export async function tryServer({ url, key }: Pick<SavedServer, 'url' | 'key'>): Promise<string | null> {
  const reachable = await checkServer(url);
  if (!reachable.ok) return reachable.reason;
  try {
    await verifyApiKey(url, key);
    return null;
  } catch (err) {
    return describeLoginFailure(err, url);
  }
}

/** Make this the server in use, from the next request on and at the next launch. */
export function activateServer({ url, key }: Pick<SavedServer, 'url' | 'key'>): void {
  setServerUrl(url);
  setApiKey(key);
  storeApiKey(key);
}
