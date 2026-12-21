import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';

import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import type { AgentLogin, AgentLoginState, CodingProvider } from '@syndatis-agent/session-view';

import { invalidateExecutorModels } from '../ExecutorModels.js';

import { AcpError, spawnAcpAgent } from './acp-peer.js';
import { CodexAppServer } from './codex-app-server.js';
import { claudeAuthJson, invalidateAgentAuth } from './status.js';
import { invalidateAgentUsage } from './usage.js';
import { resetVibeProbe, VIBE_BROWSER_AUTH, vibeBinary, vibeEnv, vibeInitializeParams, vibeMissingMessage } from './vibe.js';

interface LoginRun { login: AgentLogin; close: () => Promise<void>; timer?: NodeJS.Timeout; poll?: NodeJS.Timeout; hint?: NodeJS.Timeout; closing?: Promise<void> }
/** Where the user signs in to an agent whose sign-in this server does not drive. */
const OWN_SIGN_IN: Partial<Record<CodingProvider, string>> = {
  antigravity: 'Sign in to Antigravity in a terminal: run agy acp --login (or start agy once). This page checks again on its own.',
};
const runs = new Map<string, LoginRun>();
const active = new Map<CodingProvider, string>();

async function finish(run: LoginRun, state: AgentLoginState, error?: string): Promise<void> {
  if (run.login.state !== 'waiting') return run.closing;
  Object.assign(run.login, { state, finishedAt: new Date().toISOString(), ...(error ? { error } : {}) });
  delete run.login.message;
  clearTimeout(run.timer); clearTimeout(run.poll); clearTimeout(run.hint);
  if (active.get(run.login.provider) === run.login.id) active.delete(run.login.provider);
  if (run.login.provider === 'mistral-agents') { resetVibeProbe(); invalidateExecutorModels('mistral-agents'); }
  invalidateAgentAuth(run.login.provider); invalidateAgentUsage(run.login.provider);
  run.closing = run.close();
  await run.closing;
}

export function getAgentLogin(id: string): AgentLogin | undefined {
  const login = runs.get(id)?.login;
  return login ? { ...login } : undefined;
}
/** The sign-in under way for a provider, if any: what a status read shows, so a reopened panel can follow or cancel it. */
export function activeAgentLogin(provider: CodingProvider): AgentLogin | undefined {
  const id = active.get(provider);
  const login = id ? getAgentLogin(id) : undefined;
  return login?.state === 'waiting' ? login : undefined;
}
// Server shutdown is terminal, so a sign-in queued behind one that shutdown cancelled must not
// start its child afterwards either: `stopAgentLogins` bumps this count, and a start requested
// before the bump fails instead of spawning. A start requested after it is a new request and runs.
let shutdowns = 0;
/** Stop every sign-in under way (server shutdown): its child would otherwise outlive the server by up to five minutes. */
export async function stopAgentLogins(): Promise<void> {
  shutdowns += 1;
  await Promise.all([...active.values()].map((id) => cancelAgentLogin(id).catch(() => undefined)));
}
export async function cancelAgentLogin(id: string): Promise<AgentLogin | undefined> {
  const run = runs.get(id);
  if (run) await finish(run, 'cancelled');
  return getAgentLogin(id);
}

const starts = new Map<CodingProvider, Promise<AgentLogin>>();
export function startAgentLogin(provider: CodingProvider): Promise<AgentLogin> {
  const requested = shutdowns;
  // A new sign-in replaces the one under way at request time, not once an earlier
  // start that is still inside `initialize` or `authenticate start` has answered.
  const previous = active.get(provider);
  if (previous) void cancelAgentLogin(previous).catch(() => undefined);
  const result = (starts.get(provider) ?? Promise.resolve()).catch(() => {}).then(() => startLogin(provider, requested));
  starts.set(provider, result);
  return result;
}

/** A sign-in link is opened in the user's browser: HTTPS, or plain HTTP only on this machine for a local test CLI, and never one naming a user or password. */
function signInLink(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 4096 || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.username || url.password) return undefined;
  if (url.protocol === 'https:') return value;
  if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return value;
  return undefined;
}

async function startVibeLogin(run: LoginRun): Promise<void> {
  const env = vibeEnv();
  // Device flow works from both local and remote browsers/phones, even when the server host has DISPLAY set.
  if (!env.VIBE_CLI_OIDC_FLOW) env.VIBE_CLI_OIDC_FLOW = 'device';
  const agent = spawnAcpAgent({
    command: vibeBinary(), args: [], cwd: os.homedir(), env, name: 'Mistral Vibe', missing: vibeMissingMessage(), secrets: [],
  });
  run.close = () => agent.stop();
  const failed = 'Mistral sign-in failed. Start it again.';
  try {
    await agent.peer.request('initialize', vibeInitializeParams(), 20_000);
    if (run.login.state !== 'waiting') return;
    const result = await agent.peer.request('authenticate', { methodId: VIBE_BROWSER_AUTH, _meta: { action: 'start' } }, 20_000);
    if (run.login.state !== 'waiting') return;
    const { attemptId, signInUrl, userCode, flow } = result?._meta?.[VIBE_BROWSER_AUTH] ?? {};
    const url = signInLink(signInUrl);
    const attempt = typeof attemptId === 'string' && attemptId.length <= 256 ? attemptId : undefined;
    const overlongCode = typeof userCode === 'string' && userCode.length > 64;
    if (!attempt || !url || overlongCode) {
      await finish(run, 'failed', 'Mistral Vibe returned no usable sign-in link.');
      return;
    }
    run.login.url = url;
    if (typeof userCode === 'string' && userCode) run.login.code = userCode;
    if (flow === 'device') run.login.message = 'Sign in on the Mistral page and enter the code shown.';
    // The browser or device flow holds this request until sign-in finishes.
    void agent.peer.request('authenticate', { methodId: VIBE_BROWSER_AUTH, _meta: { action: 'complete', attemptId } }, 0).then(
      (answer) => {
        const result = answer?._meta?.[VIBE_BROWSER_AUTH];
        return result?.attemptId === attemptId && result.status === 'completed'
          ? finish(run, 'succeeded') : finish(run, 'failed', failed);
      },
      (error: unknown) => finish(run, 'failed', error instanceof AcpError && error.code === -32602
        ? 'Mistral sign-in expired or was rejected. Start it again.' : failed),
    );
  } catch (error) {
    await finish(run, 'failed', error instanceof Error && error.message === vibeMissingMessage() ? error.message : failed);
  }
}

async function startLogin(provider: CodingProvider, requested: number): Promise<AgentLogin> {
  if (requested !== shutdowns) {
    const time = new Date().toISOString();
    return { id: randomUUID(), provider, state: 'failed', startedAt: time, finishedAt: time, error: 'The server shut down before sign-in could start.' };
  }
  const previous = active.get(provider);
  if (previous) await cancelAgentLogin(previous);
  for (const [id, run] of runs) if (run.login.finishedAt && Date.now() - Date.parse(run.login.finishedAt) > 10 * 60_000) runs.delete(id);
  const run: LoginRun = { login: { id: randomUUID(), provider, state: 'waiting', startedAt: new Date().toISOString() }, close: async () => {} };
  runs.set(run.login.id, run); active.set(provider, run.login.id);
  run.timer = setTimeout(() => { void finish(run, 'failed', 'Sign-in timed out. Start again.'); }, 5 * 60_000);
  if (provider === 'mistral-agents') {
    await startVibeLogin(run);
    return { ...run.login };
  }
  // These agents hold their own sign-in: ours never starts one for them or reads what it stores.
  const own = OWN_SIGN_IN[provider];
  if (own) {
    await finish(run, 'failed', own);
    return { ...run.login };
  }
  if (provider === 'codex') {
    const client = new CodexAppServer(undefined, 5 * 60_000);
    run.close = () => client.close();
    client.onNotification((method, params) => {
      if (method === 'account/login/completed') void finish(run, params?.success === true ? 'succeeded' : 'failed', params?.success === true ? undefined : 'Codex sign-in failed.');
    });
    try {
      const result = await client.request('account/login/start', { type: 'chatgpt' });
      if (run.login.state === 'waiting') {
        const url = result.verificationUrl ?? result.authUrl;
        if (typeof url === 'string' && /^https?:\/\//.test(url)) run.login.url = url;
        if (typeof result.userCode === 'string') run.login.code = result.userCode;
        if (!run.login.url) await finish(run, 'failed', 'Codex returned no sign-in URL. Run codex login in a terminal.');
      }
    } catch { await finish(run, 'failed', 'Codex sign-in could not start. Check that the CLI is installed.'); }
  } else {
    const controller = new AbortController();
    let probe: ReturnType<typeof claudeAuthJson> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    run.close = async () => {
      controller.abort();
      await Promise.all([probe?.catch(() => {}), reapChild(child)]);
    };
    let baseline: string | undefined;
    try { probe = claudeAuthJson(controller.signal); baseline = JSON.stringify(await probe); } catch { /* Status may be unavailable before login. */ }
    if (run.login.state !== 'waiting') return { ...run.login };
    const command = withParentDeathSignal(process.env.SYNDATIS_CLAUDE_BIN || 'claude', ['auth', 'login']);
    child = spawn(command.command, command.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let loginExited = false;
    let output = '';
    const consume = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-16_384);
      const url = /(https:\/\/[^\s\x1b<>"']+)[\s\x1b<>"']/.exec(output)?.[1];
      if (url && !run.login.url) run.login.url = url;
    };
    child.stdout!.on('data', consume); child.stderr!.on('data', consume);
    child.once('error', () => { void finish(run, 'failed', 'Claude Code sign-in could not start. Check that the CLI is installed.'); });
    child.once('close', (code) => { loginExited = code === 0; if (code !== 0 && run.login.state === 'waiting') void finish(run, 'failed', 'Claude Code sign-in exited unsuccessfully. Run claude auth login in a terminal.'); });
    run.hint = setTimeout(() => { if (!run.login.url && run.login.state === 'waiting') run.login.message = 'Run claude auth login in a terminal. This page will detect the completed sign-in.'; }, 15_000);
    const poll = async () => {
      try {
        probe = claudeAuthJson(controller.signal);
        const status = await probe;
        const seen = JSON.stringify(status);
        // No status could be read before the sign-in started, so there is
        // nothing to compare with: the first one read stands in for it, and
        // only a finished login or a later change counts. Compared with
        // nothing, the account already signed in read as the new one.
        if (baseline === undefined && !loginExited) baseline = seen;
        else if (status.loggedIn === true && (loginExited || seen !== baseline)) { await finish(run, 'succeeded'); return; }
      } catch { /* The login can still finish while status is unavailable. */ }
      if (run.login.state === 'waiting') run.poll = setTimeout(() => { void poll(); }, 2_000);
    };
    run.poll = setTimeout(() => { void poll(); }, 2_000);
  }
  return { ...run.login };
}
