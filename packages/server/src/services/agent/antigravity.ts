/**
 * What the settings pages and pickers ask about the Antigravity CLI (`agy`).
 *
 * Google's terms for Antigravity allow driving the unmodified `agy` through its
 * supported interfaces and nothing else, so everything here asks the CLI itself:
 * its version, and an ACP `initialize` + `session/new` to learn whether it is
 * signed in and which models it offers. Nothing here reads the CLI's credential
 * files or its keyring, or touches a token.
 */
import { spawn } from 'node:child_process';
import os from 'node:os';

import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import type { AgentAuthStatus, AgentUsage, AgentUsageWindow, ExecutorModel, ExecutorModelCatalog } from '@syndatis-agent/session-view';

import { acpInitializeParams, AcpError, configChoices, findConfigOption, spawnAcpAgent, type AcpConfigOption } from './acp-peer.js';

export function antigravityBinary(): string {
  return process.env.SYNDATIS_AGY_BIN || 'agy';
}

/** Said when the binary cannot be started. */
export function antigravityMissingMessage(): string {
  return process.env.SYNDATIS_AGY_BIN ? `The Antigravity CLI at ${process.env.SYNDATIS_AGY_BIN} was not found.` : 'Antigravity CLI (agy) is not on PATH.';
}

/** Said when `agy` answers "authentication required": sign-in is the user's, in the CLI. */
export const ANTIGRAVITY_SIGN_IN_HINT = 'Antigravity is not signed in. Run `agy acp --login` (or start `agy` once) in a terminal, sign in there, then try again.';

/**
 * What stays out of the CLI and the commands it runs: the server's own secrets and
 * other vendors' keys. `GEMINI_API_KEY` and `GOOGLE_*` are agy's own and stay.
 */
const WITHHELD_ENV = ['SESSION_SECRET', 'SIDECAR_AUTH_TOKEN', 'SYNDATIS_KB_MCP_TOKEN', 'MISTRAL_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'];

export function antigravityEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of WITHHELD_ENV) delete env[name];
  return env;
}

interface AgyOutput { stdout: string; code: number | null }

/** Run `agy <args>` once, bounded in time, and collect its output. */
async function runAgy(args: string[], timeoutMs: number, cwd?: string): Promise<AgyOutput> {
  const command = withParentDeathSignal(antigravityBinary(), args);
  const child = spawn(command.command, command.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: antigravityEnv(), ...(cwd ? { cwd } : {}) });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<AgyOutput>((resolve, reject) => {
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString()).slice(-200_000); });
      child.stderr.resume();
      child.once('error', (error: NodeJS.ErrnoException) => reject(new Error(error.code === 'ENOENT' ? antigravityMissingMessage() : `Could not start agy (${error.code ?? error.message}).`)));
      child.once('close', (code) => {
        if (code === 127) reject(new Error(antigravityMissingMessage()));
        else resolve({ stdout, code });
      });
      timer = setTimeout(() => reject(new Error(`agy ${args[0]} timed out.`)), timeoutMs);
    });
  } finally { clearTimeout(timer); await reapChild(child); }
}

/** The version number in `agy --version`'s output (its format is not documented). */
function parseVersion(output: string): string | undefined {
  const text = output.replace(/\u001b\[[0-9;]*m/g, '');
  const number = /(?<![\d.])(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(text);
  if (number) return number[1];
  const first = text.split('\n').map((line) => line.trim()).find(Boolean);
  return first && first.length <= 80 ? first : undefined;
}

interface AgyProbe {
  authenticated: boolean;
  configOptions: AcpConfigOption[];
  /** The account's plan, as the agent names it in `session/new` (agy 1.5.22: `_meta.antigravity.tier.name`). */
  plan?: string;
  error?: string;
}

/**
 * Whether `agy` is signed in, found the one honest way that never touches its
 * credentials: open an ACP session in the home directory and close it again.
 */
async function runProbe(): Promise<AgyProbe> {
  const home = os.homedir();
  const agent = spawnAcpAgent({ command: antigravityBinary(), args: ['acp'], cwd: home, env: antigravityEnv(), name: 'Antigravity', missing: antigravityMissingMessage(), secrets: [] });
  const timer = setTimeout(() => agent.peer.fail(new Error('Antigravity did not answer within 40 s.')), 40_000);
  try {
    const init = await agent.peer.request('initialize', acpInitializeParams(), 20_000);
    try {
      const created = await agent.peer.request('session/new', { cwd: home, mcpServers: [] }, 30_000);
      if (init?.agentCapabilities?.sessionCapabilities?.close && typeof created?.sessionId === 'string') {
        await agent.peer.request('session/close', { sessionId: created.sessionId }, 3_000).catch(() => {});
      }
      const plan = created?._meta?.antigravity?.tier?.name;
      return { authenticated: true, configOptions: Array.isArray(created?.configOptions) ? created.configOptions : [], ...(typeof plan === 'string' && plan ? { plan } : {}) };
    } catch (error) {
      if (error instanceof AcpError && error.code === -32000) return { authenticated: false, configOptions: [], error: ANTIGRAVITY_SIGN_IN_HINT };
      throw error;
    }
  } catch (error) {
    return { authenticated: false, configOptions: [], error: error instanceof Error ? error.message : 'Antigravity could not be checked.' };
  } finally {
    clearTimeout(timer);
    await agent.stop();
  }
}

// A signed-in answer is kept 20 s, the status cache's own span (the model picker and the status page
// both ask); anything else is asked again, so signing in shows at once. Concurrent callers share one process.
let probeCache: { expires: number; result: AgyProbe } | undefined;
let probeInFlight: Promise<AgyProbe> | undefined;

function probeAgy(): Promise<AgyProbe> {
  if (probeCache && probeCache.expires > Date.now()) return Promise.resolve(probeCache.result);
  probeInFlight ??= runProbe().then((result) => {
    if (result.authenticated) probeCache = { expires: Date.now() + 20_000, result };
    return result;
  }).finally(() => { probeInFlight = undefined; });
  return probeInFlight;
}

// --- plan usage ------------------------------------------------------------------

/** The JSON object in `agy`'s output, whatever text surrounds it. */
function parseJsonObject(text: string): any | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return undefined; }
}

const WINDOW_LABELS: Record<string, string> = { '5h': '5-hour window', weekly: 'Weekly window' };

/** agy fills a window that has not started with the epoch: there is no reset time to show. */
function resetTime(value: unknown): string | undefined {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time > Date.UTC(2000, 0, 1) ? new Date(time).toISOString() : undefined;
}

/**
 * agy's own `/usage` and `/credits` reports (`agy -p /usage --output-format json`, checked on 1.5.22) as the
 * panel shows them. `/usage` lists model groups, each with a 5-hour and a weekly bucket that carry
 * `remaining_fraction` and `reset_time`; the panel's `percent` is what is used, so it is one minus that.
 */
export function mapAntigravityUsage(usage: any, credits?: any, plan?: string): AgentUsage {
  const windows: AgentUsageWindow[] = [];
  for (const group of Array.isArray(usage?.command?.data?.groups) ? usage.command.data.groups : []) {
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const remaining = Number(bucket?.remaining_fraction);
      if (!Number.isFinite(remaining)) continue;
      const resetsAt = resetTime(bucket.reset_time);
      windows.push({
        label: WINDOW_LABELS[String(bucket.window)] ?? String(bucket.name ?? bucket.window ?? 'Window'),
        percent: Math.max(0, Math.min(100, Math.round((1 - remaining) * 100))),
        ...(resetsAt ? { resetsAt } : {}),
        ...(typeof group.name === 'string' && group.name ? { scope: group.name } : {}),
      });
    }
  }
  const balance = credits?.command?.data?.remaining_credits;
  return {
    provider: 'antigravity', available: windows.length > 0, ...(plan ? { plan } : {}), windows,
    ...(typeof balance === 'number' ? { credits: { balance: String(balance), unlimited: false } } : {}),
    ...(windows.length === 0 ? { error: 'agy reports no plan quota for this sign-in. (A Gemini API key has none: its usage is in AI Studio.)' } : {}),
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * The plan quota, read the one way Google's terms allow: the unmodified `agy` run headless with its own `/usage`
 * and `/credits` slash commands (checked live: about 2 s each, `num_turns: 0`, no model call). `agy` asks Google's
 * backend itself; this server holds no token and calls no Google endpoint. The caller keeps the answer for minutes.
 * Never throws: a failure is an unavailable report that says why.
 */
export async function antigravityUsage(): Promise<AgentUsage> {
  const unavailable = (error: string): AgentUsage => ({ provider: 'antigravity', available: false, windows: [], error, fetchedAt: new Date().toISOString() });
  const home = os.homedir();
  let usage: any;
  try {
    usage = parseJsonObject((await runAgy(['-p', '/usage', '--output-format', 'json'], 30_000, home)).stdout);
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : 'Antigravity usage could not be read.');
  }
  if (!usage) return unavailable('agy gave no usage report. Check that it is signed in.');
  if (typeof usage.status === 'string' && usage.status !== 'SUCCESS') return unavailable(`agy could not read the usage (${usage.status.toLowerCase()}).`);
  let credits: any;
  try { credits = parseJsonObject((await runAgy(['-p', '/credits', '--output-format', 'json'], 30_000, home)).stdout); } catch { /* the balance is an extra; the quota stands without it */ }
  return mapAntigravityUsage(usage, credits, probeCache?.result.plan);
}

/** For tests: forget the last probe. */
export function resetAntigravityProbe(): void {
  probeCache = undefined;
  probeInFlight = undefined;
}

/** Whether `agy` is installed and signed in. Never reads the CLI's credential files. */
export async function antigravityAuth(): Promise<AgentAuthStatus> {
  const path = antigravityBinary();
  const checkedAt = new Date().toISOString();
  let version: string | undefined;
  try {
    const output = await runAgy(['--version'], 10_000);
    version = parseVersion(output.stdout);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Antigravity could not be checked.';
    return { provider: 'antigravity', binary: { found: message !== antigravityMissingMessage(), path, error: message }, authenticated: false, error: message, checkedAt };
  }
  const probe = await probeAgy();
  return {
    provider: 'antigravity', binary: { found: true, path, ...(version ? { version } : {}) },
    authenticated: probe.authenticated, ...(probe.plan ? { account: { plan: probe.plan } } : {}),
    ...(probe.error ? { error: probe.error } : {}), checkedAt,
  };
}

/**
 * The models in `agy models` output. Its format is not documented, so a line is
 * taken as `id`, optionally followed by a name after two spaces, a dash or a
 * pipe; anything that does not look like an id is skipped.
 */
export function parseAgyModels(output: string): Array<{ id: string; name: string }> {
  const rows: Array<{ id: string; name: string }> = [];
  for (const raw of output.replace(/\u001b\[[0-9;]*m/g, '').split('\n')) {
    const line = raw.trim().replace(/^[-*•]\s+/, '').replace(/\s*\((?:default|current)\)\s*$/i, '');
    if (!line || /^[-=─]+$/.test(line)) continue;
    const parts = line.split(/\t|\s{2,}|\s+-\s+|\s*\|\s*/).map((part) => part.replace(/`/g, '').trim()).filter(Boolean);
    const id = parts[0];
    if (!id || id.length > 80 || id.endsWith(':') || !/^[A-Za-z0-9][\w.:/@-]*$/.test(id) || /^(id|name|model|models)$/i.test(id)) continue;
    if (!rows.some((row) => row.id === id)) rows.push({ id, name: parts[1] ?? id });
  }
  return rows;
}

/** The models `agy` offers this account. */
export async function antigravityModels(): Promise<ExecutorModelCatalog> {
  const probe = await probeAgy();
  const effortOption = findConfigOption(probe.configOptions, 'thought_level');
  const efforts = effortOption ? configChoices(effortOption).map((choice) => choice.value) : [];
  const defaultEffort = typeof effortOption?.currentValue === 'string' ? effortOption.currentValue : undefined;
  const modelOption = findConfigOption(probe.configOptions, 'model');
  let rows = modelOption ? configChoices(modelOption).map((choice) => ({ id: choice.value, name: choice.name })) : [];
  if (rows.length === 0) {
    try { rows = parseAgyModels((await runAgy(['models'], 10_000)).stdout); } catch { /* the warning below says so */ }
  }
  if (rows.length) {
    const models: ExecutorModel[] = rows.map((row) => ({ ...row, efforts, ...(defaultEffort ? { defaultEffort } : {}) }));
    return { models, efforts };
  }
  return {
    models: [], efforts,
    warning: probe.authenticated
      ? 'Antigravity listed no models. Enter a model ID, or leave it empty for the CLI’s own default.'
      : `${probe.error ?? 'Antigravity is not available.'} Model discovery needs a signed-in CLI. Enter a model ID, or leave it empty for the CLI’s own default.`,
  };
}
