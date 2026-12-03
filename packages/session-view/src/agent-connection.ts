import type { CodingProvider } from './workspace.js';

export interface AgentBinaryStatus { found: boolean; path?: string; version?: string; error?: string }
export interface AgentAccountInfo { email?: string; organization?: string; plan?: string;
  apiKeySource?: string; expiresAt?: string }
export interface AgentAuthStatus { provider: CodingProvider; binary: AgentBinaryStatus;
  authenticated: boolean; account?: AgentAccountInfo; error?: string; checkedAt: string }
export interface AgentUsageWindow { label: string; percent: number; resetsAt?: string;
  severity?: 'normal' | 'warning' | 'critical'; scope?: string }
export interface AgentUsage { provider: CodingProvider; available: boolean; plan?: string;
  windows: AgentUsageWindow[]; credits?: { balance?: string; unlimited: boolean };
  error?: string; fetchedAt: string }
export type AgentLoginState = 'waiting' | 'succeeded' | 'failed' | 'cancelled';
export interface AgentLogin { id: string; provider: CodingProvider; state: AgentLoginState;
  url?: string; code?: string; message?: string; startedAt: string; finishedAt?: string; error?: string }
export interface AgentStatusReport { auth: AgentAuthStatus; usage?: AgentUsage; login?: AgentLogin }

/**
 * Whether the server can start this agent's sign-in from a client. Claude Code
 * and Codex can; Antigravity keeps its own sign-in (run in a terminal on the
 * server), and Mistral Agents takes an API key instead of a sign-in.
 */
export function agentSignsInHere(provider: string | undefined): boolean {
  return provider === 'claude-code' || provider === 'codex';
}

/** Whether the agent reports plan usage: Claude Code and Codex do, and Antigravity through its own `/usage`; Mistral Agents does not. */
export function agentReportsUsage(provider: string | undefined): boolean {
  return provider === 'claude-code' || provider === 'codex' || provider === 'antigravity';
}
