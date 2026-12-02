/**
 * A coding-agent connection's status: whether the agent is found and ready,
 * its plan usage and a sign-in from the editor, where the agent has them
 * (Claude Code and Codex; Antigravity signs in with `agy` in a terminal, and
 * Mistral Agents takes an API key).
 *
 * Signing in runs on the server (the CLI lives there). It hands back a link
 * to open and often a code to enter; this opens the link, shows the code and
 * waits for the login to leave `waiting`, cancelling it on the server when
 * the user cancels here.
 */
import { agentName, agentReportsUsage, agentSignsInHere, type AgentLogin, type AgentStatusReport } from '@syndatis-agent/session-view';
import * as vscode from 'vscode';

import type { ConnectionConfig } from '../api/types';
import { showError } from '../log';
import type { ServerLink } from '../server-link';
import { isCodingProvider } from '../session-capabilities';

import { openLink } from './session-actions';

const LOGIN_POLL_MS = 2_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;

/** The status as lines: the binary, the account, each usage window. */
export function describeAgentStatus(report: AgentStatusReport): string[] {
  const { auth, usage } = report;
  const lines: string[] = [];
  // Mistral Agents runs in a Python helper (uv) and takes a key, not a sign-in.
  const helper = auth.provider === 'mistral-agents';
  lines.push(
    auth.binary.found
      ? `${helper ? 'Helper' : 'CLI'}: ${auth.binary.version ?? 'found'}${auth.binary.path ? ` (${auth.binary.path})` : ''}`
      : `${helper ? 'Helper' : 'CLI'} not found${auth.binary.error ? `: ${auth.binary.error}` : ''}`,
  );
  if (auth.authenticated) {
    const account = auth.account;
    const who = [account?.email, account?.organization].filter(Boolean).join(', ');
    lines.push(`${helper ? 'API key available' : `Signed in${who ? ` as ${who}` : ''}`}${account?.plan ? ` · ${account.plan}` : ''}${account?.apiKeySource ? ` · key from ${account.apiKeySource}` : ''}`);
  } else {
    const why = auth.error ?? (auth.provider === 'antigravity' ? 'sign in with agy in a terminal on the server' : undefined);
    lines.push(`${helper ? 'No API key' : 'Not signed in'}${why ? `: ${why}` : ''}`);
  }
  if (usage) {
    if (!usage.available) lines.push(`Usage: unavailable${usage.error ? ` (${usage.error})` : ''}`);
    for (const w of usage.windows) {
      lines.push(`${w.label}: ${Math.round(w.percent)}% used${w.resetsAt ? `, resets ${new Date(w.resetsAt).toLocaleString()}` : ''}`);
    }
    if (usage.credits) lines.push(`Credits: ${usage.credits.unlimited ? 'unlimited' : usage.credits.balance ?? 'unknown'}`);
  }
  return lines;
}

export async function showAgentStatus(link: ServerLink, connection: ConnectionConfig | undefined): Promise<void> {
  const client = await link.requireClient();
  if (!client || !connection) return;
  if (!isCodingProvider(connection.provider)) {
    vscode.window.showInformationMessage(`“${connection.name}” is not a coding-agent connection.`);
    return;
  }
  const name = agentName(connection.provider);
  let report: AgentStatusReport;
  try {
    report = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Asking ${name} for its status…` },
      () => client.getAgentStatus(connection.id, { usage: agentReportsUsage(connection.provider) }),
    );
  } catch (err) {
    showError(`read the ${name} status`, err);
    return;
  }
  // The server starts a sign-in for Claude Code and Codex only; the others have their own, said in the detail above.
  const actions = !agentSignsInHere(connection.provider)
    ? []
    : report.login?.state === 'waiting'
      ? ['Continue Signing In', 'Cancel Sign-in']
      : report.auth.authenticated
        ? ['Sign In Again']
        : ['Sign In'];
  const pick = await vscode.window.showInformationMessage(
    `${name} · ${connection.name}`,
    { modal: true, detail: describeAgentStatus(report).join('\n') },
    ...actions,
  );
  if (!pick) return;
  if (pick === 'Cancel Sign-in' && report.login) {
    await client.cancelAgentLogin(connection.id, report.login.id).catch((err: unknown) => showError('cancel the sign-in', err));
    return;
  }
  await signIn(link, connection, pick === 'Continue Signing In' ? report.login : undefined);
}

async function signIn(link: ServerLink, connection: ConnectionConfig, existing?: AgentLogin): Promise<void> {
  const client = await link.requireClient();
  if (!client) return;
  const name = agentName(connection.provider);
  let login: AgentLogin;
  try {
    login = existing ?? (await client.startAgentLogin(connection.id));
  } catch (err) {
    showError(`start signing ${name} in`, err);
    return;
  }
  const announce = async (current: AgentLogin): Promise<void> => {
    if (!current.url) return;
    const pick = await vscode.window.showInformationMessage(
      `Sign ${name} in: open the link${current.code ? ` and enter the code ${current.code}` : ''}.`,
      'Open Link',
      ...(current.code ? ['Copy Code'] : []),
    );
    if (pick === 'Open Link') await openLink(current.url);
    if (pick === 'Copy Code' && current.code) {
      await vscode.env.clipboard.writeText(current.code);
      await openLink(current.url);
    }
  };
  let announced = false;
  const final = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Signing ${name} in…`, cancellable: true },
    async (_progress, token) => {
      const deadline = Date.now() + LOGIN_TIMEOUT_MS;
      let current = login;
      while (current.state === 'waiting' && Date.now() < deadline) {
        if (token.isCancellationRequested) {
          return client.cancelAgentLogin(connection.id, current.id).catch(() => current);
        }
        if (!announced && current.url) {
          announced = true;
          void announce(current);
        }
        await new Promise((resolve) => setTimeout(resolve, LOGIN_POLL_MS));
        current = await client.getAgentLogin(connection.id, current.id).catch(() => current);
      }
      return current;
    },
  );
  switch (final.state) {
    case 'succeeded':
      vscode.window.showInformationMessage(`${name} is signed in.`);
      return;
    case 'cancelled':
      vscode.window.setStatusBarMessage('Sign-in cancelled.', 4000);
      return;
    case 'failed':
      vscode.window.showErrorMessage(`Syndatis: signing ${name} in failed — ${final.error ?? final.message ?? 'no reason given'}`);
      return;
    default:
      vscode.window.showWarningMessage(`Signing ${name} in is still waiting; check again from the connection's menu.`);
  }
}

