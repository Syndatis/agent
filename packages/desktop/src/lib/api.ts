/**
 * The desktop's client for the @syndatis-agent/server backend: api-client's
 * `SyndatisClient` (every route) over the desktop's transport, re-exported
 * under the names the components import.
 *
 * Server URL resolution:
 *   - In Tauri, calls `invoke('get_server_url')` to read the sidecar port
 *   - Outside Tauri (webapp/Android), falls back to the stored server URL
 *     or a build-time `VITE_SERVER_URL`
 *
 * Auth: the API key is kept in memory and added as `x-api-key` on the
 * initial `POST /api/sessions` login call; thereafter the express-session
 * cookie carries credentials. Browsers honour `credentials: 'include'`. On
 * the phone every request, streams included, goes through Rust
 * (`native-fetch.ts`).
 */
import {
  ApiError,
  openSseStream,
  reconnectDelay,
  SyndatisClient as SharedSyndatisClient,
  TERMINAL_SSE_STATUSES,
  waitForNewBoot,
  type ColorProfileInput,
  type DiskConfigPatch,
  type ModelProvider,
  type PaletteRequest,
  type RecordUpdates,
  type RequestOptions,
  type UpdateConfigPatch,
  type WorkflowEditorSnapshot as WireWorkflowEditorSnapshot,
  type WorkflowEditResult,
  type WorkflowRegistryEntry as WireWorkflowRegistryEntry,
  type WorkflowTestRun,
} from '@syndatis-agent/api-client';
import type { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import type { StateGraphConfig } from '@syndatis-agent/core/types/state-machine';
import type { PermissionPack, PermissionSettings, PublicPermissionSettings, ApprovalSnapshot } from '@syndatis-agent/permissions';
import type { DeliveryMode, SessionAttachment, SessionEvent, TaskExecutor, WorkStatusFields } from '@syndatis-agent/session-view';
import { STREAM_MARKERS } from '@syndatis-agent/session-view';

import { removeSetting, readSetting, writeSetting } from './local-setting';
import { resolveFetch, usesNativeFetch } from './native-fetch';
import { rememberServerUrl } from './server-address';
import { isTauri as isTauriRuntime, isTauriDesktop } from './surface';

// The server speaks the same connection/persona/workflow shapes as
// @syndatis-agent/core; reusing those types keeps leaf components on one
// definition. Every other wire type is api-client's.
export type { ConnectionConfig, PersonaConfig, StateGraphConfig };
export { ApiError } from '@syndatis-agent/api-client';
export type {
  AreaDetail,
  AreaNode,
  AreaSummary,
  ArtifactList,
  ArtifactScope,
  ArtifactSummary,
  ChatWorkflowToolSpec,
  CompletionNotice,
  CreateSessionParams,
  DeliverableEntry,
  DeliverablesList,
  DiskCleanupRecord,
  DiskConfig,
  DiskReading,
  DiskStatus,
  Job,
  JobChanges,
  JobHookCondition,
  JobInput,
  KnowledgeHealth,
  FollowupParams,
  FollowupSummary,
  McpServerConfig,
  ModelId,
  NativeDefault,
  NativePluginManifest,
  Project,
  ProjectFileEntry,
  ProjectListResult,
  ProjectReadResult,
  ProjectWithTasks,
  RecentChatSummary,
  RecentDeliverable,
  RecentDeliverables,
  RecentWorkflowSummary,
  ReclaimKind,
  ReflectionSummary,
  ResearchMapView,
  SelfImprovementRequest,
  ServerHealth,
  Task,
  TodoElement,
  TodoFlags,
  TodoInvalidation,
  TodoLegacyTasks,
  TodoNote,
  TodoScopeEntry,
  TodoScopeKind,
  TodoSnapshot,
  TodoStatus,
  UpdateCommit,
  UpdateConfig,
  UpdateRun,
  UpdateStatus,
  WorkflowEditorMessage,
  WorkspaceOverviewData,
  WorkspaceScope,
} from '@syndatis-agent/api-client';
export type {
  SessionEvent,
  SessionMessage,
  SessionSnapshot,
  SessionStatus,
  SessionType,
} from '@syndatis-agent/session-view';
export type { PublicPermissionSettings, PermissionPack, PendingApproval, ApprovalSnapshot } from '@syndatis-agent/permissions';

export type WorkflowRegistryEntry = WireWorkflowRegistryEntry<StateGraphConfig>;
export type WorkflowEditorSnapshot = WireWorkflowEditorSnapshot<StateGraphConfig>;

/** Where the desktop keeps the server it talks to and an API key typed into the connect screen. */
export const SERVER_URL_STORAGE_KEY = 'syndatis.serverUrl';
export const API_KEY_STORAGE_KEY = 'syndatis.apiKey';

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
  if (isTauriRuntime()) {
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
  const stored = readSetting(SERVER_URL_STORAGE_KEY) || '';
  const fromEnv = (import.meta as any).env?.VITE_SERVER_URL ?? '';
  return cacheServerUrl(stored || fromEnv || `${window.location.protocol}//${window.location.host}`);
}

export function setServerUrl(url: string): void {
  cacheServerUrl(url);
  writeSetting(SERVER_URL_STORAGE_KEY, url);
}

export { isTauriDesktop } from './surface';

/**
 * Has the user already configured a server URL via FirstRunSetup?
 * Separate from resolveServerUrl() which has a fallback chain — this one
 * only tells you whether an explicit choice exists.
 */
export function hasStoredServerUrl(): boolean {
  return !!readSetting(SERVER_URL_STORAGE_KEY);
}

/** The server address the user chose on the connect screen, or null. */
export function getStoredServerUrl(): string | null {
  return readSetting(SERVER_URL_STORAGE_KEY);
}

/** Keep an API key typed into the connect screen for the next launch. */
export function storeApiKey(key: string): void {
  writeSetting(API_KEY_STORAGE_KEY, key);
}

export function clearStoredApiKey(): void {
  removeSetting(API_KEY_STORAGE_KEY);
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
  if (!isTauriRuntime()) return null;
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

/**
 * Ask the Rust shell to read the joined server's handshake again. The tray
 * mints a new launch token each time it starts its server, so the token read
 * at launch is refused after a tray restart. Null outside Tauri or when the
 * shell has no such command.
 */
async function refreshSidecarEndpoint(): Promise<{ url: string; authToken: string } | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<{ url: string; authToken: string }>('refresh_server');
  } catch (err) {
    console.warn('[api] invoke(refresh_server) failed:', err);
    return null;
  }
}

/**
 * How long a desktop login waits for a server that is not listening yet: the
 * shell opens the window as soon as it has started the sidecar, and a cold
 * Node start can take longer than the page.
 */
const SIDECAR_BOOT_WAIT_MS = 30_000;
const SIDECAR_BOOT_RETRY_MS = 500;

export async function ensureLoggedIn(): Promise<boolean> {
  lastLoginError = null;
  const sidecarKey = await fetchSidecarApiKey();
  let key: string | null = sidecarKey;
  if (!key) key = readSetting(API_KEY_STORAGE_KEY);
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
  const bootDeadline = sidecarKey && isTauriDesktop() ? Date.now() + SIDECAR_BOOT_WAIT_MS : 0;
  let refreshed = false;
  for (;;) {
    try {
      setApiKey(key);
      await login(key);
      return true;
    } catch (err) {
      if (sidecarKey && !refreshed && err instanceof ApiError && err.status === 401) {
        refreshed = true;
        const fresh = await refreshSidecarEndpoint();
        if (fresh?.authToken && (fresh.authToken !== key || (fresh.url && fresh.url !== cachedServerUrl))) {
          if (fresh.url) cacheServerUrl(fresh.url);
          key = fresh.authToken;
          continue;
        }
      }
      if (err instanceof ApiError && err.status === 0 && Date.now() < bootDeadline) {
        await new Promise((resolve) => setTimeout(resolve, SIDECAR_BOOT_RETRY_MS));
        continue;
      }
      console.warn('[api] auto-login failed:', err);
      lastLoginError = describeLoginFailure(err, await resolveServerUrl());
      return false;
    }
  }
}

/**
 * Quick liveness probe: does a Syndatis server answer at `base` (same-origin
 * by default)? Used to decide whether same-origin serves a real backend
 * before bothering the user with the connect screen. Goes through
 * `checkServer`, so on a phone it leaves through Rust like every request.
 */
export async function probeServer(base?: string, timeoutMs = 2000): Promise<boolean> {
  const target =
    base ??
    (typeof window !== 'undefined'
      ? `${window.location.protocol}//${window.location.host}`
      : '');
  if (!target) return false;
  return (await checkServer(target, timeoutMs)).ok;
}

// ---- the transport ----

let apiKey: string | null = null;

export function setApiKey(key: string): void {
  apiKey = key;
}

/** The records this client reads and writes, as core defines them. */
interface CoreRecords {
  connection: ConnectionConfig;
  persona: PersonaConfig;
  workflow: StateGraphConfig;
}

const sharedClient = new SharedSyndatisClient<CoreRecords>(transport);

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
  // invoke / stored key) and retry once. Skip the retry on the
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
  return sharedClient.openAuthSession();
}

/**
 * Check a key against the server at `base` without touching the server in
 * use: the client's own address and key stay as they are. Throws an
 * {@link ApiError} when the server refuses the key or does not answer.
 */
export async function verifyApiKey(base: string, key: string): Promise<void> {
  const client = new SharedSyndatisClient(async (path, init = {}) => {
    const headers = new Headers(init.headers ?? {});
    headers.set('x-api-key', key);
    try {
      const doFetch = await resolveFetch();
      return await doFetch(`${base}${path}`, { ...init, headers, credentials: 'include' });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new ApiError(`Failed to reach server at ${base}: ${detail}`, 0, { cause: detail });
    }
  });
  await client.openAuthSession();
}

// ---- the server itself ----

export function getServerHealth(signal?: AbortSignal) {
  return sharedClient.getServerHealth(signal);
}

export function getSessionCompletions(since?: string, signal?: AbortSignal) {
  return sharedClient.getSessionCompletions(since, signal);
}

export const getSelfImprovementInfo = () => sharedClient.getSelfImprovementInfo();
export const startSelfImprovement = (input: import('@syndatis-agent/api-client').SelfImprovementRequest) => sharedClient.startSelfImprovement(input);

export function restartServer(signal?: AbortSignal) {
  return sharedClient.restartServer(signal);
}

export async function waitForServerRestart(bootId: string, signal: AbortSignal, timeoutMs = 90_000): Promise<void> {
  try {
    await waitForNewBoot((probe) => getServerHealth(probe), bootId, { timeoutMs, signal });
  } catch (err) {
    signal.throwIfAborted();
    throw new Error('Restart timed out: no new server boot was observed. Check the server before retrying.', { cause: err });
  }
}

// ---- connections ----

export const getConnections = () => sharedClient.getConnections();
export const saveConnection = (config: ConnectionConfig) => sharedClient.saveConnection(config);
/** A key left out is unchanged; `null` removes the field. */
export const updateConnection = (id: string, updates: RecordUpdates<ConnectionConfig>) => sharedClient.updateConnection(id, updates);
export const deleteConnection = (id: string) => sharedClient.deleteConnection(id);
export const duplicateConnection = (id: string, newName?: string) => sharedClient.duplicateConnection(id, newName);
/** Activate or deactivate a connection (one out of credit, say) without deleting it. */
export const setConnectionActive = (id: string, active: boolean) => sharedClient.setConnectionActive(id, active);
export const testConnection = (config: ConnectionConfig) => sharedClient.testConnection(config);
/** The connection id starred as the server default (null if none). */
export const getDefaultConnectionId = () => sharedClient.getDefaultConnectionId();
/** Star a connection as the server default, or pass null to clear it. */
export const setDefaultConnectionId = (id: string | null) => sharedClient.setDefaultConnectionId(id);
/**
 * The default native connection: what workflows, personas and one-shot
 * requests (titles, progress updates, status reports) run on.
 */
export const getDefaultNativeConnection = () => sharedClient.getDefaultNativeConnection();
/** Choose a text connection as the native default, or pass null to clear it. */
export const setDefaultNativeConnectionId = (id: string | null) => sharedClient.setDefaultNativeConnectionId(id);

// ---- Agent connections (Claude Code, Codex, Antigravity, Mistral Agents): sign-in state, plan usage, login ----

/** Whether a CLI connection is signed in, and its plan usage when `usage` is asked for. */
export const getAgentStatus = (id: string, opts: { usage?: boolean } = {}) => sharedClient.getAgentStatus(id, opts);
/** Start signing the CLI in. Poll the login with {@link getAgentLogin} until it leaves `waiting`. */
export const startAgentLogin = (id: string) => sharedClient.startAgentLogin(id);
export const getAgentLogin = (id: string, loginId: string) => sharedClient.getAgentLogin(id, loginId);
export const cancelAgentLogin = (id: string, loginId: string) => sharedClient.cancelAgentLogin(id, loginId);

// ---- appearance ----

export const getAppearance = () => sharedClient.getAppearance();
/** Rename the instance (a blank title restores the default) or switch its color profile. */
export const updateAppearance = (changes: { title?: string; activeProfile?: string }) => sharedClient.updateAppearance(changes);
export const addColorProfile = (profile: ColorProfileInput, activate = false) => sharedClient.addColorProfile(profile, activate);
export const updateColorProfile = (id: string, profile: ColorProfileInput) => sharedClient.updateColorProfile(id, profile);
export const deleteColorProfile = (id: string) => sharedClient.deleteColorProfile(id);
/** Ask the default native connection's model for palettes that fit a description. */
export const proposePalettes = (request: PaletteRequest, signal?: AbortSignal) => sharedClient.proposePalettes(request, signal);

// ---- disk space ----

export const getDiskStatus = () => sharedClient.getDiskStatus();
/** Save disk settings (only the ones given; `connectionId: null` = the default connection) and measure again. */
export const saveDiskSettings = (patch: DiskConfigPatch) => sharedClient.saveDiskSettings(patch);
/** Start a disk cleanup now, of `device` or of the fullest disk. */
export const startDiskCleanup = (device?: string) => sharedClient.startDiskCleanup(device);

// ---- the knowledge base ----

export const getKnowledgeHealth = () => sharedClient.getKnowledgeHealth();
/** Try the engine and a search by meaning now. */
export const checkKnowledgeHealth = () => sharedClient.checkKnowledgeHealth();

// ---- the research map ----

export const researchMap = {
  view: () => sharedClient.getResearchMap(),
  regroup: () => sharedClient.regroupResearchMap(),
  area: (id: string) => sharedClient.getResearchArea(id),
  writeNote: (id: string) => sharedClient.writeResearchNote(id),
  split: (id: string) => sharedClient.splitResearchArea(id),
  /** Resolves to the new chat's id; without a connection it runs on the starred one. */
  chat: async (areas: string[], connectionId?: string) => (await sharedClient.startResearchChat(areas, connectionId)).sessionId,
};

// ---- scheduled jobs ----

export const jobs = {
  list: () => sharedClient.listJobs(),
  create: (...args: Parameters<typeof sharedClient.createJob>) => sharedClient.createJob(...args),
  update: (...args: Parameters<typeof sharedClient.updateJob>) => sharedClient.updateJob(...args),
  remove: (id: string) => sharedClient.deleteJob(id),
  /** Fire it now; its schedule stays. */
  run: (id: string) => sharedClient.runJob(id),
};

// ---- the mesh of connected instances ----

export const mesh = {
  status: () => sharedClient.getMeshStatus(),
  saveSettings: (...args: Parameters<typeof sharedClient.saveMeshSettings>) => sharedClient.saveMeshSettings(...args),
  addPeer: (...args: Parameters<typeof sharedClient.addMeshPeer>) => sharedClient.addMeshPeer(...args),
  updatePeer: (...args: Parameters<typeof sharedClient.updateMeshPeer>) => sharedClient.updateMeshPeer(...args),
  reconnectPeer: (id: string) => sharedClient.reconnectMeshPeer(id),
  removePeer: (id: string) => sharedClient.removeMeshPeer(id),
  updateNode: (...args: Parameters<typeof sharedClient.updateMeshNode>) => sharedClient.updateMeshNode(...args),
  catalog: (node: string) => sharedClient.getMeshCatalog(node),
  query: (...args: Parameters<typeof sharedClient.queryMeshKnowledge>) => sharedClient.queryMeshKnowledge(...args),
  fetch: (...args: Parameters<typeof sharedClient.fetchMeshKnowledge>) => sharedClient.fetchMeshKnowledge(...args),
  startJob: (...args: Parameters<typeof sharedClient.startMeshJob>) => sharedClient.startMeshJob(...args),
  job: (...args: Parameters<typeof sharedClient.getMeshJob>) => sharedClient.getMeshJob(...args),
  cancelJob: (node: string, job: string) => sharedClient.cancelMeshJob(node, job),
  localJob: (job: string) => sharedClient.getLocalMeshJob(job),
  cancelLocalJob: (job: string) => sharedClient.cancelLocalMeshJob(job),
};

// ---- updates from the upstream repository ----

/** Where the server, its checkout and the upstream stand, as last checked. */
export const getUpdateStatus = () => sharedClient.getUpdateStatus();
/** Fetch the upstream repository now and compare. */
export const checkForUpdates = () => sharedClient.checkForUpdates();
/** Save the update settings given. */
export const saveUpdateSettings = (patch: UpdateConfigPatch) => sharedClient.saveUpdateSettings(patch);
/** Update, rebuild and restart the server now. */
export const startUpdate = () => sharedClient.startUpdate();

// ---- personas ----

export const getPersonas = () => sharedClient.getPersonas();
export const getPersona = (id: string) => sharedClient.getPersona(id);
export const getPersonaPrompt = (id: string) => sharedClient.getPersonaPrompt(id);
export const savePersona = (config: PersonaConfig) => sharedClient.savePersona(config);
/** A key left out is unchanged; `null` removes the field. */
export const updatePersona = (id: string, updates: RecordUpdates<PersonaConfig>) => sharedClient.updatePersona(id, updates);
export const deletePersona = (id: string) => sharedClient.deletePersona(id);
export const duplicatePersona = (id: string, newName?: string) => sharedClient.duplicatePersona(id, newName);

// ---- MCP servers ----

export const getMcpServers = () => sharedClient.getMcpServers();
export const saveMcpServer = (config: import('@syndatis-agent/api-client').McpServerConfig) => sharedClient.saveMcpServer(config);
/** A key left out is unchanged; `null` removes the field. */
export const updateMcpServer = (name: string, updates: RecordUpdates<import('@syndatis-agent/api-client').McpServerConfig>) => sharedClient.updateMcpServer(name, updates);
export const deleteMcpServer = (name: string) => sharedClient.deleteMcpServer(name);
export const duplicateMcpServer = (name: string, newName?: string) => sharedClient.duplicateMcpServer(name, newName);
/** A 502 with the server's reason when the connection fails; see mcpServersRoutes. */
export const testMcpServer = (config: import('@syndatis-agent/api-client').McpServerConfig) => sharedClient.testMcpServer(config);

// ---- models, plugins, prompts ----

/**
 * `providerApiKey` may be the placeholder a connection read returns for its
 * saved key: the server reads it as that key. A saved connection can
 * instead be named by `connectionId`, whose key the server uses with its
 * own base URL.
 */
export const fetchModels = (
  provider: ModelProvider,
  opts: { providerApiKey?: string; baseUrl?: string; connectionId?: string } = {},
) => sharedClient.fetchModels(provider, opts);
export const getNativePlugins = () => sharedClient.getNativePlugins();
export const generateSystemPrompt = (query: string, connectionId: string, mcpServers?: string[]) =>
  sharedClient.generateSystemPrompt(query, connectionId, mcpServers);
export const getExecutorModels = (executor: TaskExecutor, connectionId?: string) => sharedClient.getExecutorModels(executor, connectionId);

// ---- workflow registry ----

export const listWorkflows = (): Promise<WorkflowRegistryEntry[]> => sharedClient.listWorkflows();
export const saveWorkflow = (id: string | null, config: StateGraphConfig): Promise<WorkflowRegistryEntry> => sharedClient.saveWorkflow(id, config);

// ---- workflow editor (LLM-driven) ----

export const createWorkflowEditor = (params: { connectionId: string; baseWorkflowId?: string; draftName?: string }) =>
  sharedClient.createWorkflowEditor(params);
export const sendWorkflowEditorMessage = (id: string, content: string) => sharedClient.sendWorkflowEditorMessage(id, content);
export const applyWorkflowEdit = (id: string, tool: string, args: Record<string, unknown>): Promise<WorkflowEditResult<StateGraphConfig>> =>
  sharedClient.applyWorkflowEdit(id, tool, args);
export const setWorkflowEditorDraft = (id: string, config: StateGraphConfig) => sharedClient.setWorkflowEditorDraft(id, config);
export const saveWorkflowEditor = (id: string, workflowId?: string) => sharedClient.saveWorkflowEditor(id, workflowId);
export const testRunWorkflowEditor = (id: string, payload: WorkflowTestRun) => sharedClient.testRunWorkflowEditor(id, payload);
/** `keepalive` lets the request outlive the page, so closing the window ends the editor session. */
export const deleteWorkflowEditor = (id: string, options: { keepalive?: boolean } = {}) => sharedClient.deleteWorkflowEditor(id, options);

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

export const createAgentSession = (params: import('@syndatis-agent/api-client').CreateSessionParams) => sharedClient.createSession(params);
export const getAgentSession = (id: string) => sharedClient.getSession(id);

/**
 * `delivery` says how a busy chat takes the message: `queue` (a turn of its
 * own once it comes to rest) or `steer` (into the running turn). An idle
 * session ignores it and starts a turn.
 */
export const sendSessionMessage = (
  id: string,
  content: string,
  attachments?: SessionAttachment[],
  options?: Record<string, unknown>,
  delivery?: DeliveryMode,
) => sharedClient.sendMessage(id, content, attachments, options, delivery);

/**
 * Open a reflection chat on a session: a chat that reads its status and whole
 * history and can nudge it while it runs. Returns the new chat's id.
 */
export const reflectOnSession = (id: string, params: { connectionId?: string; model?: string; effort?: string; title?: string } = {}) =>
  sharedClient.reflectOnSession(id, params);
/** When a session started, its turns so far, what it runs on, and its project and task. */
export const getSessionInfo = (id: string) => sharedClient.getSessionInfo(id);
/** The reflection chats opened on a session, newest first. */
export const listReflections = (id: string) => sharedClient.listReflections(id);
/**
 * Open a followup chat from a session on a chosen connection, with read-only
 * history tools for the previous session and an optional handoff note.
 */
export const followupSession = (id: string, params: import('@syndatis-agent/api-client').FollowupParams = {}) =>
  sharedClient.followupSession(id, params);
/** The followup chats opened from a session, newest first. */
export const listFollowups = (id: string) => sharedClient.listFollowups(id);
/** Take back a message a busy chat still holds; 404 once it was delivered or cannot be taken back. */
export const cancelQueuedMessage = (id: string, queueId: string) => sharedClient.cancelQueuedMessage(id, queueId);
export const provideSessionInput = (id: string, option: string | string[], params?: Record<string, unknown>) =>
  sharedClient.provideInput(id, option, params);

/** Trigger an on-demand context compaction on a chat session; a refusal throws with its reason. */
export async function compactSession(id: string): Promise<{ ok: boolean; message: string }> {
  const result = await sharedClient.compactSession(id);
  if (!result.ok) throw new ApiError(result.message, 409);
  return result;
}

/**
 * Move a chat to another connection (and model). A running chat's turn is
 * stopped and it carries on on the new connection, given `note`.
 *
 * Without a `connectionId` only the model and effort change, on the
 * connection the chat already has. That is the one change a chat on a CLI
 * connection (a coding agent) takes: it applies from its next turn.
 */
export const switchSessionConnection = (
  id: string,
  connectionId: string | undefined,
  options: { model?: string | null; effort?: string | null; note?: string } = {},
) => sharedClient.switchSessionConnection(id, connectionId, options);
export const interruptSession = (id: string, reason?: string) => sharedClient.interruptSession(id, reason);
export const deleteAgentSession = (id: string) => sharedClient.deleteSession(id);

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
export const getRunEvents = (sessionId: string, runId: string, fromSeq: number, toSeq: number) =>
  sharedClient.getRunEvents(sessionId, runId, fromSeq, toSeq);

/**
 * What came before a windowed replay (`subscribeSession(..., { window })`):
 * the `turns` user turns before `before`, as an outline, oldest first, at
 * most `events` of them; `more` says whether anything is stored before
 * `fromSeq`.
 */
export const getEarlierEvents = (sessionId: string, before: number, turns: number, events?: number) =>
  sharedClient.getEarlierEvents(sessionId, before, turns, events);

/** One event whole: a tool result or argument the outline cut short. */
export const getSessionEvent = (sessionId: string, seq: number) => sharedClient.getSessionEvent(sessionId, seq);

/**
 * Keep an event stream open and hand each event to `onEvent`, reconnecting
 * after a drop with a growing delay and resuming from the last id seen. A
 * stream whose resource is gone (404, 410) or refused for good stops, with
 * one `onError`. The first connection may fail too (a server restarting): it
 * is retried like any later one, so the returned function is always the way
 * to stop it.
 */
async function subscribeEventStream(
  streamPath: string,
  onEvent: (event: SessionEvent) => void,
  onError?: (err: Event) => void,
  /** A list value is sent as a repeated parameter. */
  query: Record<string, string | string[]> = {},
  /** Called each time a connection is established, the first one included. */
  onOpen?: () => void,
): Promise<() => void> {
  await resolveServerUrl();
  const queryParams = (): URLSearchParams => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      for (const item of Array.isArray(value) ? value : [value]) params.append(key, item);
    }
    return params;
  };
  const extra = queryParams().toString();
  // Read on every connect: Settings may point the app at another server.
  const base = () => cachedServerUrl ?? '';
  const deliver = (data: string, id: string | undefined) => {
    try {
      const parsed = JSON.parse(data) as SessionEvent;
      // EventSource reports the previous id for a frame without its own, so a
      // marker the server sends without one must not take it as its seq.
      if (parsed.seq === undefined && id && /^\d+$/.test(id) && !STREAM_MARKERS.has(parsed.type)) parsed.seq = Number(id);
      onEvent(parsed);
    } catch (err) {
      console.warn('[api] Failed to parse SSE payload:', err, data);
    }
  };

  // Through Rust there is no EventSource, and no need for a ticket: the
  // streaming fetch carries the key as a header like every other request.
  if (usesNativeFetch()) {
    const fetchImpl = await resolveFetch();
    const stream = openSseStream(
      () => `${base()}${streamPath}${extra ? `?${extra}` : ''}`,
      {
        fetchImpl,
        headers: (): Record<string, string> => (apiKey ? { 'x-api-key': apiKey } : {}),
        onOpen,
        onError: () => onError?.(new Event('error')),
        onUnauthorized: () => ensureLoggedIn(),
        onTerminal: () => onError?.(new Event('error')),
      },
      (frame) => { if (frame.data !== undefined) deliver(frame.data, frame.id); },
    );
    return () => stream.close();
  }

  let stopped = false;
  let current: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let lastEventId = '';
  let failures = 0;

  const stop = () => {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    current?.close();
    current = null;
  };

  const scheduleReconnect = () => {
    if (stopped || retryTimer) return;
    failures += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect().catch((err) => {
        console.warn('[api] Failed to renew SSE stream ticket:', err);
        if (err instanceof ApiError && TERMINAL_SSE_STATUSES.has(err.status)) {
          stop();
          onError?.(new Event('error'));
          return;
        }
        scheduleReconnect();
      });
    }, reconnectDelay(failures));
  };

  const ticketedUrl = async (): Promise<string> => {
    const { ticket } = await sharedClient.createStreamTicket(streamPath);
    const params = queryParams();
    params.set('stream_ticket', ticket);
    if (lastEventId) params.set('last_event_id', lastEventId);
    return `${base()}${streamPath}?${params.toString()}`;
  };

  /**
   * An EventSource that failed to open says nothing of why. Ask once with a
   * plain request: a stream that is gone (a session deleted elsewhere) is not
   * asked for again.
   */
  const gone = async (): Promise<boolean> => {
    const probe = new AbortController();
    try {
      const doFetch = await resolveFetch();
      const res = await doFetch(await ticketedUrl(), {
        method: 'GET',
        credentials: 'include',
        headers: { accept: 'text/event-stream' },
        signal: probe.signal,
      });
      return TERMINAL_SSE_STATUSES.has(res.status);
    } catch {
      return false;
    } finally {
      probe.abort();
    }
  };

  const connect = async (): Promise<void> => {
    const url = await ticketedUrl();
    if (stopped) return;
    const es = new EventSource(url, { withCredentials: true });
    current = es;
    let opened = false;
    es.onopen = () => {
      if (stopped || current !== es) return;
      opened = true;
      failures = 0;
      onOpen?.();
    };
    es.onmessage = (event) => {
      if (event.lastEventId) lastEventId = event.lastEventId;
      deliver(event.data, event.lastEventId);
    };
    es.onerror = (event) => {
      if (stopped || current !== es) return;
      onError?.(event);
      es.close();
      current = null;
      if (opened) {
        scheduleReconnect();
        return;
      }
      void gone().then((isGone) => {
        if (stopped) return;
        if (isGone) stop();
        else scheduleReconnect();
      });
    };
  };

  try {
    await connect();
  } catch (err) {
    console.warn('[api] Failed to open the event stream; retrying:', err);
    onError?.(new Event('error'));
    scheduleReconnect();
  }
  return stop;
}

// ---- TODO lists (read-only) ----

/**
 * The list a session works in. The server resolves it (a delegate's is its
 * caller's), so the client never builds a list address: it reads `list` from
 * here and hands that to `subscribeTodoList`.
 */
export const getTodoSnapshot = (sessionId: string) => sharedClient.getTodoSnapshot(sessionId);

/** One list by the address the server named for it (a task's or a project's list, from `scopes`). */
export const getTodoListSnapshot = (list: string) => sharedClient.getTodoList(list);

/**
 * Invalidations for one list or several, by the addresses a snapshot named,
 * on one connection. Every connection opens with each list's current
 * revision; nothing is replayed, so `onOpen` (each connection, the first
 * included) is the moment to load a fresh snapshot. The server ends the
 * connection when a followed list is removed; the reconnect loads again.
 */
export async function subscribeTodoList(
  list: string | string[],
  onChange: (change: import('@syndatis-agent/api-client').TodoInvalidation) => void,
  handlers: { onOpen?: () => void; onError?: (err: Event) => void } = {},
): Promise<() => void> {
  return subscribeEventStream(
    '/api/todos/stream',
    (frame) => {
      const change = frame as unknown as Partial<import('@syndatis-agent/api-client').TodoInvalidation>;
      if (typeof change.list === 'string' && typeof change.rev === 'number') onChange({ list: change.list, rev: change.rev });
    },
    handlers.onError,
    { list },
    handlers.onOpen,
  );
}

// ---- project files (directory picker + project folder view) ----

/** List a directory. Omit `path` to list the user's home directory. */
export const listProjectFiles = (path?: string, sessionId?: string) => sharedClient.listProjectFiles(path, sessionId);

/** Read a single file inside a chat session's server-owned project root. */
export const readProjectFile = (path: string, sessionId: string) => sharedClient.readProjectFile(path, sessionId);

/**
 * A project file's own bytes as an object URL, for a sandboxed iframe (HTML)
 * or the browser's PDF viewer. Fetched with this client's credentials, so it
 * works where a cookie does not travel (Tauri, Android). The caller revokes it.
 */
export async function projectFileObjectUrl(path: string, sessionId: string, kind: 'html' | 'pdf'): Promise<string> {
  const res = await sharedClient.openProjectFile(path, sessionId);
  const type = res.headers.get('content-type')?.split(';', 1)[0];
  const allowed = kind === 'pdf' ? type === 'application/pdf' : type === 'text/html' || type === 'application/xhtml+xml';
  if (!allowed) throw new Error(`File content type does not match the ${kind.toUpperCase()} preview.`);
  return URL.createObjectURL(await res.blob());
}

/** Read the global default project directory (PROJECT_ROOT). */
export const getProjectRoot = () => sharedClient.getProjectRoot();

/** Set (or clear with null) the global default project directory. */
export const setProjectRoot = (path: string | null) => sharedClient.setProjectRoot(path);

// ---- deliverables (files runs publish for the user) ----

/** Folder of a working directory that holds its deliverables (core `DELIVERABLES_DIR`). */
export const DELIVERABLES_DIR = '.synagent/deliverables';

/** What a session's deliverables folder holds, newest first. */
export const listDeliverables = (sessionId: string) => sharedClient.listDeliverables(sessionId);

/** The link of a file in a session's deliverables folder, or null when it is not one. */
export const getDeliverableLink = (sessionId: string, path: string) => sharedClient.getDeliverableLink(sessionId, path);

/** What the deliverables folders of every directory a project's chats ran in hold (all projects without one), newest first. */
export const listRecentDeliverables = (options: { projectId?: string; limit?: number } = {}) => sharedClient.listRecentDeliverables(options);

/** A deliverable's link on the server this client talks to (an href is origin-free). */
export async function deliverableUrl(href: string): Promise<string> {
  return `${await resolveServerUrl()}${href}`;
}

// ---- artifacts (folders runs keep up to date for the user) ----

/** Artifacts on file, most recently updated first: one project's (its own and its tasks'), one task's, one scope's, or all. */
export const listArtifacts = (options: { projectId?: string; taskId?: string; scope?: import('@syndatis-agent/api-client').ArtifactScope; limit?: number } = {}) =>
  sharedClient.listArtifacts(options);

/** Delete an artifact and everything in it. */
export const deleteArtifact = (id: string) => sharedClient.deleteArtifact(id);

/** An artifact's link on the server this client talks to (an href is origin-free). */
export async function artifactUrl(href: string): Promise<string> {
  return `${await resolveServerUrl()}${href}`;
}

// ---- projects and tasks (the user's grouping of their work) ----

/**
 * Every project with its tasks already attached, so a picker can be built
 * from one round trip rather than one request per project.
 */
export const listProjects = (includeArchived = false) => sharedClient.listProjects(includeArchived);

export const createProject = (name: string, description?: string, defaultDirectory?: string) =>
  sharedClient.createProject(name, description, defaultDirectory);

/**
 * Set (or clear with '') a project's default directory — the path a chat
 * filed under it opens in. Persisted in the workspace registry. Returns the
 * updated project.
 */
export const setProjectDirectory = (projectId: string, directory: string) => sharedClient.setProjectDirectory(projectId, directory);
export const setProjectRestricted = (projectId: string, restricted: boolean) => sharedClient.setProjectRestricted(projectId, restricted);
/** Archive or restore a project or a task: it leaves or rejoins lists and pickers, and nothing is deleted. */
export const setProjectArchived = (projectId: string, archived: boolean) => sharedClient.updateProject(projectId, { archived });
export const setTaskArchived = (taskId: string, archived: boolean) => sharedClient.updateTask(taskId, { archived });

export const createTask = (projectId: string, name: string, description?: string) => sharedClient.createTask(projectId, name, description);

export const updateWorkStatus = (kind: 'projects' | 'tasks', id: string, fields: WorkStatusFields) =>
  sharedClient.updateWorkStatus(kind, id, fields);

// ---- chat history (persisted past sessions) ----

export const getRecentChats = (limit = 10) => sharedClient.getRecentChats(limit);

/**
 * The `roots` most recently active top-level chats and every session under
 * them. `limit` is for a server that predates `roots` (it ignores it): enough
 * rows that the chats are not crowded out by their own sub-sessions.
 */
export const getRecentChatTrees = (roots: number) => sharedClient.getRecentChatTrees(roots);

/** Set a chat's title by hand. Returns the title the server stored (trimmed). */
export const setChatTitle = (sessionId: string, title: string) => sharedClient.setChatTitle(sessionId, title);

export const generateChatTitle = (sessionId: string) => sharedClient.generateChatTitle(sessionId);

/**
 * Repoint a chat's working directory (where its file/shell tools operate).
 * Applies to the live session's next turn and persists for resume. Returns
 * the directory the server stored.
 */
export const setSessionWorkingDirectory = (sessionId: string, directory: string) =>
  sharedClient.setSessionWorkingDirectory(sessionId, directory);

// ---- workflow history (persisted past workflow runs) ----

export const getRecentWorkflows = (limit = 50) => sharedClient.listRecentWorkflows(limit);

/** The project a stored run is filed under, or General when that project is gone. */
export async function getWorkflowProjectId(executionId: string): Promise<string> {
  const [execution, projects] = await Promise.all([
    sharedClient.getWorkflowExecution(executionId),
    listProjects(true),
  ]);
  return projects.find((project) => project.id === execution.projectId)?.id ?? 'general';
}

/** Resume an interrupted workflow run from its persisted snapshot. */
export const resumeSession = (sessionId: string) => sharedClient.resumeSession(sessionId);

export const getWorkspaceOverview = () => sharedClient.getWorkspaceOverview();

/** The overview cut to one project (and task): the phone's project page, a tenth of the whole one's size. */
export const getProjectOverview = (projectId: string, taskId?: string) => sharedClient.getWorkspaceOverview({ projectId, taskId });

// ---- dashboard -----------------------------------------------------------------

/** Running and paused tasks across every project, and the activity timeline of the last `hours`. */
export const getDashboard = (hours = 24) => sharedClient.getDashboard(hours);

/** The dashboard's own coordinator chat, created on first use. */
export const getDashboardChat = () => sharedClient.getDashboardChat();

export const restartDashboardChat = (currentSessionId: string) => sharedClient.restartDashboardChat(currentSessionId);

/** Stop a task and everything running under it, recording where each stood. */
export const pauseTask = (sessionId: string) => sharedClient.pauseTask(sessionId);

/** Resume a paused task; it is sent where it stood, plus the note. */
export const resumeTask = (sessionId: string, note?: string) => sharedClient.resumeTask(sessionId, note);

/** Set, change or clear (state "off") a top-level chat's goal. */
export const setSessionGoal = (sessionId: string, change: { state: import('@syndatis-agent/session-view').GoalState | 'off'; text?: string }) =>
  sharedClient.setSessionGoal(sessionId, change);

/** A quick status report on a task from the default connection's model. */
export const getTaskStatusReport = (sessionId: string) => sharedClient.getTaskStatusReport(sessionId);

// ---- native tool permissions ----
// Their types live in @syndatis-agent/permissions, which api-client does not depend on.

export function getPermissionSettings(): Promise<PublicPermissionSettings> {
  return sharedClient.request('/api/permissions');
}
export function savePermissionSettings(settings: PermissionSettings): Promise<PublicPermissionSettings> {
  return sharedClient.request('/api/permissions', { method: 'PUT', body: JSON.stringify(settings) });
}
export function decidePermission(id: string, allow: boolean): Promise<{ ok: boolean }> {
  return sharedClient.request(`/api/permissions/pending/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ allow }) });
}
export function subscribePermissionApprovals(onSnapshot: (snapshot: ApprovalSnapshot) => void, onError?: (err: Event) => void): Promise<() => void> {
  return subscribeEventStream('/api/permissions/stream', event => {
    if (event.type === 'permission_approvals') onSnapshot(event.data as ApprovalSnapshot);
  }, onError);
}
export function startPermissionAssistant(pack: PermissionPack): Promise<{ id: string }> {
  return sharedClient.request('/api/permissions/assistant', { method: 'POST', body: JSON.stringify({ pack }) });
}
export function getPermissionAssistantDraft(id: string): Promise<{ pack: PermissionPack; reviewRequired: true }> {
  return sharedClient.request(`/api/permissions/assistant/${encodeURIComponent(id)}/draft`);
}
