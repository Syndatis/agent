import { spawn } from 'node:child_process';

import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import type { AgentAuthStatus, CodingProvider } from '@syndatis-agent/session-view';

import { antigravityAuth } from './antigravity.js';
import { CodexAppServer } from './codex-app-server.js';
import { mistralAgentsAuth } from './mistral-agents.js';

const cache = new Map<CodingProvider, { expires: number; result: Promise<AgentAuthStatus> }>();
export function invalidateAgentAuth(provider: CodingProvider): void { cache.delete(provider); }

export async function claudeAuthJson(signal?: AbortSignal): Promise<Record<string, any>> {
  const command = withParentDeathSignal(process.env.SYNDATIS_CLAUDE_BIN || 'claude', ['auth', 'status', '--json']);
  const child = spawn(command.command, command.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let timer: NodeJS.Timeout | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(new Error('Claude Code auth status cancelled.'));
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      let output = '';
      child.stderr.resume();
      child.stdout.on('data', (chunk) => {
        output += chunk;
        if (output.length > 1_000_000) reject(new Error('Claude Code auth response was too large.'));
      });
      child.once('error', (error: NodeJS.ErrnoException) => reject(new Error(error.code === 'ENOENT' ? 'Claude Code CLI is not on PATH.' : 'Claude Code auth could not start.')));
      child.once('close', (code) => {
        if (code === 127) { reject(new Error('Claude Code CLI is not on PATH.')); return; }
        try { resolve(JSON.parse(output)); } catch { reject(new Error('Claude Code auth status returned no valid JSON.')); }
      });
      timer = setTimeout(() => reject(new Error('Claude Code auth status timed out.')), 10_000);
    });
  } finally { clearTimeout(timer); if (abort) signal?.removeEventListener('abort', abort); await reapChild(child); }
}

export function mapClaudeAuth(data: Record<string, any>): Pick<AgentAuthStatus, 'authenticated' | 'account'> {
  return { authenticated: data.loggedIn === true, account: { email: data.email, organization: data.orgName, plan: data.subscriptionType ?? data.planTier, expiresAt: data.loginExpiresAt } };
}
export function mapCodexAuth(data: Record<string, any>): Pick<AgentAuthStatus, 'authenticated' | 'account'> {
  const account = data.account;
  return { authenticated: account?.type === 'chatgpt' || account?.type === 'apiKey', ...(account ? { account: { email: account.email, organization: account.workspaceName, plan: account.planType, apiKeySource: account.apiKeySource } } : {}) };
}

export interface AgentAuthOptions {
  /** Check now instead of reading the last answer (a check the user asked for). */
  fresh?: boolean;
  /** A key typed into a form and not saved yet (Mistral Agents). Its answer is never cached: it is about that key, not the provider. */
  apiKey?: string;
}

export function getAgentAuth(provider: CodingProvider, options: AgentAuthOptions = {}): Promise<AgentAuthStatus> {
  if (provider === 'mistral-agents' && options.apiKey?.trim()) return mistralAgentsAuth(options.apiKey);
  const hit = cache.get(provider);
  if (!options.fresh && hit && hit.expires > Date.now()) return hit.result;
  const result = (async (): Promise<AgentAuthStatus> => {
    if (provider === 'antigravity') return antigravityAuth();
    if (provider === 'mistral-agents') return mistralAgentsAuth();
    const checkedAt = new Date().toISOString();
    const path = provider === 'codex' ? process.env.SYNDATIS_CODEX_BIN || 'codex' : process.env.SYNDATIS_CLAUDE_BIN || 'claude';
    try {
      let mapped;
      if (provider === 'claude-code') mapped = mapClaudeAuth(await claudeAuthJson());
      else {
        const client = new CodexAppServer();
        try { mapped = mapCodexAuth(await client.request('account/read')); } finally { await client.close(); }
      }
      return { provider, binary: { found: true, path }, ...mapped, checkedAt };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Agent authentication status is unavailable.';
      return { provider, binary: { found: !message.includes('not on PATH'), path, error: message }, authenticated: false, error: message, checkedAt };
    }
  })();
  cache.set(provider, { expires: Date.now() + 20_000, result });
  return result;
}
