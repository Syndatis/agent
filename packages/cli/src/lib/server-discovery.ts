/**
 * Which server a command talks to, how it authenticates, and starting one
 * when none answers. Every server-backed command goes through here.
 *
 * Order:
 *  1. An explicit URL (`--server`, `$SYNDATIS_SERVER_URL`). Used as given,
 *     never started: it may be remote.
 *  2. `~/.synagent/server.runtime.json`, which only the tray manager writes.
 *     It is a claim, not proof: its URL must answer `GET /api/health`, with
 *     the pid the file names, before its token is used.
 *  3. `http://127.0.0.1:4040`, the shared server's address.
 *  4. Nothing answers: start one. The tray manager when it is built and set
 *     to start its server on launch (it owns the shared server and writes
 *     the runtime file); otherwise `node packages/server/dist/src/server/main.js`,
 *     detached so it outlives this command. Health is awaited with a bound.
 *
 * Credentials, first that applies: `--api-key` / `$SYNDATIS_API_KEY`; the
 * runtime file's token (step 2); the token of a server this CLI started
 * itself (below); `SYNDATIS_API_KEY` in `~/.synagent/.env`.
 *
 * A server the CLI starts gets a fresh `SIDECAR_AUTH_TOKEN` and
 * `SESSION_SECRET`, as the desktop shell and the tray give theirs. The CLI
 * keeps that token in a handshake file of its own, `~/.synagent/cli-server.json`
 * (0600), never in the tray's. A later command trusts it only when the
 * server at its URL answers health with the same boot id, or names that boot
 * as the one it replaced, so a token is never sent to a server it was not
 * made for. A restart keeps the token (the replacement inherits it), so
 * `followRestart` moves the claim to the new boot.
 *
 * Nothing here stops, kills or restarts a server.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, open, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ServerHealth } from '@syndatis-agent/api-client';
import { writeFileAtomic } from '@syndatis-agent/core/lib/atomic-write';
import { processIsAlive } from '@syndatis-agent/core/services/knowledge/lock-file';

export const DEFAULT_SERVER_URL = 'http://127.0.0.1:4040';
const DEFAULT_START_TIMEOUT_MS = 90_000;
const PROBE_TIMEOUT_MS = 1_500;

/** The tray manager's handshake (`packages/server-manager/src-tauri/src/runtime.rs`). */
export interface RuntimeClaim {
  url: string;
  host?: string;
  port?: number;
  pid?: number;
  authToken?: string;
  startedAt?: string;
  owner?: string;
  /** The tray process that wrote the file (absent from older trays). */
  managerPid?: number;
}

/** The CLI's own record of a server it started. */
export interface CliServerClaim {
  url: string;
  pid: number;
  bootId: string;
  authToken: string;
  startedAt?: string;
  owner: 'syndatis-cli';
}

export interface DiscoveredServer {
  baseUrl: string;
  apiKey: string;
  /** Where the key came from, for a login failure to name. */
  keySource?: string;
  /** How the server was found, for messages. */
  source: 'explicit' | 'runtime-file' | 'default' | 'started-tray' | 'started-node';
}

export interface DiscoveryFlags {
  url?: string;
  apiKey?: string;
  /** `false`: never start a server. */
  start?: boolean;
  startTimeoutMs?: number;
}

/** Everything with a side effect, so tests start no server and no tray. */
export interface DiscoveryDeps {
  env: NodeJS.ProcessEnv;
  home: string;
  /** The checkout this CLI runs from (holds pnpm-workspace.yaml), if found. */
  workspaceRoot: string | undefined;
  nodeBin: string;
  platform: NodeJS.Platform;
  probe(url: string): Promise<ServerHealth | undefined>;
  readText(path: string): Promise<string | undefined>;
  writeClaim(path: string, claim: CliServerClaim): Promise<void>;
  exists(path: string): boolean;
  /** Is a process of this name running (the tray manager, already up with its server stopped)? */
  processRunning(name: string): boolean;
  spawnDetached(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; logFile?: string }): Promise<number>;
  isAlive(pid: number): boolean;
  /** Does the server at `url` accept `token` on an authenticated route? */
  tokenAccepted(url: string, token: string): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  now(): number;
  randomHex(bytes: number): string;
  log(text: string): void;
}

export function synagentPaths(home: string) {
  const dir = join(home, '.synagent');
  return {
    runtimeFile: join(dir, 'server.runtime.json'),
    cliClaimFile: join(dir, 'cli-server.json'),
    envFile: join(dir, '.env'),
    traySettings: join(dir, 'server-manager.json'),
    logFile: join(dir, 'logs', 'cli-server.log'),
  };
}

export function checkoutPaths(root: string) {
  return {
    trayBinary: join(root, 'packages', 'server-manager', 'src-tauri', 'target', 'release', 'syndatis-server-manager'),
    /** Where the tray and `pnpm server:dev` run the server: it reads `.env` from its working directory. */
    serverDir: join(root, 'packages', 'server'),
    serverEntry: join(root, 'packages', 'server', 'dist', 'src', 'server', 'main.js'),
  };
}

function parseJson<T>(text: string | undefined): T | undefined {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** `SYNDATIS_API_KEY` from a dotenv file's text (`KEY=value`, optional quotes, `export`). */
export function keyFromEnvFile(text: string | undefined, name = 'SYNDATIS_API_KEY'): string | undefined {
  if (!text) return undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, '');
    if (!line.startsWith(`${name}=`)) continue;
    const value = line.slice(name.length + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    return value || undefined;
  }
  return undefined;
}

function sameServer(a: string, b: string): boolean {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
}

/**
 * The token of a server this CLI started, if `health` is that very boot, or
 * the boot that replaced it (a server that restarted itself names the boot
 * it replaced as `previousBootId`). The claim then moves to the new boot.
 */
async function ownToken(deps: DiscoveryDeps, url: string, health: ServerHealth | undefined): Promise<string | undefined> {
  const path = synagentPaths(deps.home).cliClaimFile;
  const claim = parseJson<CliServerClaim>(await deps.readText(path));
  if (!claim || !health?.bootId || !sameServer(claim.url, url)) return undefined;
  if (claim.bootId === health.bootId) return nonEmpty(claim.authToken);
  if (health.previousBootId !== claim.bootId) return undefined;
  await deps.writeClaim(path, { ...claim, pid: health.pid ?? claim.pid, bootId: health.bootId, startedAt: health.startedAt }).catch(() => undefined);
  return nonEmpty(claim.authToken);
}

/**
 * After a restart: the boot `fresh` answers at `url` in place of `oldBoot`.
 * When this CLI started the old boot and the new one accepts its token, the
 * claim moves to the new boot, so later commands keep sending the token.
 * True when it moved.
 */
export async function followRestart(
  url: string,
  oldBoot: string,
  fresh: ServerHealth,
  deps: DiscoveryDeps = defaultDiscoveryDeps(),
): Promise<boolean> {
  const path = synagentPaths(deps.home).cliClaimFile;
  const claim = parseJson<CliServerClaim>(await deps.readText(path));
  const token = nonEmpty(claim?.authToken);
  if (!claim || !token || !fresh.bootId || claim.bootId !== oldBoot || !sameServer(claim.url, url)) return false;
  if (!(await deps.tokenAccepted(url, token))) return false;
  await deps.writeClaim(path, { ...claim, pid: fresh.pid ?? claim.pid, bootId: fresh.bootId, startedAt: fresh.startedAt });
  return true;
}

/** Find the server, start one if nothing answers, and say how to authenticate to it. */
export async function discoverServer(flags: DiscoveryFlags = {}, deps: DiscoveryDeps = defaultDiscoveryDeps()): Promise<DiscoveredServer> {
  const paths = synagentPaths(deps.home);
  const explicitKey = nonEmpty(flags.apiKey) ?? nonEmpty(deps.env.SYNDATIS_API_KEY);
  const envFileKey = async () => keyFromEnvFile(await deps.readText(paths.envFile));
  const found = await locate(flags, deps, explicitKey, envFileKey);
  return { ...found, keySource: keySource(found, explicitKey, flags, await envFileKey()) };
}

/** Name where a key came from (it is one of these, tried in this order). */
function keySource(found: DiscoveredServer, explicitKey: string | undefined, flags: DiscoveryFlags, envFileKey: string | undefined): string | undefined {
  if (!found.apiKey) return undefined;
  if (explicitKey && found.apiKey === explicitKey) return nonEmpty(flags.apiKey) ? '--api-key' : '$SYNDATIS_API_KEY';
  if (envFileKey && found.apiKey === envFileKey) return 'SYNDATIS_API_KEY in ~/.synagent/.env';
  if (found.source === 'runtime-file' || found.source === 'started-tray') return "the server manager's runtime file";
  return 'the server this CLI started';
}

async function locate(
  flags: DiscoveryFlags,
  deps: DiscoveryDeps,
  explicitKey: string | undefined,
  envFileKey: () => Promise<string | undefined>,
): Promise<DiscoveredServer> {
  const paths = synagentPaths(deps.home);

  // 1. Named by the user: used as given.
  const explicitUrl = nonEmpty(flags.url) ?? nonEmpty(deps.env.SYNDATIS_SERVER_URL);
  if (explicitUrl) {
    const baseUrl = explicitUrl.replace(/\/+$/, '');
    const apiKey = explicitKey ?? (await ownToken(deps, baseUrl, await deps.probe(baseUrl))) ?? (await envFileKey()) ?? '';
    return { baseUrl, apiKey, source: 'explicit' };
  }

  // 2. The tray manager's claim, once its server proves it.
  const runtime = parseJson<RuntimeClaim>(await deps.readText(paths.runtimeFile));
  if (runtime?.url) {
    const proven = (await trayServer(deps, runtime)) ?? (await awaitTrayRestart(deps, runtime, flags.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS));
    if (proven) {
      const apiKey = explicitKey ?? nonEmpty(proven.authToken) ?? (await envFileKey()) ?? '';
      return { baseUrl: proven.url.replace(/\/+$/, ''), apiKey, source: 'runtime-file' };
    }
  }

  // 3. The shared server's address.
  const health = await deps.probe(DEFAULT_SERVER_URL);
  if (health) {
    const apiKey = explicitKey ?? (await ownToken(deps, DEFAULT_SERVER_URL, health)) ?? (await envFileKey()) ?? '';
    return { baseUrl: DEFAULT_SERVER_URL, apiKey, source: 'default' };
  }

  // 4. Nothing answers.
  if (flags.start === false) {
    throw new Error(`no Syndatis server answers at ${DEFAULT_SERVER_URL}, and starting one was turned off.`);
  }
  return startServer(flags, deps, explicitKey, envFileKey);
}

/** The tray's claim, when the server at its URL answers with the pid it names. */
async function trayServer(deps: DiscoveryDeps, runtime: RuntimeClaim): Promise<RuntimeClaim | undefined> {
  const health = await deps.probe(runtime.url);
  return health && (runtime.pid === undefined || health.pid === undefined || health.pid === runtime.pid) ? runtime : undefined;
}

/**
 * A tray that is still running keeps its runtime file while it starts its
 * server again (a restart the server asked for), and removes it once the
 * server is stopped or has died. So a file whose tray is alive, with nothing
 * answering yet, means "wait": starting a server here would race the tray's
 * for the port. Waits until the server answers, the file goes or names
 * another tray, or the bound.
 */
async function awaitTrayRestart(deps: DiscoveryDeps, runtime: RuntimeClaim, timeoutMs: number): Promise<RuntimeClaim | undefined> {
  const tray = runtime.managerPid;
  if (tray === undefined || !deps.isAlive(tray)) return undefined;
  const path = synagentPaths(deps.home).runtimeFile;
  deps.log(`The server manager (pid ${tray}) is starting its server at ${runtime.url}; waiting for it…\n`);
  const deadline = deps.now() + timeoutMs;
  for (;;) {
    const current = parseJson<RuntimeClaim>(await deps.readText(path));
    if (!current?.url || current.managerPid !== tray || !deps.isAlive(tray)) return undefined;
    const proven = await trayServer(deps, current);
    if (proven) return proven;
    if (deps.now() >= deadline) return undefined;
    await deps.sleep(500);
  }
}

async function startServer(
  flags: DiscoveryFlags,
  deps: DiscoveryDeps,
  explicitKey: string | undefined,
  envFileKey: () => Promise<string | undefined>,
): Promise<DiscoveredServer> {
  const paths = synagentPaths(deps.home);
  const timeoutMs = flags.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const root = deps.workspaceRoot;
  if (!root) {
    throw new Error(
      `no Syndatis server answers at ${DEFAULT_SERVER_URL}, and this CLI does not run from a checkout it could start one from. ` +
        'Start a server, or pass --server <url>.',
    );
  }
  const checkout = checkoutPaths(root);

  // The tray manager, when it will start its server: it owns the shared
  // server and publishes the runtime file other clients adopt.
  const tray = await usableTray(deps, checkout.trayBinary, paths.traySettings);
  if (tray.ok) {
    deps.log(`No Syndatis server answers; starting the server manager (${checkout.trayBinary}), which starts it on ${tray.url}…\n`);
    await deps.spawnDetached(checkout.trayBinary, [], { cwd: root, env: deps.env });
    const health = await waitForHealth(deps, tray.url, timeoutMs);
    // The tray writes its runtime file just after health answers.
    let token: string | undefined;
    for (let i = 0; i < 20 && !token; i++) {
      const runtime = parseJson<RuntimeClaim>(await deps.readText(paths.runtimeFile));
      if (runtime?.url && sameServer(runtime.url, tray.url) && (runtime.pid === undefined || runtime.pid === health.pid)) {
        token = nonEmpty(runtime.authToken);
      } else {
        await deps.sleep(250);
      }
    }
    deps.log(`The server is up at ${tray.url}.\n`);
    return { baseUrl: tray.url, apiKey: explicitKey ?? token ?? (await envFileKey()) ?? '', source: 'started-tray' };
  }
  if (tray.why) deps.log(`${tray.why}\n`);

  if (!deps.exists(checkout.serverEntry)) {
    throw new Error(
      `no Syndatis server answers at ${DEFAULT_SERVER_URL}, and the server is not built (${checkout.serverEntry} is missing). ` +
        'Run `pnpm build` at the repository root, then try again.',
    );
  }
  const url = new URL(DEFAULT_SERVER_URL);
  const token = deps.randomHex(16);
  deps.log(
    `No Syndatis server answers at ${DEFAULT_SERVER_URL}; starting one (${deps.nodeBin} ${checkout.serverEntry}), ` +
      `logging to ${paths.logFile}. It keeps running after this command; waiting up to ${Math.round(timeoutMs / 1000)} s for it…\n`,
  );
  const pid = await deps.spawnDetached(deps.nodeBin, [checkout.serverEntry], {
    cwd: checkout.serverDir,
    logFile: paths.logFile,
    env: {
      ...deps.env,
      PORT: url.port || '4040',
      HOST: url.hostname,
      SIDECAR_AUTH_TOKEN: token,
      // Its own secret, not the token again: one authenticates a client, the
      // other signs the session cookie (the tray does the same).
      SESSION_SECRET: deps.randomHex(32),
      NODE_ENV: 'production',
      // Restart by re-executing itself. Detached, it still sits in the cgroup
      // of whatever started this CLI, and a systemd restart would restart
      // that unit (an editor's terminal service, say) instead of the server.
      SYNDATIS_RESTART_METHOD: 'reexec',
    },
  });
  const health = await waitForHealth(deps, DEFAULT_SERVER_URL, timeoutMs, pid, paths.logFile);
  if (health.pid !== undefined && health.pid !== pid) {
    // Another command's server won the port: ours exited. Use what answers,
    // with that command's token once it has recorded it.
    deps.log(`Another server took ${DEFAULT_SERVER_URL} first (pid ${health.pid}); using it.\n`);
    let theirs: string | undefined;
    for (let i = 0; i < 10 && !theirs; i++) {
      theirs = await ownToken(deps, DEFAULT_SERVER_URL, health);
      if (!theirs) await deps.sleep(500);
    }
    return { baseUrl: DEFAULT_SERVER_URL, apiKey: explicitKey ?? theirs ?? (await envFileKey()) ?? '', source: 'default' };
  }
  if (health.bootId) {
    await deps.writeClaim(paths.cliClaimFile, {
      url: DEFAULT_SERVER_URL,
      pid,
      bootId: health.bootId,
      authToken: token,
      startedAt: health.startedAt,
      owner: 'syndatis-cli',
    });
  }
  deps.log(`The server is up (pid ${pid}).\n`);
  return { baseUrl: DEFAULT_SERVER_URL, apiKey: explicitKey ?? token, source: 'started-node' };
}

/**
 * Whether launching the tray would start a server: it is built, set to start
 * its server on launch (`startOnLaunch` in `~/.synagent/server-manager.json`;
 * off by default, and this CLI does not change it), there is a display for
 * it, and it is not already running (a second one would be a second tray).
 */
async function usableTray(
  deps: DiscoveryDeps,
  binary: string,
  settingsPath: string,
): Promise<{ ok: true; url: string } | { ok: false; why?: string }> {
  if (!deps.exists(binary)) return { ok: false };
  const settings = parseJson<{ host?: string; port?: number; startOnLaunch?: boolean }>(await deps.readText(settingsPath)) ?? {};
  if (!settings.startOnLaunch) {
    return { ok: false, why: 'The server manager is built but does not start its server on launch (startOnLaunch is off); starting the server directly.' };
  }
  if (deps.platform === 'linux' && !deps.env.DISPLAY && !deps.env.WAYLAND_DISPLAY) {
    return { ok: false, why: 'The server manager is built, but there is no display for its tray; starting the server directly.' };
  }
  if (deps.processRunning('syndatis-server-manager')) {
    return { ok: false, why: 'The server manager is running with its server stopped; starting the server directly (the tray shows it as adopted).' };
  }
  return { ok: true, url: `http://${settings.host || '127.0.0.1'}:${settings.port || 4040}` };
}

/**
 * Poll health until it answers; fail early when the process we started has
 * exited, unless the log says it lost the port to another server, which is
 * then waited for.
 */
export async function waitForHealth(
  deps: Pick<DiscoveryDeps, 'probe' | 'sleep' | 'now' | 'isAlive' | 'readText'>,
  url: string,
  timeoutMs: number,
  pid?: number,
  logFile?: string,
): Promise<ServerHealth> {
  const deadline = deps.now() + timeoutMs;
  let lostThePort = false;
  for (;;) {
    const health = await deps.probe(url);
    if (health) return health;
    if (pid !== undefined && !lostThePort && !deps.isAlive(pid)) {
      lostThePort = logFile !== undefined && /EADDRINUSE/.test(lastLines(await deps.readText(logFile)));
      if (!lostThePort) throw new Error(`the server exited before it answered.${await logTail(deps, logFile)}`);
    }
    if (deps.now() >= deadline) {
      throw new Error(`the server did not answer at ${url} within ${Math.round(timeoutMs / 1000)} s.${await logTail(deps, logFile)}`);
    }
    await deps.sleep(500);
  }
}

function lastLines(text: string | undefined, count = 8): string {
  return (text ?? '').trimEnd().split('\n').slice(-count).join('\n');
}

async function logTail(deps: Pick<DiscoveryDeps, 'readText'>, logFile: string | undefined): Promise<string> {
  if (!logFile) return '';
  const text = await deps.readText(logFile);
  if (!text) return ` See ${logFile}.`;
  return ` Last lines of ${logFile}:\n${lastLines(text)}`;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

// ---- the real side effects ----

/** Walk up from this module to the checkout holding pnpm-workspace.yaml. */
export function findWorkspaceRoot(from: string = dirname(fileURLToPath(import.meta.url))): string | undefined {
  let dir = from;
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

export async function probeHealth(url: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<ServerHealth | undefined> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return undefined;
    const body = (await res.json()) as ServerHealth;
    return body?.status === 'ok' ? body : undefined;
  } catch {
    return undefined;
  }
}

function processRunning(name: string): boolean {
  if (process.platform !== 'linux') return false;
  // /proc/<pid>/comm holds at most 15 characters of the name.
  const comm = name.slice(0, 15);
  try {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        if (readFileSync(`/proc/${entry}/comm`, 'utf8').trim() === comm) return true;
      } catch {
        // gone, or not ours to read
      }
    }
  } catch {
    return false;
  }
  return false;
}

async function spawnDetached(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; logFile?: string },
): Promise<number> {
  const log = options.logFile
    ? await mkdir(dirname(options.logFile), { recursive: true }).then(() => open(options.logFile!, 'a'))
    : undefined;
  try {
    const out = log ? log.fd : 'ignore';
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      // Its own process group, so a Ctrl-C in this terminal does not reach it.
      detached: true,
      stdio: ['ignore', out, out],
    });
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      child.once('spawn', () => resolveSpawn());
      child.once('error', rejectSpawn);
    });
    child.unref();
    if (child.pid === undefined) throw new Error(`could not start ${command}`);
    return child.pid;
  } finally {
    // The child holds its own copy of the descriptor.
    await log?.close();
  }
}

/** The claim holds a launch token: owner-only, and the path itself is replaced, never a link's target. */
async function writeClaim(path: string, claim: CliServerClaim): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, `${JSON.stringify(claim, null, 2)}\n`, { mode: 0o600, followSymlinks: false });
}

export function defaultDiscoveryDeps(): DiscoveryDeps {
  return {
    env: process.env,
    home: homedir(),
    workspaceRoot: findWorkspaceRoot(),
    nodeBin: process.execPath,
    platform: process.platform,
    probe: (url) => probeHealth(url),
    readText: async (path) => readFile(path, 'utf8').catch(() => undefined),
    writeClaim,
    exists: (path) => existsSync(path),
    processRunning,
    spawnDetached,
    isAlive: processIsAlive,
    tokenAccepted: async (url, token) => {
      try {
        const res = await fetch(`${url.replace(/\/+$/, '')}/api/system/status`, {
          headers: { 'x-api-key': token },
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    randomHex: (bytes) => randomBytes(bytes).toString('hex'),
    log: (text) => {
      process.stderr.write(text);
    },
  };
}
