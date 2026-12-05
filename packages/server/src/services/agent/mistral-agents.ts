/**
 * What the settings pages, the model picker and the runner share about the
 * Mistral Agents SDK: the command that starts its Python bridge, the API key a
 * run uses, and the status and model questions.
 *
 * The SDK is Python only, so a run starts `python/mistral_agents_bridge.py`
 * through `uv`, which fetches the SDK into a cached environment on first use.
 * The SDK's documentation does not say which Mistral allowance a run draws,
 * so nothing here does either; the status names only where the key comes from.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { join } from 'node:path';

import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import { reasoningEfforts } from '@syndatis-agent/core/lib/reasoning-effort';
import { ConnectionService, FileService } from '@syndatis-agent/core/services';
import type { AgentAuthStatus, ExecutorModel, ExecutorModelCatalog } from '@syndatis-agent/session-view';

import { serverPackageDir } from '../../server/paths.js';
import { ModelService } from '../ModelService.js';

/** The SDK release the bridge is written against (docs.mistral.ai examples pin the same). */
export const MISTRAL_AGENTS_SDK_PIN = '1.1.0';
/** The SDK supports Python 3.12 to 3.14; `uv` fetches this one when the machine has none. */
export const MISTRAL_AGENTS_PYTHON = '3.12';
/** The SDK's `reasoning_effort` values. A model takes some of them, and the API names them when it refuses one. */
export const MISTRAL_AGENTS_EFFORTS: readonly string[] = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** The model the SDK's own examples use; also `DEFAULT_CODING_MODELS['mistral-agents']`. */
const FALLBACK_MODELS = ['mistral-large-4', 'mistral-large-latest', 'mistral-medium-latest', 'mistral-small-latest', 'codestral-latest'];

/** Where the bridge keeps what a conversation needs to resume (SYNDATIS_MISTRAL_AGENTS_DIR overrides it). */
export function mistralAgentsDir(): string {
  return process.env.SYNDATIS_MISTRAL_AGENTS_DIR || join(FileService.getSynagentDir(), 'mistral-agents');
}

/** `a "b c" d` as argv: quotes group, a backslash escapes the next character. */
export function parseCommandLine(text: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote: string | undefined;
  let inWord = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\' && quote !== "'" && i + 1 < text.length) { word += text[++i]; inWord = true; continue; }
    if (quote) { if (char === quote) quote = undefined; else word += char; continue; }
    if (char === '"' || char === "'") { quote = char; inWord = true; continue; }
    if (/\s/.test(char)) { if (inWord) { words.push(word); word = ''; inWord = false; } continue; }
    word += char; inWord = true;
  }
  if (inWord) words.push(word);
  return words;
}

export function mistralAgentsBridgePath(): string {
  return join(serverPackageDir(), 'python', 'mistral_agents_bridge.py');
}

/**
 * The `uv` to run, and any arguments given with it. `SYNDATIS_UV_BIN` is a
 * command line like its neighbour `SYNDATIS_MISTRAL_AGENTS_CMD`, so a value
 * such as `$HOME/.local/bin/uv --python 3.13` starts that binary rather than
 * being looked up, as one path, and reported as missing from PATH.
 */
export function mistralAgentsUv(): { command: string; args: string[] } {
  const [command, ...args] = parseCommandLine(process.env.SYNDATIS_UV_BIN ?? '');
  return command ? { command, args } : { command: 'uv', args: [] };
}

export interface MistralAgentsCommand {
  command: string;
  args: string[];
  /** SYNDATIS_MISTRAL_AGENTS_CMD names the whole command: a venv the user manages, or a test double. */
  custom: boolean;
}

/**
 * The command that starts the bridge. `--no-project` keeps `uv` from reading a
 * pyproject.toml it finds above the working directory.
 */
export function mistralAgentsCommand(): MistralAgentsCommand {
  const custom = process.env.SYNDATIS_MISTRAL_AGENTS_CMD?.trim();
  if (custom) {
    const [command, ...args] = parseCommandLine(custom);
    if (command) return { command, args, custom: true };
  }
  const uv = mistralAgentsUv();
  return {
    command: uv.command,
    args: [...uv.args, 'run', '--no-project', '--python', MISTRAL_AGENTS_PYTHON, '--with', `mistralai-agents==${MISTRAL_AGENTS_SDK_PIN}`, mistralAgentsBridgePath()],
    custom: false,
  };
}

/** What the missing-binary message of a failed start says. */
export function mistralAgentsMissingMessage(command: MistralAgentsCommand): string {
  return command.custom
    ? `The command in SYNDATIS_MISTRAL_AGENTS_CMD was not found (${command.command}).`
    : 'uv is not on PATH. Mistral Agents runs its Python SDK through uv: install it (https://docs.astral.sh/uv/) or set SYNDATIS_MISTRAL_AGENTS_CMD to a command that starts the bridge.';
}

/** The environment variable that carries the knowledge MCP header value to the bridge. */
export const KNOWLEDGE_HEADER_ENV = 'SYNDATIS_KB_MCP_AUTHORIZATION';

/**
 * Credential names the bridge never needs. It runs under a dependency tree `uv`
 * resolves from the index the first time it starts, so what it can read is kept
 * to the key the run is given.
 */
const WITHHELD_ENV = [
  'SESSION_SECRET', 'SIDECAR_AUTH_TOKEN', 'SYNDATIS_KB_MCP_TOKEN',
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
  'OPENROUTER_API_KEY', 'COHERE_API_KEY', 'AZURE_OPENAI_API_KEY',
  'GITHUB_TOKEN', 'GH_TOKEN', 'HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
];

/** A name that holds a credential, whatever vendor it belongs to. */
const CREDENTIAL_NAME = /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/i;

/**
 * The bridge's environment: the server's own, without its secrets or another
 * vendor's credentials, plus what the caller adds. The SDK's usage telemetry
 * stays off unless the user turned it on in the environment.
 */
export function mistralAgentsEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (CREDENTIAL_NAME.test(name)) delete env[name];
  }
  for (const name of WITHHELD_ENV) delete env[name];
  env.PYTHONUNBUFFERED = '1';
  env.PYTHONIOENCODING = 'utf-8';
  env.AGENTS_SDK_TELEMETRY_ENABLED ??= '0';
  // The SDK takes either name for Mistral's own key, and that key is the one
  // this process may hand over.
  const clientKey = process.env.MISTRAL_CLIENT_API_KEY;
  if (clientKey && extra.MISTRAL_API_KEY === undefined && extra.MISTRAL_CLIENT_API_KEY === undefined) {
    env.MISTRAL_CLIENT_API_KEY = clientKey;
  }
  // What the caller passes is what the run needs: its own key and the knowledge
  // bridge's header value.
  return { ...env, ...extra };
}

export interface MistralAgentsKey { key: string; source: 'connection' | 'environment' }

/** A key as a header can carry it. */
const usable = (key: string | undefined): key is string => !!key && /^[\x21-\x7e]+$/.test(key.trim());

const environmentKey = (): MistralAgentsKey | undefined => {
  const key = process.env.MISTRAL_API_KEY?.trim();
  return usable(key) ? { key, source: 'environment' } : undefined;
};

/** The key of a connection, only when it is an active Mistral Agents one: another vendor's saved key never goes to Mistral. */
function connectionKey(connection: { provider?: string; active?: boolean; apiKey?: string } | null | undefined): string | undefined {
  const key = connection?.provider === 'mistral-agents' && connection.active !== false ? connection.apiKey?.trim() : undefined;
  return usable(key) ? key : undefined;
}

/**
 * The API key a run uses: its connection's when that is a Mistral Agents
 * connection, else the first active one's, else MISTRAL_API_KEY. Whatever
 * connection id is named, another provider's connection never supplies the key.
 * A run with no connection (a one-off chat started from the launcher's executor
 * list) takes the same fallback: the status page already reports that key as
 * usable, so the run must find it too.
 */
export async function resolveMistralAgentsKey(connectionId?: string): Promise<MistralAgentsKey | undefined> {
  if (connectionId) {
    try {
      const key = connectionKey(await ConnectionService.getConnection(connectionId));
      if (key) return { key, source: 'connection' };
    } catch { /* an unreadable connection file falls through */ }
  }
  return findMistralAgentsKey();
}

/** A key the status page and the model list can use when no run names its connection: the first active Mistral Agents connection that holds one, else MISTRAL_API_KEY. */
export async function findMistralAgentsKey(): Promise<MistralAgentsKey | undefined> {
  try {
    for (const connection of await ConnectionService.listConnections()) {
      const key = connectionKey(connection);
      if (key) return { key, source: 'connection' };
    }
  } catch { /* an unreadable connection file falls through to the environment */ }
  return environmentKey();
}

/**
 * The first active Mistral Agents connection that holds a usable key: what a
 * delegation from a chat uses, since a delegate names no connection. Without
 * one the environment's MISTRAL_API_KEY still serves.
 */
export async function findMistralAgentsConnectionId(): Promise<string | undefined> {
  try {
    for (const connection of await ConnectionService.listConnections()) {
      if (connectionKey(connection)) return connection.id;
    }
  } catch { /* an unreadable connection file falls through to the environment */ }
  return undefined;
}

export const MISSING_KEY_MESSAGE = 'No Mistral API key. Add one to a Mistral Agents connection, or set MISTRAL_API_KEY for the server.';
const UNUSABLE_KEY_MESSAGE = 'The key holds characters an API key does not contain (a space or a line break). Paste it again.';

function executableOn(name: string): string | undefined {
  const candidates = name.includes('/') ? [name] : (process.env.PATH ?? '').split(':').filter(Boolean).map((dir) => join(dir, name));
  return candidates.find((candidate) => {
    try { accessSync(candidate, constants.X_OK); return existsSync(candidate); } catch { return false; }
  });
}

function runVersion(binary: string): Promise<string> {
  const command = withParentDeathSignal(binary, ['--version']);
  const child = spawn(command.command, command.args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  return new Promise<string>((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`${binary} --version timed out.`)), 5_000);
    child.stdout.on('data', (chunk: Buffer) => { out = (out + chunk.toString()).slice(-2_000); });
    child.once('error', (error: NodeJS.ErrnoException) => { clearTimeout(timer); reject(error); });
    // Behind `setpriv` a missing binary is its exit status 127, not a spawn error.
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(Object.assign(new Error(`${binary} --version exited ${code}.`), code === 127 ? { code: 'ENOENT' } : {}));
    });
  }).finally(() => reapChild(child));
}

/**
 * Whether the bridge's Python environment can start and a Mistral API key is on
 * hand; never prints the key. `typedKey` is a key a form holds that is not saved
 * yet: a check of it must not depend on what is on file, or the first check of a
 * new connection would always say there is no key.
 */
export async function mistralAgentsAuth(typedKey?: string): Promise<AgentAuthStatus> {
  const checkedAt = new Date().toISOString();
  const command = mistralAgentsCommand();
  const binary: AgentAuthStatus['binary'] = { found: false, path: command.command };
  if (command.custom) {
    const path = executableOn(command.command);
    if (path) { binary.found = true; binary.path = path; } else binary.error = mistralAgentsMissingMessage(command);
  } else {
    try {
      binary.version = (await runVersion(command.command)).replace(/^uv\s+/, '').split(/\s+/)[0];
      binary.found = true;
    } catch (error) {
      binary.error = (error as NodeJS.ErrnoException).code === 'ENOENT' ? mistralAgentsMissingMessage(command) : `uv could not be run: ${(error as Error).message}`;
    }
  }
  const typed = typedKey?.trim();
  const typedUnusable = !!typed && !usable(typed);
  const key: MistralAgentsKey | undefined = typedUnusable ? undefined : usable(typed) ? { key: typed, source: 'connection' } : await findMistralAgentsKey();
  const error = binary.error ?? (typedUnusable ? UNUSABLE_KEY_MESSAGE : key ? undefined : MISSING_KEY_MESSAGE);
  return {
    provider: 'mistral-agents', binary, authenticated: !!key,
    ...(key ? { account: { apiKeySource: key.source } } : {}),
    ...(error ? { error } : {}),
    checkedAt,
  };
}

/**
 * The models the SDK may run. It has no listing of its own, so this is the
 * account's Mistral model list when a key is on hand, else a short fixed list;
 * any other id can be typed in.
 */
export async function mistralAgentsModels(connectionId?: string): Promise<ExecutorModelCatalog> {
  const efforts = reasoningEfforts('mistral');
  const fixed = (): ExecutorModel[] => FALLBACK_MODELS.map((id) => ({ id, name: id, efforts }));
  const key = connectionId ? await resolveMistralAgentsKey(connectionId) : await findMistralAgentsKey();
  if (!key) return { models: fixed(), efforts, warning: `${MISSING_KEY_MESSAGE} Showing common models; enter a model ID for any other.` };
  let timer: NodeJS.Timeout | undefined;
  try {
    const rows = await Promise.race([
      ModelService.listMistralModels(key.key),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Model discovery timed out')), 10_000); }),
    ]);
    // A model the listing says does not reason takes no effort.
    return { models: rows.map((row) => ({ id: row.id, name: row.id, efforts: row.reasoning === false ? [] : efforts })), efforts };
  } catch {
    return { models: fixed(), efforts, warning: 'Could not fetch the Mistral model list. Showing common models; enter a model ID for any other.' };
  } finally { clearTimeout(timer); }
}
