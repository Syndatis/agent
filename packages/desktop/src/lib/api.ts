/**
 * HTTP + SSE client for the @syndatis-agent/server backend.
 *
 * Method names mirror the legacy window.electronAPI surface so React
 * components can port from electron-app with minimal edits — the call
 * sites should only need to swap the import.
 *
 * Server URL resolution:
 *   - In Tauri, calls `invoke('get_server_url')` to read the sidecar port
 *   - Outside Tauri (webapp/Android), falls back to `localStorage.serverUrl`
 *     or a build-time `VITE_SERVER_URL`
 *
 * Auth: the API key is kept in memory and added as `x-api-key` on the
 * initial `POST /api/sessions` login call; thereafter the express-session
 * cookie carries credentials. Browsers honour `credentials: 'include'`.
 */

// ---- types ----

// The server speaks the same connection/persona/mcp shapes as
// @syndatis-agent/core — reuse those so leaf components don't need to
// cross the structural/nominal boundary. (The core types are the source
// of truth; the electron-app did the same.)
import {
  ApiError,
  SyndatisClient as SharedSyndatisClient,
  type Project,
  type ProjectWithTasks,
  type RequestOptions,
  type RecentChatSummary,
  type Task,
  type WorkspaceScope,
} from '@syndatis-agent/api-client';
import type { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import type { TodoDerived, TodoElement } from '@syndatis-agent/core/services/todo/types';
import type { ConnectionConfig, ConnectionModalities } from '@syndatis-agent/core/types/connection';
import type { StateGraphConfig } from '@syndatis-agent/core/types/state-machine';
import type { AgentLogin, AgentStatusReport, ChatGoal, CodingSessionParams, DashboardData, DeliveryMode, GoalState, TaskPauseRecord, TaskStatusReport, WorkspaceActivity, WorkStatusFields, SessionAttachment, SessionEvent, SessionSnapshot  } from '@syndatis-agent/session-view';

import { resolveFetch, usesNativeFetch } from './native-fetch';
import { rememberServerUrl } from './server-address';
import { subscribeOverFetch } from './sse-fetch';

export type { ConnectionConfig, PersonaConfig, StateGraphConfig };
export type { TodoElement, TodoNote } from '@syndatis-agent/core/services/todo/types';
export type { Project, ProjectWithTasks, Task, WorkspaceScope };
export { ApiError } from '@syndatis-agent/api-client';

export type McpServerConfig = {
  name: string;
  /**
   * `stdio` (default) spawns `command`; `http` (Streamable HTTP) and `sse`
   * connect to `url`. `${VAR}` in `url` and `headers` expands from the
   * server's environment.
   */
  type?: 'stdio' | 'http' | 'sse' | 'streamable-http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  abilities?: Record<string, string[]>;
  capabilities?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};

/** A listed model; `reasoning` when the provider's listing says whether it reasons (Mistral). */
export type ModelId = { id: string; reasoning?: boolean };

export type {
  SessionEvent,
  SessionMessage,
  SessionSnapshot,
  SessionStatus,
  SessionType,
} from '@syndatis-agent/session-view';

// ---- server URL resolution ----

let cachedServerUrl: string | null = null;

function cacheServerUrl(url: string): string {
  cachedServerUrl = url;
  rememberServerUrl(url);
  return url;
}

async function resolveServerUrl(): Promise<string> {
  if (cachedServerUrl) return cachedServerUrl;

  // Tauri environment: ask the Rust shell where the sidecar lives.
  // On desktop this returns `http://127.0.0.1:<port>` pointing at the
  // spawned Node sidecar. On mobile (Android/iOS) there is no sidecar,
  // so the Rust side returns an empty string and we fall through to
  // the webapp branch below (localStorage → VITE_SERVER_URL → prompt).
  const tauriInternals = (globalThis as any).__TAURI_INTERNALS__;
  if (tauriInternals) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const url = await invoke<string>('get_server_url');
      if (url) return cacheServerUrl(url);
      // Empty string = mobile; fall through to webapp resolution below.
    } catch (err) {
      console.warn('[api] Tauri invoke(get_server_url) failed, falling back:', err);
    }
  }

  // Webapp / Android / dev override
  const stored =
    (typeof localStorage !== 'undefined' && localStorage.getItem('syndatis.serverUrl')) || '';
  const fromEnv = (import.meta as any).env?.VITE_SERVER_URL ?? '';
  return cacheServerUrl(stored || fromEnv || `${window.location.protocol}//${window.location.host}`);
}

export function setServerUrl(url: string): void {
  cacheServerUrl(url);
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('syndatis.serverUrl', url);
  }
}

/**
 * Is this runtime the Tauri shell at all (desktop OR mobile)? The IPC
 * bridge is present in both. Useful when callers want to know if
 * `invoke()` is available.
 */
export function isTauriRuntime(): boolean {
  return Boolean((globalThis as any).__TAURI_INTERNALS__);
}

/**
 * Is this runtime specifically the **desktop** Tauri shell? Only on
 * desktop can we assume a Node sidecar is up and reachable via
 * `get_server_url`, so only on desktop does FirstRunSetup auto-skip.
 * On Android/iOS the webview runs but the sidecar doesn't, so the app
 * needs the user to supply a remote server URL via FirstRunSetup.
 *
 * Detection: Tauri mobile populates `__TAURI_INTERNALS__.metadata` with
 * a `currentWindow.label` / platform hint, and the navigator user-agent
 * contains "Android" / "iPhone" / "iPad". Using UA here keeps us
 * independent of Tauri's internal shape — the API shape of
 * `__TAURI_INTERNALS__` is not a public contract.
 */
export function isTauriDesktop(): boolean {
  if (!isTauriRuntime()) return false;
  if (typeof navigator === 'undefined') return true;
  const ua = navigator.userAgent || '';
  if (/android/i.test(ua)) return false;
  if (/iphone|ipad|ipod/i.test(ua)) return false;
  return true;
}

/**
 * Has the user already configured a server URL via FirstRunSetup?
 * Separate from resolveServerUrl() which has a fallback chain — this one
 * only tells you whether an explicit choice exists.
 */
export function hasStoredServerUrl(): boolean {
  return typeof localStorage !== 'undefined' && !!localStorage.getItem('syndatis.serverUrl');
}

/**
 * In the Tauri desktop shell the Rust side mints a per-launch random
 * token, hands it to the Node sidecar via env var, and surfaces it
 * here via `invoke('get_api_key')`. The server treats that token as
 * a valid api key in POST /api/sessions, so the desktop app can boot
 * without seeding `api_keys.sqlite` or showing FirstRunSetup.
 *
 * Returns null when not in Tauri or when the IPC call fails.
 */
async function fetchSidecarApiKey(): Promise<string | null> {
  const tauriInternals = (globalThis as any).__TAURI_INTERNALS__;
  if (!tauriInternals) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const key = await invoke<string>('get_api_key');
    return key && key.length > 0 ? key : null;
  } catch (err) {
    console.warn('[api] invoke(get_api_key) failed:', err);
    return null;
  }
}

/**
 * Establish an authenticated session against the resolved server.
 * Tries the Tauri sidecar token first, then a stored key from
 * FirstRunSetup. Returns true if a session was created.
 */
/** Why the last `ensureLoggedIn` returned false, for the setup screen to show. */
let lastLoginError: string | null = null;
export function getLastLoginError(): string | null {
  return lastLoginError;
}

/**
 * Turn a failed request into a sentence the setup screen can show. A 401
 * is the key; anything else is the address, the network, or not a
 * Syndatis server at all.
 */
export function describeLoginFailure(err: unknown, base: string): string {
  if (err instanceof ApiError) {
    if (err.status === 401 || err.status === 400) return 'The server rejected this API key.';
    if (err.status === 0) return `Could not reach ${base}: ${String((err.body as { cause?: string } | undefined)?.cause ?? err.message)}`;
    return `${base} answered ${err.status}: ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Whether a Syndatis server answers at `base`, with the reason when not:
 * the unauthenticated health route, so a wrong address, a blocked
 * network, and a server that is not ours each read differently.
 */
export async function checkServer(base: string, timeoutMs = 5000): Promise<{ ok: true } | { ok: false; reason: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const violations = watchCspViolations();
  try {
    const doFetch = await resolveFetch();
    const res = await doFetch(`${base}/api/health`, { method: 'GET', signal: controller.signal });
    if (!res.ok) return { ok: false, reason: `${base} answered ${res.status} on /api/health; is this a Syndatis server?` };
    return { ok: true };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, reason: `Could not reach ${base}: timed out after ${timeoutMs / 1000} s` };
    }
    return { ok: false, reason: await explainFetchFailure(base, err, violations()) };
  } finally {
    clearTimeout(timer);
  }
}

interface CspViolation {
  blockedURI: string;
  violatedDirective: string;
}

/**
 * Start collecting content-security-policy violations; the returned
 * function hands back those seen so far and stops collecting.
 */
function watchCspViolations(): () => CspViolation[] {
  const seen: CspViolation[] = [];
  if (typeof document === 'undefined') return () => seen;
  const onViolation = (event: Event) => {
    const v = event as Event & Partial<CspViolation>;
    seen.push({ blockedURI: v.blockedURI ?? '', violatedDirective: v.violatedDirective ?? '' });
  };
  document.addEventListener('securitypolicyviolation', onViolation);
  return () => {
    document.removeEventListener('securitypolicyviolation', onViolation);
    return seen;
  };
}

/**
 * "Failed to fetch" is all the browser says, whatever the cause. Tell the
 * causes apart so the connect screen can name one: the app's own policy
 * blocked the request, the server answered but refused cross-origin
 * access, or nothing answered at all. The app's origin is included, since
 * it decides which of those can happen.
 */
export async function explainFetchFailure(base: string, err: unknown, violations: CspViolation[] = []): Promise<string> {
  const engine = typeof navigator !== 'undefined' ? (/Chrome\/[\d.]+/.exec(navigator.userAgent)?.[0] ?? 'unknown engine') : 'unknown engine';
  const origin = `${typeof window !== 'undefined' ? window.location.origin : 'unknown origin'} (${engine})`;
  const csp = violations.find((v) => v.blockedURI.startsWith(base) || v.violatedDirective.startsWith('connect-src'));
  if (csp) {
    return `The app's content security policy blocked the request to ${base} (${csp.violatedDirective}) from ${origin}. This build cannot reach that address; report this.`;
  }
  // An opaque (no-cors) request still fails on a network error but succeeds
  // when only the cross-origin headers are missing.
  try {
    const doFetch = await resolveFetch();
    await doFetch(`${base}/api/health`, { method: 'GET', mode: 'no-cors', cache: 'no-store' });
    return `${base} answered, but refused cross-origin access from ${origin} (missing CORS headers). Is this a Syndatis server?`;
  } catch {
    const detail = err instanceof Error ? err.message : String(err);
    return `Could not reach ${base} from ${origin}: ${detail}. The address is not listening, or the phone's network cannot reach it.`;
  }
}

export async function ensureLoggedIn(): Promise<boolean> {
  lastLoginError = null;
  let key: string | null = await fetchSidecarApiKey();
  if (!key && typeof localStorage !== 'undefined') {
    key = localStorage.getItem('syndatis.apiKey');
  }
  // Web dev fallback: `pnpm dev:web` bakes a shared dev token into the
  // vite build (VITE_SYNDATIS_API_KEY) and hands the server the same
  // value via SIDECAR_AUTH_TOKEN, so the browser-served bundle can
  // auto-authenticate on boot without a Tauri sidecar or a hand-entered
  // key. Never set in production web builds (leave the env var unset).
  if (!key) {
    const envKey = (import.meta as any).env?.DEV
      ? ((import.meta as any).env?.VITE_SYNDATIS_API_KEY ?? '')
      : '';
    if (typeof envKey === 'string' && envKey.length > 0) key = envKey;
  }
  if (!key) {
    lastLoginError = 'This server requires an API key.';
    return false;
  }
  try {
    setApiKey(key);
    await login(key);
    return true;
  } catch (err) {
    console.warn('[api] auto-login failed:', err);
    lastLoginError = describeLoginFailure(err, await resolveServerUrl());
    return false;
  }
}

/**
 * Quick liveness probe: can we reach `base/api/agents`? Used by
 * FirstRunSetup to decide whether same-origin serves a real Syndatis
 * backend before bothering the user. A 200/401 both count as "up" —
 * we're only checking connectivity, not auth.
 */
export async function probeServer(base?: string, timeoutMs = 2000): Promise<boolean> {
  const target =
    base ??
    (typeof window !== 'undefined'
      ? `${window.location.protocol}//${window.location.host}`
      : '');
  if (!target) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${target}/api/agents`, {
      method: 'GET',
      signal: controller.signal,
      credentials: 'include',
    });
    // 2xx or 401 both mean "server responded". 404 would only happen if
    // /api/agents were missing — treat as not-a-Syndatis-backend.
    return res.ok || res.status === 401;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ---- low-level fetch helper ----

export interface ServerHealth {
  status: string;
  bootId: string;
  pid: number;
  startedAt: string;
}

export function getServerHealth(signal?: AbortSignal): Promise<ServerHealth> {
  return request('/api/health', { signal, cache: 'no-store' });
}

export function getSessionCompletions(since?: string, signal?: AbortSignal): Promise<{
  generatedAt: string;
  completions: import('./completion-notifications').CompletionNotice[];
}> {
  return request('/api/session-completions' + (since ? '?since=' + encodeURIComponent(since) : ''), { signal });
}

export interface SelfImprovementRequest {
  mode: 'general' | 'targeted';
  goals?: string;
  connectionId: string;
  projectId: string;
  taskId: string;
  claude?: import('@syndatis-agent/session-view').ExecutionSettings;
  codex?: import('@syndatis-agent/session-view').ExecutionSettings;
}

export function getSelfImprovementInfo(): Promise<{ directory: string }> {
  return request('/api/self-improvement');
}

export function startSelfImprovement(input: SelfImprovementRequest): Promise<{ sessionId: string }> {
  return request('/api/self-improvement', { method: 'POST', body: JSON.stringify(input) });
}

export function restartServer(signal?: AbortSignal): Promise<{ bootId: string; scheduledAt: string; method: string }> {
  return request('/api/system/restart', { method: 'POST', signal, body: '{}' });
}

export async function waitForServerRestart(bootId: string, signal: AbortSignal, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const health = await getServerHealth(AbortSignal.any([signal, AbortSignal.timeout(3000)]));
      if (health.status === 'ok' && health.bootId && health.bootId !== bootId) return;
    } catch { signal.throwIfAborted(); }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('Restart timed out: no new server boot was observed. Check the server before retrying.');
}

let apiKey: string | null = null;

export function setApiKey(key: string): void {
  apiKey = key;
}

const sharedClient = new SharedSyndatisClient(transport);

async function request<T>(
  path: string,
  init: RequestInit = {},
  opts: RequestOptions = {},
): Promise<T> {
  return sharedClient.request<T>(path, init, opts);
}

async function transport(
  path: string,
  init: RequestInit = {},
  opts: RequestOptions = {},
): Promise<Response> {
  const send = async (): Promise<Response> => {
    const base = await resolveServerUrl();
    const headers = new Headers(init.headers ?? {});
    if (!(init.body instanceof FormData) && init.body != null && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    if (apiKey) headers.set('x-api-key', apiKey);
    if (opts.providerApiKey) headers.set('x-provider-api-key', opts.providerApiKey);
    try {
      const doFetch = await resolveFetch();
      return await doFetch(`${base}${path}`, {
        ...init,
        headers,
        credentials: 'include',
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new ApiError(`Failed to reach server at ${base}: ${detail}`, 0, { cause: detail });
    }
  };

  let res = await send();

  // One-shot auto-relogin on 401: the server may have restarted, which
  // wipes its in-memory express-session store and (in Tauri) mints a
  // fresh per-launch SIDECAR_AUTH_TOKEN. The desktop is still holding
  // the previous token in `apiKey`, so the very next protected POST
  // (Interrupt, delete, etc.) gets rejected with "Authentication
  // required." Re-fetch the current token via ensureLoggedIn (Tauri
  // invoke / localStorage) and retry once. Skip the retry on the
  // /api/sessions login itself to avoid infinite recursion.
  if (res.status === 401 && path !== '/api/sessions') {
    const reauthed = await ensureLoggedIn();
    if (reauthed) res = await send();
  }
  return res;
}

// ---- auth ----

export async function login(key: string): Promise<{ sessionId: string }> {
  setApiKey(key);
  return request('/api/sessions', { method: 'POST' });
}

// ---- connections ----

export async function getConnections(): Promise<ConnectionConfig[]> {
  const r = await request<{ connections: ConnectionConfig[] }>('/api/connections');
  return r.connections;
}
// ---- disk space ----

/** What a disk cleanup may remove (see core `services/disk-space.ts`). */
export type ReclaimKind = 'build-trees' | 'scratch-logs' | 'work-artifacts';

/** `~/.synagent/disk.json`: when a disk counts as low, and what its cleanup may remove. */
export interface DiskConfig {
  enabled: boolean;
  thresholdPercent: number;
  checkMinutes: number;
  paths: string[];
  workingDirectories: boolean;
  kinds: ReclaimKind[];
  minAgeMinutes: number;
  cooldownMinutes: number;
  connectionId?: string;
}

export interface DiskReading {
  device: string;
  mount: string;
  paths: string[];
  totalBytes: number;
  freeBytes: number;
  freePercent: number;
  low: boolean;
}

export interface DiskCleanupRecord {
  device: string;
  mount: string;
  trigger: 'auto' | 'manual';
  startedAt: string;
  sessionId?: string;
  error?: string;
  /** The run's session status; 'gone' once the server unloaded it, 'not started' when it never ran. */
  status: string;
}

export interface DiskStatus {
  enabled: boolean;
  checkedAt?: string;
  config: DiskConfig;
  disks: DiskReading[];
  cleanups: DiskCleanupRecord[];
  error?: string;
}

export async function getDiskStatus(): Promise<DiskStatus> {
  return request<DiskStatus>('/api/disk');
}

/** Save disk settings (only the ones given; `connectionId: null` = the default connection) and measure again. */
export async function saveDiskSettings(patch: Partial<Omit<DiskConfig, 'connectionId'>> & { connectionId?: string | null }): Promise<DiskStatus> {
  return request<DiskStatus>('/api/disk/config', { method: 'PUT', body: JSON.stringify(patch) });
}

/** Start a disk cleanup now, of `device` or of the fullest disk. */
export async function startDiskCleanup(device?: string): Promise<Omit<DiskCleanupRecord, 'status'>> {
  return request<Omit<DiskCleanupRecord, 'status'>>('/api/disk/cleanup', { method: 'POST', body: JSON.stringify(device ? { device } : {}) });
}

/** Activate or deactivate a connection (one out of credit, say) without deleting it. */
export async function setConnectionActive(id: string, active: boolean): Promise<ConnectionConfig> {
  const r = await request<{ connection: ConnectionConfig }>(`/api/connections/${encodeURIComponent(id)}/active`, {
    method: 'PUT',
    body: JSON.stringify({ active }),
  });
  return r.connection;
}
export async function getConnection(id: string): Promise<ConnectionConfig> {
  const r = await request<{ connection: ConnectionConfig }>(
    `/api/connections/${encodeURIComponent(id)}`,
  );
  return r.connection;
}
export async function saveConnection(config: ConnectionConfig): Promise<ConnectionConfig> {
  const r = await request<{ connection: ConnectionConfig }>('/api/connections', {
    method: 'POST',
    body: JSON.stringify(config),
  });
  return r.connection;
}
export async function updateConnection(
  id: string,
  updates: Partial<ConnectionConfig>,
): Promise<ConnectionConfig> {
  const r = await request<{ connection: ConnectionConfig }>(
    `/api/connections/${encodeURIComponent(id)}`,
    { method: 'PUT', body: JSON.stringify(updates) },
  );
  return r.connection;
}
export async function deleteConnection(id: string): Promise<void> {
  await request(`/api/connections/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
export async function duplicateConnection(
  id: string,
  newName?: string,
): Promise<ConnectionConfig> {
  const r = await request<{ connection: ConnectionConfig }>(
    `/api/connections/${encodeURIComponent(id)}/duplicate`,
    { method: 'POST', body: JSON.stringify({ newName }) },
  );
  return r.connection;
}
export async function testConnection(
  config: ConnectionConfig,
): Promise<{ success: boolean; error?: string; response?: string; modalities?: ConnectionModalities }> {
  return request('/api/connections/test', {
    method: 'POST',
    body: JSON.stringify(config),
  });
}
// ---- CLI connections (Claude Code, Codex): sign-in state, plan usage, login ----

/** Whether a CLI connection is signed in, and its plan usage when `usage` is asked for. */
export async function getAgentStatus(id: string, opts: { usage?: boolean } = {}): Promise<AgentStatusReport> {
  return request<AgentStatusReport>(`/api/connections/${encodeURIComponent(id)}/agent${opts.usage ? '?usage=1' : ''}`);
}
/** Start signing the CLI in. Poll the login with {@link getAgentLogin} until it leaves `waiting`. */
export async function startAgentLogin(id: string): Promise<AgentLogin> {
  const r = await request<{ login: AgentLogin }>(`/api/connections/${encodeURIComponent(id)}/agent/login`, { method: 'POST', body: '{}' });
  return r.login;
}
export async function getAgentLogin(id: string, loginId: string): Promise<AgentLogin> {
  const r = await request<{ login: AgentLogin }>(`/api/connections/${encodeURIComponent(id)}/agent/login/${encodeURIComponent(loginId)}`);
  return r.login;
}
export async function cancelAgentLogin(id: string, loginId: string): Promise<AgentLogin> {
  const r = await request<{ login: AgentLogin }>(`/api/connections/${encodeURIComponent(id)}/agent/login/${encodeURIComponent(loginId)}`, { method: 'DELETE' });
  return r.login;
}
/** The connection id starred as the server default (null if none). */
export async function getDefaultConnectionId(): Promise<string | null> {
  const r = await request<{ id: string | null }>('/api/connections/default');
  return r.id;
}
/** Star a connection as the server default, or pass null to clear it. */
export async function setDefaultConnectionId(id: string | null): Promise<string | null> {
  const r = await request<{ id: string | null }>('/api/connections/default', {
    method: 'PUT',
    body: JSON.stringify({ id }),
  });
  return r.id;
}
/**
 * The default native connection: what workflows, personas and one-shot
 * requests (titles, progress updates, status reports) run on. `id` is the one
 * chosen (null if none); `effectiveId` is the one used, and `source` says why.
 */
export interface NativeDefault {
  id: string | null;
  effectiveId: string | null;
  source: 'native' | 'starred' | 'environment' | 'first-active' | 'none';
}
export async function getDefaultNativeConnection(): Promise<NativeDefault> {
  return request<NativeDefault>('/api/connections/default-native');
}
/** Choose a text connection as the native default, or pass null to clear it. */
export async function setDefaultNativeConnectionId(id: string | null): Promise<NativeDefault> {
  return request<NativeDefault>('/api/connections/default-native', {
    method: 'PUT',
    body: JSON.stringify({ id }),
  });
}
export async function exportConnection(id: string): Promise<string> {
  const r = await request<{ json: string }>(`/api/connections/${encodeURIComponent(id)}/export`);
  return r.json;
}
export async function importConnection(json: string): Promise<ConnectionConfig> {
  const r = await request<{ connection: ConnectionConfig }>('/api/connections/import', {
    method: 'POST',
    body: JSON.stringify({ json }),
  });
  return r.connection;
}

// ---- personas ----

export async function getPersonas(): Promise<PersonaConfig[]> {
  const r = await request<{ personas: PersonaConfig[] }>('/api/personas');
  return r.personas;
}
export async function getPersona(id: string): Promise<PersonaConfig> {
  const r = await request<{ persona: PersonaConfig }>(`/api/personas/${encodeURIComponent(id)}`);
  return r.persona;
}
export async function getPersonaPrompt(id: string): Promise<string> {
  const r = await request<{ prompt: string }>(
    `/api/personas/${encodeURIComponent(id)}/prompt`,
  );
  return r.prompt;
}
export async function savePersona(config: PersonaConfig): Promise<PersonaConfig> {
  const r = await request<{ persona: PersonaConfig }>('/api/personas', {
    method: 'POST',
    body: JSON.stringify(config),
  });
  return r.persona;
}
export async function updatePersona(
  id: string,
  updates: Partial<PersonaConfig>,
): Promise<PersonaConfig> {
  const r = await request<{ persona: PersonaConfig }>(
    `/api/personas/${encodeURIComponent(id)}`,
    { method: 'PUT', body: JSON.stringify(updates) },
  );
  return r.persona;
}
export async function deletePersona(id: string): Promise<void> {
  await request(`/api/personas/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
export async function duplicatePersona(id: string, newName?: string): Promise<PersonaConfig> {
  const r = await request<{ persona: PersonaConfig }>(
    `/api/personas/${encodeURIComponent(id)}/duplicate`,
    { method: 'POST', body: JSON.stringify({ newName }) },
  );
  return r.persona;
}
export async function exportPersona(id: string): Promise<string> {
  const r = await request<{ json: string }>(`/api/personas/${encodeURIComponent(id)}/export`);
  return r.json;
}
export async function importPersona(json: string): Promise<PersonaConfig> {
  const r = await request<{ persona: PersonaConfig }>('/api/personas/import', {
    method: 'POST',
    body: JSON.stringify({ json }),
  });
  return r.persona;
}
export async function getPersonasUsingConnection(connectionId: string): Promise<string[]> {
  const r = await request<{ personaIds: string[] }>(
    `/api/personas?usingConnection=${encodeURIComponent(connectionId)}`,
  );
  return r.personaIds;
}

// ---- MCP servers ----

export async function getMcpServers(): Promise<McpServerConfig[]> {
  const r = await request<{ servers: McpServerConfig[] }>('/api/mcp-servers');
  return r.servers;
}
export async function getMcpServer(name: string): Promise<McpServerConfig> {
  const r = await request<{ server: McpServerConfig }>(
    `/api/mcp-servers/${encodeURIComponent(name)}`,
  );
  return r.server;
}
export async function saveMcpServer(config: McpServerConfig): Promise<McpServerConfig> {
  const r = await request<{ server: McpServerConfig }>('/api/mcp-servers', {
    method: 'POST',
    body: JSON.stringify(config),
  });
  return r.server;
}
export async function updateMcpServer(
  name: string,
  updates: Partial<McpServerConfig>,
): Promise<McpServerConfig> {
  const r = await request<{ server: McpServerConfig }>(
    `/api/mcp-servers/${encodeURIComponent(name)}`,
    { method: 'PUT', body: JSON.stringify(updates) },
  );
  return r.server;
}
export async function deleteMcpServer(name: string): Promise<void> {
  await request(`/api/mcp-servers/${encodeURIComponent(name)}`, { method: 'DELETE' });
}
export async function duplicateMcpServer(
  name: string,
  newName?: string,
): Promise<McpServerConfig> {
  const r = await request<{ server: McpServerConfig }>(
    `/api/mcp-servers/${encodeURIComponent(name)}/duplicate`,
    { method: 'POST', body: JSON.stringify({ newName }) },
  );
  return r.server;
}
/** A 502 with the server's reason when the connection fails; see mcpServersRoutes. */
export async function testMcpServer(
  config: McpServerConfig,
): Promise<{ ok: boolean; toolCount?: number; transport?: 'stdio' | 'http' | 'sse' }> {
  return request('/api/mcp-servers/test', { method: 'POST', body: JSON.stringify(config) });
}

// ---- models ----

export async function fetchModels(
  provider:
    | 'openai'
    | 'anthropic'
    | 'mistral'
    | 'gemini'
    | 'lmstudio'
    | 'ollama'
    | 'openai-compatible',
  opts: { providerApiKey?: string; baseUrl?: string } = {},
): Promise<ModelId[]> {
  const qs = opts.baseUrl ? `?baseUrl=${encodeURIComponent(opts.baseUrl)}` : '';
  const r = await request<{ models: ModelId[] }>(
    `/api/models/${provider}${qs}`,
    { method: 'GET' },
    { providerApiKey: opts.providerApiKey },
  );
  return r.models;
}

// ---- prompt / state-machine generators ----

export async function generateSystemPrompt(
  query: string,
  connectionId: string,
  mcpServers?: string[],
): Promise<string> {
  const r = await request<{ prompt: string }>('/api/prompts/generate', {
    method: 'POST',
    body: JSON.stringify({ query, connectionId, mcpServers }),
  });
  return r.prompt;
}
// ---- workflow registry ----

export interface WorkflowRegistryEntry {
  id: string;
  config: StateGraphConfig;
}

export async function listWorkflows(): Promise<WorkflowRegistryEntry[]> {
  const r = await request<{ workflows: WorkflowRegistryEntry[] }>('/api/workflows');
  return r.workflows;
}

export async function getWorkflow(id: string): Promise<WorkflowRegistryEntry> {
  return request(`/api/workflows/${encodeURIComponent(id)}`);
}

export async function saveWorkflow(
  id: string | null,
  config: StateGraphConfig,
): Promise<WorkflowRegistryEntry> {
  const path = id ? `/api/workflows/${encodeURIComponent(id)}` : '/api/workflows';
  const method = id ? 'PUT' : 'POST';
  return request(path, { method, body: JSON.stringify({ id, config }) });
}

export async function deleteWorkflow(id: string): Promise<void> {
  await request(`/api/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function duplicateWorkflow(id: string, newName?: string): Promise<WorkflowRegistryEntry> {
  return request(`/api/workflows/${encodeURIComponent(id)}/duplicate`, {
    method: 'POST',
    body: JSON.stringify({ newName }),
  });
}

export async function exportWorkflow(id: string): Promise<string> {
  const r = await request<{ json: string }>(`/api/workflows/${encodeURIComponent(id)}/export`);
  return r.json;
}

export async function importWorkflow(json: string): Promise<WorkflowRegistryEntry> {
  return request('/api/workflows/import', {
    method: 'POST',
    body: JSON.stringify({ json }),
  });
}

// ---- workflow editor (LLM-driven) ----

export interface WorkflowEditorMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  timestamp: string;
}

export interface WorkflowEditorSnapshot {
  id: string;
  status: 'idle' | 'running' | 'error';
  createdAt: string;
  updatedAt: string;
  draft: StateGraphConfig;
  baseWorkflowId?: string;
  connectionId: string;
  messages: WorkflowEditorMessage[];
  validation: { isValid: boolean; issues: string[] };
}

export async function createWorkflowEditor(params: {
  connectionId: string;
  baseWorkflowId?: string;
  draftName?: string;
}): Promise<{ id: string; snapshot: WorkflowEditorSnapshot }> {
  return request('/api/workflow-editor', {
    method: 'POST',
    body: JSON.stringify(params),
  });
}

export async function sendWorkflowEditorMessage(id: string, content: string): Promise<void> {
  await request(`/api/workflow-editor/${encodeURIComponent(id)}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content }),
  });
}

export async function applyWorkflowEdit(
  id: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ success: boolean; config: StateGraphConfig; message?: string; error?: string; validation: { isValid: boolean; issues: string[] } }> {
  return request(`/api/workflow-editor/${encodeURIComponent(id)}/edits`, {
    method: 'POST',
    body: JSON.stringify({ tool, args }),
  });
}

export async function setWorkflowEditorDraft(
  id: string,
  config: StateGraphConfig,
): Promise<{ snapshot: WorkflowEditorSnapshot }> {
  return request(`/api/workflow-editor/${encodeURIComponent(id)}/draft`, {
    method: 'POST',
    body: JSON.stringify({ config }),
  });
}

export async function saveWorkflowEditor(
  id: string,
  workflowId?: string,
): Promise<{ id: string; path: string; snapshot: WorkflowEditorSnapshot }> {
  return request(`/api/workflow-editor/${encodeURIComponent(id)}/save`, {
    method: 'POST',
    body: JSON.stringify({ id: workflowId }),
  });
}

export async function testRunWorkflowEditor(
  id: string,
  payload: { params?: Record<string, unknown>; title?: string; connectionId?: string; model?: string; effort?: string },
): Promise<{ sessionId: string }> {
  return request(`/api/workflow-editor/${encodeURIComponent(id)}/test-run`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function deleteWorkflowEditor(id: string): Promise<void> {
  await request(`/api/workflow-editor/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function subscribeWorkflowEditor(
  id: string,
  onEvent: (event: SessionEvent) => void,
  onError?: (err: Event) => void,
): Promise<() => void> {
  return subscribeEventStream(
    `/api/workflow-editor/${encodeURIComponent(id)}/stream`,
    onEvent,
    onError,
  );
}

// ---- agent sessions (unified chat/workflow) ----

/** One workflow attached to a chat as an inline tool (mirrors server type). */
export interface ChatWorkflowToolSpec {
  workflowId: string;
  pinnedParams?: Record<string, unknown>;
}

export type CreateSessionParams =
  | ({ type: 'coding' } & CodingSessionParams)
  | {
      type: 'chat';
      coordinator?: boolean;
      connectionId?: string;
      model?: string;
      effort?: string;
      /** Persona this chat runs as; delegation policy is resolved server-side. */
      personaId?: string;
      /**
       * Let this chat spawn any configured persona (orchestrator included).
       * Subagent access is fail-closed by default; a persona-less scoped/general
       * chat that is meant to orchestrate must opt in here.
       */
      allowAllSubagents?: boolean;
      systemPrompt?: string;
      title?: string;
      mcpServers?: string[];
      nativePlugins?: string[];
      /** Absolute project directory this chat operates within. */
      projectDirectory?: string;
      /**
       * The body of work this chat is filed under, and the knowledge scope of
       * every tool call in it. A DIRECTORY IS NOT A PROJECT: `projectDirectory`
       * says where the work happens, these say what it belongs to. Omitted or
       * unknown ids resolve server-side to General / Default.
       */
      projectId?: string;
      taskId?: string;
      /** Workflows to expose to the chat as inline tools. */
      workflows?: ChatWorkflowToolSpec[];
    }
  | {
      type: 'workflow';
      workflowId?: string;
      workflowPath?: string;
      params?: Record<string, unknown>;
      title?: string;
      /** See the chat variant — same grouping, same server-side defaulting. */
      projectId?: string;
      taskId?: string;
      /** See server CreateWorkflowSessionParams — runtime-only flag. */
      connectionId?: string;
      model?: string;
      effort?: string;
      descriptiveMode?: boolean;
      /** Opt-in: append the full run transcript to ~/.synagent/logs/<executionId>/transcript.jsonl. */
      logToFile?: boolean;
      /** Iterative workflow: drive it from the chat composer, one message per iteration. */
      iterative?: boolean;
    };

export interface NativePluginManifest {
  name: string;
  version?: string;
  description?: string;
  abilities: string[];
  tools: Array<{ name: string; description?: string }>;
}

export async function getNativePlugins(): Promise<NativePluginManifest[]> {
  const r = await request<{ plugins: NativePluginManifest[] }>('/api/plugins');
  return r.plugins;
}

export async function createAgentSession(params: CreateSessionParams): Promise<string> {
  const r = await request<{ sessionId: string }>('/api/agent-sessions', {
    method: 'POST',
    body: JSON.stringify(params),
  });
  return r.sessionId;
}

export async function getExecutorModels(executor: import('@syndatis-agent/session-view').TaskExecutor, connectionId?: string): Promise<import('@syndatis-agent/session-view').ExecutorModelCatalog> {
  const query = connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : '';
  return request(`/api/executors/${executor}/models${query}`);
}

export async function getAgentSession(id: string): Promise<SessionSnapshot> {
  const r = await request<{ session: SessionSnapshot }>(
    `/api/agent-sessions/${encodeURIComponent(id)}`,
  );
  return r.session;
}

/**
 * `delivery` says how a busy chat takes the message: `queue` (a turn of its
 * own once it comes to rest) or `steer` (into the running turn). An idle
 * session ignores it and starts a turn.
 */
export async function sendSessionMessage(
  id: string,
  content: string,
  attachments?: SessionAttachment[],
  options?: Record<string, unknown>,
  delivery?: DeliveryMode,
): Promise<void> {
  await request(`/api/agent-sessions/${encodeURIComponent(id)}/messages`, {
    method: 'POST',
    // `attachments` rides the body only when there are any: the server
    // validates the array (10 files, 8MB each, 20MB total) and rejects a
    // violation with a 400, so an empty array would be pure noise.
    body: JSON.stringify({
      content,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      options,
      ...(delivery ? { delivery } : {}),
    }),
  });
}

/** A reflection chat opened on a session, as `GET /:id/reflections` lists it. */
export interface ReflectionSummary {
  id: string;
  title: string;
  status: string;
  updatedAt: string;
  createdAt: string;
}

/**
 * Open a reflection chat on a session: a chat that reads its status and whole
 * history and can nudge it while it runs. Returns the new chat's id.
 */
export async function reflectOnSession(
  id: string,
  params: { connectionId?: string; model?: string; effort?: string; title?: string } = {},
): Promise<string> {
  const r = await request<{ sessionId: string }>(`/api/agent-sessions/${encodeURIComponent(id)}/reflect`, {
    method: 'POST',
    body: JSON.stringify(params),
  });
  return r.sessionId;
}

/** The reflection chats opened on a session, newest first. */
export async function listReflections(id: string): Promise<ReflectionSummary[]> {
  const r = await request<{ reflections: ReflectionSummary[] }>(`/api/agent-sessions/${encodeURIComponent(id)}/reflections`);
  return r.reflections;
}

/** Take back a message a busy chat still holds; 404 once it was delivered or cannot be taken back. */
export async function cancelQueuedMessage(id: string, queueId: string): Promise<void> {
  await request(`/api/agent-sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(queueId)}`, {
    method: 'DELETE',
  });
}

export async function provideSessionInput(
  id: string,
  option: string,
  params?: Record<string, unknown>,
): Promise<void> {
  await request(`/api/agent-sessions/${encodeURIComponent(id)}/input`, {
    method: 'POST',
    body: JSON.stringify({ option, params }),
  });
}

/** Trigger an on-demand context compaction on a chat session. */
export async function compactSession(id: string): Promise<{ ok: boolean; message: string }> {
  return request<{ ok: boolean; message: string }>(
    `/api/agent-sessions/${encodeURIComponent(id)}/compact`,
    { method: 'POST' },
  );
}

/**
 * Move a chat to another connection (and model). A running chat's turn is
 * stopped and it carries on on the new connection, given `note`.
 *
 * Without a `connectionId` only the model and effort change, on the
 * connection the chat already has. That is the one change a chat on a CLI
 * connection (Claude Code, Codex) takes: it applies from its next turn.
 */
export async function switchSessionConnection(
  id: string,
  connectionId: string | undefined,
  options: { model?: string | null; effort?: string | null; note?: string } = {},
): Promise<{ ok: true; connectionId?: string; model?: string; effort?: string; continued: boolean }> {
  return request(`/api/agent-sessions/${encodeURIComponent(id)}/connection`, {
    method: 'PATCH',
    body: JSON.stringify({
      ...(connectionId ? { connectionId } : {}),
      // null is sent: it puts the model or the effort back to its default. A key left out is unchanged.
      ...(options.model || options.model === null ? { model: options.model } : {}),
      ...(options.effort || options.effort === null ? { effort: options.effort } : {}),
      ...(options.note ? { note: options.note } : {}),
    }),
  });
}

export async function interruptSession(id: string, reason?: string): Promise<void> {
  await request(`/api/agent-sessions/${encodeURIComponent(id)}/interrupt`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

export async function deleteAgentSession(id: string): Promise<void> {
  await request(`/api/agent-sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/**
 * Subscribe to a session's SSE event stream. Returns an unsubscribe
 * function that closes the EventSource.
 *
 * EventSource cannot attach custom headers, so the client first obtains a
 * short-lived ticket scoped to this exact stream path. The long-lived API key
 * never appears in the URL or in reverse-proxy access logs.
 */
export async function subscribeSession(
  id: string,
  onEvent: (event: SessionEvent) => void,
  onError?: (err: Event) => void,
  /**
   * `window`: a fresh open replays only the last `window` user turns, at most
   * `windowEvents` events, after a `replay_window` event naming where it
   * starts; `getEarlierEvents` reads what came before. A reconnect is never
   * windowed.
   */
  options: { outline?: boolean; window?: number; windowEvents?: number } = {},
): Promise<() => void> {
  return subscribeEventStream(
    `/api/agent-sessions/${encodeURIComponent(id)}/stream`,
    onEvent,
    onError,
    {
      ...(options.outline ? { outline: '1' } : {}),
      ...(options.window ? { window: String(options.window) } : {}),
      ...(options.window && options.windowEvents ? { windowEvents: String(options.windowEvents) } : {}),
    },
  );
}

/**
 * A collapsed subagent run's events, for its box: the newest few thousand
 * (`omitted` counts the earlier ones), long results cut as in the outline.
 */
export async function getRunEvents(
  sessionId: string,
  runId: string,
  fromSeq: number,
  toSeq: number,
): Promise<{ events: Array<{ seq: number; event: SessionEvent }>; omitted: number }> {
  const params = new URLSearchParams({ from: String(fromSeq), to: String(toSeq) });
  return request(`/api/agent-sessions/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}/events?${params.toString()}`);
}

/**
 * What came before a windowed replay (`subscribeSession(..., { window })`):
 * the `turns` user turns before `before`, as an outline, oldest first, at
 * most `events` of them; `more` says whether anything is stored before
 * `fromSeq`.
 */
export async function getEarlierEvents(
  sessionId: string,
  before: number,
  turns: number,
  events?: number,
): Promise<{ events: Array<{ seq: number; event: SessionEvent }>; fromSeq: number; more: boolean }> {
  const params = new URLSearchParams({ before: String(before), turns: String(turns) });
  if (events !== undefined) params.set('events', String(events));
  return request(`/api/agent-sessions/${encodeURIComponent(sessionId)}/earlier?${params.toString()}`);
}

/** One event whole: a tool result or argument the outline cut short. */
export async function getSessionEvent(sessionId: string, seq: number): Promise<{ seq: number; event: SessionEvent }> {
  return request(`/api/agent-sessions/${encodeURIComponent(sessionId)}/events/${seq}`);
}

async function subscribeEventStream(
  streamPath: string,
  onEvent: (event: SessionEvent) => void,
  onError?: (err: Event) => void,
  /** A list value is sent as a repeated parameter. */
  query: Record<string, string | string[]> = {},
  /** Called each time a connection is established, the first one included. */
  onOpen?: () => void,
): Promise<() => void> {
  const base = await resolveServerUrl();
  const queryParams = (): URLSearchParams => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      for (const item of Array.isArray(value) ? value : [value]) params.append(key, item);
    }
    return params;
  };
  const extra = queryParams().toString();

  // Through Rust there is no EventSource, and no need for a ticket: the
  // streaming fetch carries the key as a header like every other request.
  if (usesNativeFetch()) {
    const fetchImpl = await resolveFetch();
    return subscribeOverFetch(
      `${base}${streamPath}${extra ? `?${extra}` : ''}`,
      { fetchImpl, headers: apiKey ? { 'x-api-key': apiKey } : {}, onOpen },
      (msg) => {
        try {
          const parsed = JSON.parse(msg.data) as SessionEvent;
          if (parsed.seq === undefined && /^\d+$/.test(msg.id)) parsed.seq = Number(msg.id);
          onEvent(parsed);
        } catch (err) {
          console.warn('[api] Failed to parse SSE payload:', err, msg.data);
        }
      },
      (err) => onError?.(err instanceof Event ? err : new Event('error')),
    );
  }

  let stopped = false;
  let current: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let lastEventId = '';

  const scheduleReconnect = () => {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect().catch((err) => {
        console.warn('[api] Failed to renew SSE stream ticket:', err);
        scheduleReconnect();
      });
    }, 1000);
  };

  const connect = async (): Promise<void> => {
    const { ticket } = await request<{ ticket: string; expiresAt: string }>(
      '/api/stream-tickets',
      { method: 'POST', body: JSON.stringify({ path: streamPath }) },
    );
    if (stopped) return;
    const params = queryParams();
    params.set('stream_ticket', ticket);
    if (lastEventId) params.set('last_event_id', lastEventId);
    const es = new EventSource(`${base}${streamPath}?${params.toString()}`, {
      withCredentials: true,
    });
    current = es;
    es.onopen = () => {
      if (!stopped && current === es) onOpen?.();
    };
    es.onmessage = (event) => {
      if (event.lastEventId) lastEventId = event.lastEventId;
      try {
        const parsed = JSON.parse(event.data) as SessionEvent;
        if (parsed.seq === undefined && /^\d+$/.test(event.lastEventId)) {
          parsed.seq = Number(event.lastEventId);
        }
        onEvent(parsed);
      } catch (err) {
        console.warn('[api] Failed to parse SSE payload:', err, event.data);
      }
    };
    es.onerror = (event) => {
      if (stopped || current !== es) return;
      onError?.(event);
      es.close();
      current = null;
      scheduleReconnect();
    };
  };

  await connect();
  return () => {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    current?.close();
    current = null;
  };
}

// ---- TODO lists (read-only) ----

/** A TODO element's status. */
export type TodoStatus = TodoElement['status'];

/** What the server derives for an element; only the flags that are set are sent. */
export type TodoFlags = Partial<TodoDerived>;

/** Which list of a session: the one it works in, its task's, or its project's. */
export type TodoScopeKind = 'session' | 'task' | 'project';

/**
 * One of the lists a session can look at, as the server names it: the
 * address, the task's or project's name, and the list's revision and counts
 * when the answer was made. The client never builds an address.
 */
export interface TodoScopeEntry {
  scope: TodoScopeKind;
  list: string;
  name?: string;
  rev: number;
  open: number;
  total: number;
}

/**
 * The task list a working directory kept before the TODO (`.synagent/tasks.json`),
 * frozen where it was: its absolute path, and how many entries it holds when
 * the server could count them. Nothing is imported from it.
 */
export interface TodoLegacyTasks {
  path: string;
  entries?: number;
}

/**
 * One TODO list as the server read it: its elements (each with all its
 * notes), what is derived from them, and the revision it was read at.
 * `focus` is the assignment element of a delegate's session, whose list is
 * its caller's. `derived[id].blockers` are element ids of the same list.
 * `scopes` comes with a session's own list only (`getTodoSnapshot`): the
 * lists that session can look at, its own first. So does `legacyTasks`, and
 * only while that file exists in the session's working directory.
 */
export interface TodoSnapshot {
  list: string;
  scope: TodoScopeKind;
  ownerId: string;
  rev: number;
  counts: { total: number; open: number; finished: number; blocked: number };
  elements: TodoElement[];
  derived: Record<string, TodoFlags>;
  focus?: string;
  scopes?: TodoScopeEntry[];
  legacyTasks?: TodoLegacyTasks;
}

/** A list moved on: its address and the revision it reached. Nothing else is sent. */
export interface TodoInvalidation {
  list: string;
  rev: number;
}

/**
 * The list a session works in. The server resolves it (a delegate's is its
 * caller's), so the client never builds a list address: it reads `list` from
 * here and hands that to `subscribeTodoList`.
 */
export async function getTodoSnapshot(sessionId: string): Promise<TodoSnapshot> {
  return request(`/api/todos?sessionId=${encodeURIComponent(sessionId)}`);
}

/** One list by the address the server named for it (a task's or a project's list, from `scopes`). */
export async function getTodoListSnapshot(list: string): Promise<TodoSnapshot> {
  return request(`/api/todos/list?list=${encodeURIComponent(list)}`);
}

/**
 * Invalidations for one list or several, by the addresses a snapshot named,
 * on one connection. Every connection opens with each list's current
 * revision; nothing is replayed, so `onOpen` (each connection, the first
 * included) is the moment to load a fresh snapshot. The server ends the
 * connection when a followed list is removed; the reconnect loads again.
 */
export async function subscribeTodoList(
  list: string | string[],
  onChange: (change: TodoInvalidation) => void,
  handlers: { onOpen?: () => void; onError?: (err: Event) => void } = {},
): Promise<() => void> {
  return subscribeEventStream(
    '/api/todos/stream',
    (frame) => {
      const change = frame as unknown as Partial<TodoInvalidation>;
      if (typeof change.list === 'string' && typeof change.rev === 'number') onChange({ list: change.list, rev: change.rev });
    },
    handlers.onError,
    { list },
    handlers.onOpen,
  );
}

// ---- project files (directory picker + project folder view) ----

export interface ProjectFileEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size?: number;
}

export interface ProjectListResult {
  path: string;
  parent: string;
  entries: ProjectFileEntry[];
}

export type ProjectReadResult =
  | { kind: 'text'; content: string; language: string }
  | { kind: 'image'; mime: string; dataUrl: string }
  | { kind: 'unsupported'; reason: 'binary' | 'too-large'; size: number };

/** List a directory. Omit `path` to list the user's home directory. */
export async function listProjectFiles(path?: string, sessionId?: string): Promise<ProjectListResult> {
  const params = new URLSearchParams();
  if (path) params.set('path', path);
  if (sessionId) params.set('sessionId', sessionId);
  const qs = params.size > 0 ? `?${params.toString()}` : '';
  return request<ProjectListResult>(`/api/project-files/list${qs}`);
}

/**
 * Read a single file inside a chat session's server-owned project root.
 */
export async function readProjectFile(path: string, sessionId: string): Promise<ProjectReadResult> {
  const params = new URLSearchParams({ path, sessionId });
  return request<ProjectReadResult>(`/api/project-files/read?${params.toString()}`);
}

/**
 * A project file's own bytes as an object URL, for a sandboxed iframe (HTML)
 * or the browser's PDF viewer. Fetched with this client's credentials, so it
 * works where a cookie does not travel (Tauri, Android). The caller revokes it.
 */
export async function projectFileObjectUrl(path: string, sessionId: string, kind: 'html' | 'pdf'): Promise<string> {
  const params = new URLSearchParams({ path, sessionId });
  const res = await transport(`/api/project-files/raw?${params.toString()}`);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let message = text;
    try { message = (JSON.parse(text) as { error?: string }).error ?? text; } catch { /* plain text */ }
    throw new ApiError(message || `HTTP ${res.status}`, res.status);
  }
  const type = res.headers.get('content-type')?.split(';', 1)[0];
  const allowed = kind === 'pdf' ? type === 'application/pdf' : type === 'text/html' || type === 'application/xhtml+xml';
  if (!allowed) throw new Error(`File content type does not match the ${kind.toUpperCase()} preview.`);
  return URL.createObjectURL(await res.blob());
}

// ---- deliverables (files runs publish for the user) ----

/** Folder of a working directory that holds its deliverables (core `DELIVERABLES_DIR`). */
export const DELIVERABLES_DIR = '.synagent/deliverables';

export interface DeliverableEntry {
  /** Path inside the deliverables folder, `/`-separated. */
  path: string;
  size: number;
  modified: string;
  /** Server path of its link; the link itself needs no credential. */
  href: string;
  url: string;
}

export interface DeliverablesList {
  folder: string;
  folderHref: string;
  folderUrl: string;
  entries: DeliverableEntry[];
  truncated?: boolean;
}

/** What a session's deliverables folder holds, newest first. */
export async function listDeliverables(sessionId: string): Promise<DeliverablesList> {
  return request<DeliverablesList>(`/api/deliverables?${new URLSearchParams({ sessionId }).toString()}`);
}

/** The link of a file in a session's deliverables folder, or null when it is not one. */
export async function getDeliverableLink(sessionId: string, path: string): Promise<{ href: string; url: string } | null> {
  try {
    return await request<{ href: string; url: string }>(
      `/api/deliverables/link?${new URLSearchParams({ sessionId, path }).toString()}`,
    );
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export interface RecentDeliverable extends DeliverableEntry {
  /** A folder at the top of a deliverables folder (an HTML page with its assets), linked as a whole. */
  isDir: boolean;
  /** The working directory whose folder holds it, and the project and session it is filed under. */
  directory: string;
  projectId: string;
  sessionId: string;
}

export interface RecentDeliverables {
  folders: Array<{ directory: string; projectId: string; sessionId: string; count: number; folderHref: string; folderUrl: string }>;
  entries: RecentDeliverable[];
  truncated?: boolean;
  total?: number;
}

/** What the deliverables folders of every directory a project's chats ran in hold (all projects without one), newest first. */
export async function listRecentDeliverables(options: { projectId?: string; limit?: number } = {}): Promise<RecentDeliverables> {
  const params = new URLSearchParams();
  if (options.projectId) params.set('projectId', options.projectId);
  if (options.limit) params.set('limit', String(options.limit));
  const query = params.toString();
  return request<RecentDeliverables>(`/api/deliverables/recent${query ? `?${query}` : ''}`);
}

/** A deliverable's link on the server this client talks to (an href is origin-free). */
export async function deliverableUrl(href: string): Promise<string> {
  return `${await resolveServerUrl()}${href}`;
}

// ---- artifacts (folders runs keep up to date for the user) ----

export type ArtifactScope = 'task' | 'project' | 'global';

export interface ArtifactSummary {
  /** `global:<slug>`, `project:<projectId>:<slug>` or `task:<projectId>:<taskSlug>:<slug>`. */
  id: string;
  name: string;
  scope: ArtifactScope;
  projectId?: string;
  taskId?: string;
  description?: string;
  /** The file it opens with (a page, or a script run in a generated page). */
  entry?: string;
  createdAt: string;
  updatedAt: string;
  fileCount: number;
  size: number;
  /** Its newest change: a file's, or the record's. */
  modified: string;
  /** Where it is kept on the server's disk. */
  path: string;
  /** Server path of its display link; the link itself needs no credential. */
  href: string;
  url: string;
}

export interface ArtifactList {
  artifacts: ArtifactSummary[];
  truncated?: boolean;
  total?: number;
}

/** Artifacts on file, most recently updated first: one project's (its own and its tasks'), one task's, one scope's, or all. */
export async function listArtifacts(options: { projectId?: string; taskId?: string; scope?: ArtifactScope; limit?: number } = {}): Promise<ArtifactList> {
  const params = new URLSearchParams();
  if (options.projectId) params.set('projectId', options.projectId);
  if (options.taskId) params.set('taskId', options.taskId);
  if (options.scope) params.set('scope', options.scope);
  if (options.limit) params.set('limit', String(options.limit));
  const query = params.toString();
  return request<ArtifactList>(`/api/artifacts${query ? `?${query}` : ''}`);
}

/** Delete an artifact and everything in it. */
export async function deleteArtifact(id: string): Promise<void> {
  await request<{ deleted: string }>(`/api/artifacts?${new URLSearchParams({ id }).toString()}`, { method: 'DELETE' });
}

/** An artifact's link on the server this client talks to (an href is origin-free). */
export async function artifactUrl(href: string): Promise<string> {
  return `${await resolveServerUrl()}${href}`;
}

/** Read the global default project directory (PROJECT_ROOT). */
export async function getProjectRoot(): Promise<string | null> {
  const r = await request<{ path: string | null }>('/api/project-files/root');
  return r.path;
}

/** Set (or clear with null) the global default project directory. */
export async function setProjectRoot(path: string | null): Promise<string | null> {
  const r = await request<{ path: string | null }>('/api/project-files/root', {
    method: 'PUT',
    body: JSON.stringify({ path }),
  });
  return r.path;
}

// ---- projects and tasks (the user's grouping of their work) ----

/**
 * Every project with its tasks already attached, so a picker can be built
 * from one round trip rather than one request per project.
 */
export async function listProjects(includeArchived = false): Promise<ProjectWithTasks[]> {
  const r = await request<{ projects: ProjectWithTasks[] }>(
    `/api/projects${includeArchived ? '?includeArchived=1' : ''}`,
  );
  return r.projects;
}

export async function createProject(
  name: string,
  description?: string,
  defaultDirectory?: string,
): Promise<ProjectWithTasks> {
  const r = await request<{ project: Project; tasks: Task[] }>('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ name, description, defaultDirectory }),
  });
  // The project and its freshly-minted Default task come back separately;
  // every caller here wants them together.
  return { ...r.project, tasks: r.tasks ?? [] };
}

/**
 * Set (or clear with '') a project's default directory — the path a chat
 * filed under it opens in. Persisted in the workspace registry. Returns the
 * updated project.
 */
export async function setProjectDirectory(
  projectId: string,
  directory: string,
): Promise<Project> {
  const r = await request<{ project: Project }>(
    `/api/projects/${encodeURIComponent(projectId)}`,
    { method: 'PATCH', body: JSON.stringify({ defaultDirectory: directory }) },
  );
  return r.project;
}

export async function createTask(
  projectId: string,
  name: string,
  description?: string,
): Promise<Task> {
  const r = await request<{ task: Task }>(
    `/api/projects/${encodeURIComponent(projectId)}/tasks`,
    { method: 'POST', body: JSON.stringify({ name, description }) },
  );
  return r.task;
}

// ---- chat history (persisted past sessions) ----

// The wire type is shared with every client; the server also sends the
// directory the chat ran in and when it was last touched.
export type { RecentChatSummary };

export async function getRecentChats(limit: number = 10): Promise<RecentChatSummary[]> {
  const r = await request<{ sessions: RecentChatSummary[] }>(
    `/api/chat-history/sessions?limit=${limit}`,
  );
  return r.sessions;
}

/**
 * The `roots` most recently active top-level chats and every session under
 * them. `limit` is for a server that predates `roots` (it ignores it): enough
 * rows that the chats are not crowded out by their own sub-sessions.
 */
export async function getRecentChatTrees(roots: number): Promise<RecentChatSummary[]> {
  const r = await request<{ sessions: RecentChatSummary[] }>(
    `/api/chat-history/sessions?roots=${roots}&limit=${roots * 10}`,
  );
  return r.sessions;
}

/** Set a chat's title by hand. Returns the title the server stored (trimmed). */
export async function setChatTitle(sessionId: string, title: string): Promise<string> {
  const r = await request<{ sessionId: string; title: string }>(
    `/api/chat-history/sessions/${encodeURIComponent(sessionId)}/title`,
    { method: 'PUT', body: JSON.stringify({ title }) },
  );
  return r.title;
}

export async function generateChatTitle(sessionId: string): Promise<string> {
  const r = await request<{ sessionId: string; title: string }>(
    `/api/chat-history/sessions/${encodeURIComponent(sessionId)}/title`,
    { method: 'POST' },
  );
  return r.title;
}

/**
 * Repoint a chat's working directory (where its file/shell tools operate).
 * Applies to the live session's next turn and persists for resume. Returns
 * the directory the server stored.
 */
export async function setSessionWorkingDirectory(
  sessionId: string,
  directory: string,
): Promise<string> {
  const r = await request<{ directory: string }>(
    `/api/chat-history/sessions/${encodeURIComponent(sessionId)}/working-directory`,
    { method: 'PATCH', body: JSON.stringify({ directory }) },
  );
  return r.directory;
}

// ---- workflow history (persisted past workflow runs) ----

export interface RecentWorkflowSummary {
  executionId: string;
  workflowPath: string;
  status: 'running' | 'paused' | 'completed' | 'error' | 'interrupted';
  title?: string | null;
  currentState?: string | null;
  startTime: string;
  updatedAt?: string | null;
}

export async function getRecentWorkflows(limit: number = 50): Promise<RecentWorkflowSummary[]> {
  const r = await request<{ sessions: RecentWorkflowSummary[] }>(
    `/api/workflow-history/sessions?limit=${limit}`,
  );
  return r.sessions;
}

export async function getWorkflowProjectId(executionId: string): Promise<string> {
  const [record, projects] = await Promise.all([
    request<{ execution: { projectId?: string | null } }>(`/api/workflow-history/sessions/${encodeURIComponent(executionId)}`),
    listProjects(true),
  ]);
  return projects.find((project) => project.id === record.execution.projectId)?.id ?? 'general';
}

export async function deleteWorkflowHistory(executionId: string): Promise<void> {
  await request(`/api/workflow-history/sessions/${encodeURIComponent(executionId)}`, {
    method: 'DELETE',
  });
}

/** Resume an interrupted workflow run from its persisted snapshot. */
export async function resumeSession(sessionId: string): Promise<void> {
  await request(`/api/agent-sessions/${encodeURIComponent(sessionId)}/resume`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export interface WorkspaceOverviewData {
  generatedAt: string;
  projects: ProjectWithTasks[];
  sessions: WorkspaceActivity[];
  historyLimits: { chats: number; workflows: number };
  historyMayBeTruncated: boolean;
}

export function getWorkspaceOverview(): Promise<WorkspaceOverviewData> {
  return request('/api/agent-sessions/overview');
}

/** The overview cut to one project (and task): the phone's project page, a tenth of the whole one's size. */
export function getProjectOverview(projectId: string, taskId?: string): Promise<WorkspaceOverviewData> {
  const query = new URLSearchParams({ projectId });
  if (taskId) query.set('taskId', taskId);
  return request(`/api/agent-sessions/overview?${query.toString()}`);
}

export async function updateWorkStatus(kind: 'projects' | 'tasks', id: string, fields: WorkStatusFields): Promise<void> {
  await request(`/api/${kind}/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(fields) });
}

// ---- dashboard -----------------------------------------------------------------

/** Running and paused tasks across every project, and the activity timeline of the last `hours`. */
export function getDashboard(hours = 24): Promise<DashboardData> {
  return request(`/api/dashboard?hours=${encodeURIComponent(String(hours))}`);
}

/** The dashboard's own coordinator chat, created on first use. */
export async function getDashboardChat(): Promise<string> {
  const { sessionId } = await request<{ sessionId: string }>('/api/dashboard/chat', { method: 'POST', body: '{}' });
  return sessionId;
}

export async function restartDashboardChat(currentSessionId: string): Promise<string> {
  const { sessionId } = await request<{ sessionId: string }>('/api/dashboard/chat/restart', {
    method: 'POST', body: JSON.stringify({ sessionId: currentSessionId }),
  });
  return sessionId;
}

/** Stop a task and everything running under it, recording where each stood. */
export async function pauseTask(sessionId: string): Promise<TaskPauseRecord> {
  const { pause } = await request<{ pause: TaskPauseRecord }>(`/api/dashboard/tasks/${encodeURIComponent(sessionId)}/pause`, { method: 'POST', body: '{}' });
  return pause;
}

/** Resume a paused task; it is sent where it stood, plus the note. */
export async function resumeTask(sessionId: string, note?: string): Promise<void> {
  await request(`/api/dashboard/tasks/${encodeURIComponent(sessionId)}/resume`, { method: 'POST', body: JSON.stringify(note ? { note } : {}) });
}

/** Set, change or clear (state "off") a top-level chat's goal. */
export async function setSessionGoal(sessionId: string, change: { state: GoalState | 'off'; text?: string }): Promise<ChatGoal | null> {
  const { goal } = await request<{ goal: ChatGoal | null }>(`/api/agent-sessions/${encodeURIComponent(sessionId)}/goal`, {
    method: 'PUT',
    body: JSON.stringify(change),
  });
  return goal;
}

/** A quick status report on a task from the default connection's model. */
export async function getTaskStatusReport(sessionId: string): Promise<TaskStatusReport> {
  const { report } = await request<{ report: TaskStatusReport }>(`/api/dashboard/tasks/${encodeURIComponent(sessionId)}/status`, { method: 'POST', body: '{}' });
  return report;
}
