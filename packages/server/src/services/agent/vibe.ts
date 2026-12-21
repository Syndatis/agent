/**
 * What the settings pages, the model picker and the login page ask about the
 * Mistral Vibe CLI (`vibe-acp`).
 *
 * Everything here asks the CLI itself: its version, and an ACP `initialize` +
 * `session/new` to learn whether it is signed in and which models, thinking
 * levels and approval modes it offers. Nothing here reads Vibe's credential
 * files (`$VIBE_HOME/auth_mechanism.json`, `oidc_tokens.json`) or starts a
 * sign-in: the probe never sends `authenticate`.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

import { withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import type { AgentAuthStatus, ExecutorModelCatalog } from '@syndatis-agent/session-view';

import { acpInitializeParams, AcpError, configChoices, findConfigOption, spawnAcpAgent, type AcpConfigOption } from './acp-peer.js';

export const VIBE_SIGN_IN_HINT = 'Mistral Vibe is not signed in. Sign in from the Mistral Agents connection, then try again.';
export const VIBE_BROWSER_AUTH = 'browser-auth-delegated';

export function vibeBinary(): string {
  return process.env.SYNDATIS_VIBE_BIN || 'vibe-acp';
}

export function vibeMissingMessage(): string {
  return process.env.SYNDATIS_VIBE_BIN
    ? `The Mistral Vibe CLI (vibe-acp) at ${vibeBinary()} (SYNDATIS_VIBE_BIN) was not found.`
    : 'Mistral Vibe CLI (vibe-acp) is not on PATH.';
}

const WITHHELD_ENV = [
  'SESSION_SECRET', 'SIDECAR_AUTH_TOKEN', 'SYNDATIS_KB_MCP_TOKEN',
  'MISTRAL_API_KEY', 'MISTRAL_CLIENT_API_KEY', 'VIBE_AUTH_MECHANISM',
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
];

export function vibeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of WITHHELD_ENV) delete env[name];
  return env;
}

export function vibeInitializeParams(): Record<string, unknown> {
  return { ...acpInitializeParams(), clientCapabilities: { _meta: { [VIBE_BROWSER_AUTH]: true } } };
}

/** The version number in `vibe-acp --version`'s output, bounded to five seconds. `execFile` is read here,
 * not at import, so a suite that mocks `node:child_process` with `spawn` alone still loads this module. */
async function runVersion(): Promise<string | undefined> {
  const command = withParentDeathSignal(vibeBinary(), ['--version']);
  const { stdout } = await promisify(execFile)(command.command, command.args, {
    cwd: os.homedir(), env: vibeEnv(), windowsHide: true, timeout: 5000, killSignal: 'SIGKILL',
  });
  return /\b(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/.exec(stdout)?.[1];
}

interface VibeProbe {
  authenticated: boolean;
  configOptions: AcpConfigOption[];
  error?: string;
}

async function runProbe(command: string, env: NodeJS.ProcessEnv): Promise<VibeProbe> {
  const cwd = os.homedir();
  const agent = spawnAcpAgent({ command, args: [], cwd, env, name: 'Mistral Vibe', missing: vibeMissingMessage(), secrets: [] });
  try {
    const init = await agent.peer.request('initialize', acpInitializeParams(), 20_000);
    const opened = await agent.peer.request('session/new', { cwd, mcpServers: [] }, 30_000);
    if (typeof opened?.sessionId !== 'string' || !opened.sessionId) throw new Error('Mistral Vibe returned no session ID.');
    if (init?.agentCapabilities?.sessionCapabilities?.close) {
      await agent.peer.request('session/close', { sessionId: opened.sessionId }, 3000).catch(() => {});
    }
    return { authenticated: true, configOptions: Array.isArray(opened.configOptions) ? opened.configOptions : [] };
  } catch (error) {
    return {
      authenticated: false, configOptions: [],
      error: error instanceof AcpError && error.code === -32000 ? VIBE_SIGN_IN_HINT
        : error instanceof Error ? error.message : 'Mistral Vibe could not be checked.',
    };
  } finally { await agent.stop(); }
}

// A signed-in answer is kept 20 s, the status cache's own span (the model picker and the status page
// both ask); anything else is asked again, so signing in shows at once. Concurrent callers share one process.
// The key is the binary and VIBE_HOME, so a test's isolated home never answers for the user's.
let probe: { key: string; result: Promise<VibeProbe>; expires: number } | undefined;

export function resetVibeProbe(): void {
  probe = undefined;
}

function probeVibe(fresh = false): Promise<VibeProbe> {
  const binary = vibeBinary();
  const env = vibeEnv();
  const key = JSON.stringify([binary, env.VIBE_HOME]);
  if (probe?.key === key && (probe.expires === Infinity || (!fresh && probe.expires > Date.now()))) return probe.result;
  const entry = { key, expires: Infinity, result: runProbe(binary, env).then((result) => {
    if (result.authenticated) entry.expires = Date.now() + 20_000;
    else if (probe === entry) probe = undefined;
    return result;
  }) };
  probe = entry;
  return entry.result;
}

export async function vibeAuth(fresh = false): Promise<AgentAuthStatus> {
  const path = vibeBinary();
  const checkedAt = new Date().toISOString();
  let version: string | undefined;
  try {
    version = await runVersion();
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    const error = code === 'ENOENT' || Number(code) === 127 ? vibeMissingMessage() : 'Could not run vibe-acp --version.';
    return { provider: 'mistral-agents', binary: { found: false, path, error }, authenticated: false, error, checkedAt };
  }
  const { authenticated, error } = await probeVibe(fresh);
  return { provider: 'mistral-agents', binary: { found: true, path, ...(version ? { version } : {}) },
    authenticated, ...(error ? { error } : {}), checkedAt };
}

export async function vibeModels(): Promise<ExecutorModelCatalog> {
  const status = await probeVibe();
  const effort = findConfigOption(status.configOptions, 'thought_level');
  const efforts = effort ? configChoices(effort).map((choice) => choice.value) : [];
  const defaultEffort = typeof effort?.currentValue === 'string' ? effort.currentValue : undefined;
  const model = findConfigOption(status.configOptions, 'model');
  const models = model ? configChoices(model, true).map((choice) => ({
    id: choice.value, name: choice.name, efforts, ...(defaultEffort ? { defaultEffort } : {}),
  })) : [];
  if (models.length) return { models, efforts };
  return {
    models, efforts,
    warning: status.authenticated ? 'Mistral Vibe listed no models. Leave the model empty to use the CLI default.'
      : `${status.error ?? 'Mistral Vibe is unavailable.'} Model discovery needs a signed-in CLI.`,
  };
}
