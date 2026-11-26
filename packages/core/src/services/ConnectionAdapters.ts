/**
 * Connection adapters — per-provider quirk handling without a class per provider.
 *
 * Some endpoints need small, non-standard adjustments that have nothing to do
 * with the wire protocol: an extra header, a pinned session id, a tweaked
 * setting. Subclassing an executor for each of those multiplies classes that
 * differ by one line and forces `createExecutor` to grow a case per vendor.
 *
 * Instead, an adapter is a small object that declares (a) which connections it
 * applies to and (b) what it contributes. `ConnectionService.createExecutor`
 * consults the registry, merges what matches, and builds one of the existing
 * executors.
 *
 * Two hook points exist because they run at different times:
 *   - `headers()` is collected BEFORE the SDK client is constructed, since
 *     clients take their default headers at construction and do not expose a
 *     way to add them afterwards.
 *   - `apply()` runs AFTER, for anything expressible through the executor's
 *     own setters.
 *
 * Adding a quirk should mean adding one object here (or calling
 * `registerConnectionAdapter` from outside core), never a new executor class.
 * A quirk that is purely a static header needs no code at all — put it in the
 * connection's `metadata.headers` and `metadataHeadersAdapter` will carry it.
 */

import { randomUUID } from 'node:crypto';

import type { LLMExecutor } from '../classes/LLMExecutor.js';
import type { ConnectionConfig } from '../types/connection.js';

/**
 * Per-construction context handed to every adapter.
 */
export interface AdapterContext {
  /**
   * Identifier that must stay stable for the lifetime of one conversation and
   * differ between conversations. Providers that shard state server-side (see
   * `openCodeAdapter`) key on this, so reusing one id across unrelated runs
   * would cross their histories, and changing it mid-run would lose context.
   *
   * Defaults to a fresh UUID per executor, which is right when one executor
   * serves one conversation. Callers that outlive a single executor — a
   * resumed workflow rebuilding its executor — should pass their own persisted
   * id so the provider still sees one continuous session.
   */
  sessionId: string;
}

/**
 * A single provider quirk. Both contribution hooks are optional; an adapter
 * that implements neither matches but does nothing.
 */
export interface ConnectionAdapter {
  /** Stable identifier, used for de-duplication and diagnostics. */
  readonly name: string;

  /** Whether this adapter applies to the given connection. */
  matches(config: ConnectionConfig): boolean;

  /**
   * Extra default headers merged into the SDK client at construction.
   * Later adapters in the registry win on key collisions.
   */
  headers?(config: ConnectionConfig, context: AdapterContext): Record<string, string>;

  /** Adjustments expressible through the executor's own setters. */
  apply?(executor: LLMExecutor, config: ConnectionConfig, context: AdapterContext): void;
}

/** Host of a base URL, lower-cased, or null when absent/unparseable. */
function hostOf(baseUrl?: string): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).host.toLowerCase();
  } catch {
    return null;
  }
}

/** Whether `host` is `domain` or a subdomain of it. */
function isHost(host: string | null, domain: string): boolean {
  return host === domain || (host?.endsWith(`.${domain}`) ?? false);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Coerce a metadata blob into string headers, dropping entries whose value
 * cannot be represented as one. Metadata is user-authored JSON, so it is not
 * safe to assume the shape.
 */
function toHeaderRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string') out[key] = raw;
    else if (typeof raw === 'number' || typeof raw === 'boolean') out[key] = String(raw);
  }
  return out;
}

/**
 * OpenCode (opencode.ai) rejects requests without a session header and treats
 * the value as the conversation key, so it must be stable for the run.
 *
 * Matched on host rather than provider: these connections are configured as
 * generic `openai-compatible`, so the provider field does not identify them.
 */
export const openCodeAdapter: ConnectionAdapter = {
  name: 'opencode',
  matches: (config) => isHost(hostOf(config.baseUrl), 'opencode.ai'),
  headers: (_config, context) => ({ 'x-opencode-session': context.sessionId }),
};

/**
 * Generic escape hatch: `metadata.headers` on a connection is sent verbatim.
 * Registered last so an explicit per-connection header overrides whatever a
 * built-in adapter computed for the same key.
 */
export const metadataHeadersAdapter: ConnectionAdapter = {
  name: 'metadata-headers',
  matches: (config) => Object.keys(toHeaderRecord(config.metadata?.headers)).length > 0,
  headers: (config) => toHeaderRecord(config.metadata?.headers),
};

const registry: ConnectionAdapter[] = [openCodeAdapter, metadataHeadersAdapter];

/**
 * Add an adapter, or replace an existing one with the same name. Lets the
 * private package and downstream consumers contribute quirks without editing
 * core. Registration order is contribution order, so a replacement keeps the
 * original's position, and a new adapter goes after the others but before
 * `metadataHeadersAdapter`, so a connection's own `metadata.headers` still win.
 */
export function registerConnectionAdapter(adapter: ConnectionAdapter): void {
  const existing = registry.findIndex((a) => a.name === adapter.name);
  if (existing >= 0) {
    registry[existing] = adapter;
    return;
  }
  const metadata = registry.findIndex((a) => a.name === metadataHeadersAdapter.name);
  if (metadata >= 0) registry.splice(metadata, 0, adapter);
  else registry.push(adapter);
}

/** The adapters currently registered, in contribution order. */
export function listConnectionAdapters(): readonly ConnectionAdapter[] {
  return [...registry];
}

/** Adapters applying to this connection, in contribution order. */
export function resolveConnectionAdapters(config: ConnectionConfig): ConnectionAdapter[] {
  return registry.filter((adapter) => {
    try {
      return adapter.matches(config);
    } catch {
      // A broken predicate must not take down executor construction.
      return false;
    }
  });
}

/**
 * Build the adapter context for one executor.
 *
 * `metadata.sessionId` pins the id on the connection itself; an explicit
 * `sessionId` argument (from a resuming caller) wins over both that and the
 * generated default.
 */
export function createAdapterContext(
  config: ConnectionConfig,
  sessionId?: string,
): AdapterContext {
  const pinned = config.metadata?.sessionId;
  return {
    sessionId: sessionId ?? (typeof pinned === 'string' && pinned ? pinned : randomUUID()),
  };
}

/** Merged default headers contributed by every matching adapter. */
export function collectAdapterHeaders(
  config: ConnectionConfig,
  context: AdapterContext,
  adapters: ConnectionAdapter[] = resolveConnectionAdapters(config),
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const adapter of adapters) {
    if (!adapter.headers) continue;
    Object.assign(headers, adapter.headers(config, context));
  }
  return headers;
}

/** Run the post-construction hook of every matching adapter. */
export function applyConnectionAdapters(
  executor: LLMExecutor,
  config: ConnectionConfig,
  context: AdapterContext,
  adapters: ConnectionAdapter[] = resolveConnectionAdapters(config),
): void {
  for (const adapter of adapters) {
    adapter.apply?.(executor, config, context);
  }
}
