import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import type { AgentLogin, AgentLoginState, CodingProvider } from '@syndatis-agent/session-view';

import { CodexAppServer } from './codex-app-server.js';
import { claudeAuthJson, invalidateAgentAuth } from './status.js';
import { invalidateAgentUsage } from './usage.js';

interface LoginRun { login: AgentLogin; close: () => Promise<void>; timer?: NodeJS.Timeout; poll?: NodeJS.Timeout; hint?: NodeJS.Timeout; closing?: Promise<void> }
/** Where the user signs in to an agent whose sign-in this server does not drive. */
const OWN_SIGN_IN: Partial<Record<CodingProvider, string>> = {
  antigravity: 'Sign in to Antigravity in a terminal: run agy acp --login (or start agy once). This page checks again on its own.',
  'mistral-agents': 'Mistral Agents use an API key: add it to the connection, or set MISTRAL_API_KEY on the server.',
};
const runs = new Map<string, LoginRun>();
const active = new Map<CodingProvider, string>();

async function finish(run: LoginRun, state: AgentLoginState, error?: string): Promise<void> {
  if (run.login.state !== 'waiting') return run.closing;
  Object.assign(run.login, { state, finishedAt: new Date().toISOString(), ...(error ? { error } : {}) });
  clearTimeout(run.timer); clearTimeout(run.poll); clearTimeout(run.hint);
  if (active.get(run.login.provider) === run.login.id) active.delete(run.login.provider);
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
/** Stop every sign-in under way (server shutdown): its child would otherwise outlive the server by up to five minutes. */
export async function stopAgentLogins(): Promise<void> {
  await Promise.all([...active.values()].map((id) => cancelAgentLogin(id).catch(() => undefined)));
}
export async function cancelAgentLogin(id: string): Promise<AgentLogin | undefined> {
  const run = runs.get(id);
  if (run) await finish(run, 'cancelled');
  return getAgentLogin(id);
}

const starts = new Map<CodingProvider, Promise<AgentLogin>>();
export function startAgentLogin(provider: CodingProvider): Promise<AgentLogin> {
  const result = (starts.get(provider) ?? Promise.resolve()).catch(() => {}).then(() => startLogin(provider));
  starts.set(provider, result);
  return result;
}

async function startLogin(provider: CodingProvider): Promise<AgentLogin> {
  const previous = active.get(provider);
  if (previous) await cancelAgentLogin(previous);
  for (const [id, run] of runs) if (run.login.finishedAt && Date.now() - Date.parse(run.login.finishedAt) > 10 * 60_000) runs.delete(id);
  const run: LoginRun = { login: { id: randomUUID(), provider, state: 'waiting', startedAt: new Date().toISOString() }, close: async () => {} };
  runs.set(run.login.id, run); active.set(provider, run.login.id);
  run.timer = setTimeout(() => { void finish(run, 'failed', 'Sign-in timed out. Start again.'); }, 5 * 60_000);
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
