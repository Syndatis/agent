import { query } from '@anthropic-ai/claude-agent-sdk';
import { agentName, type AgentUsage, type AgentUsageWindow, type CodingProvider } from '@syndatis-agent/session-view';

import { antigravityUsage } from './antigravity.js';
import { CodexAppServer } from './codex-app-server.js';

const cache = new Map<CodingProvider, { expires: number; result: Promise<AgentUsage> }>();
export function invalidateAgentUsage(provider: CodingProvider): void { cache.delete(provider); }
const iso = (value: unknown): string | undefined => {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const date = new Date(typeof value === 'number' ? value * 1000 : value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
};
const severity = (value: unknown): AgentUsageWindow['severity'] => value === 'warning' || value === 'critical' ? value : 'normal';

export function mapClaudeUsage(data: Record<string, any>): AgentUsage {
  const limits = data.rate_limits ?? {};
  const windows: AgentUsageWindow[] = Array.isArray(limits.limits)
    ? limits.limits.filter((r: any) => typeof r.percent === 'number').map((r: any) => ({ label: r.group || r.kind || 'Plan window', percent: r.percent, resetsAt: iso(r.resets_at), severity: severity(r.severity), scope: r.scope?.model?.display_name }))
    : [['five_hour', '5-hour window'], ['seven_day', '7-day window']].flatMap(([key, label]) => typeof limits[key]?.utilization === 'number' ? [{ label, percent: limits[key].utilization, resetsAt: iso(limits[key].resets_at) }] : []);
  const available = data.rate_limits_available !== false && windows.length > 0;
  return { provider: 'claude-code', available, plan: data.subscription_type, windows, ...(!available ? { error: 'Plan usage is not available for this account.' } : {}), fetchedAt: new Date().toISOString() };
}

export function mapCodexUsage(data: Record<string, any>): AgentUsage {
  const limits = data.rateLimits ?? {};
  const windows = [limits.primary, limits.secondary].filter((r) => typeof r?.usedPercent === 'number').map((r): AgentUsageWindow => {
    const minutes = r.windowDurationMins;
    const label = minutes % 1440 === 0 ? `${minutes / 1440}-day window` : minutes % 60 === 0 ? `${minutes / 60}-hour window` : `${minutes}-minute window`;
    return { label, percent: r.usedPercent, resetsAt: iso(r.resetsAt) };
  });
  return { provider: 'codex', available: windows.length > 0, plan: limits.planType, windows, ...(limits.credits ? { credits: { balance: limits.credits.balance == null ? undefined : String(limits.credits.balance), unlimited: limits.credits.unlimited === true } } : {}), fetchedAt: new Date().toISOString() };
}

async function claudeUsage(): Promise<AgentUsage> {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const abortController = new AbortController();
  let source: ReturnType<typeof query> | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    source = query({ prompt: (async function* () { await hold; })(), options: { abortController, settingSources: [], tools: [], mcpServers: {}, strictMcpConfig: true, persistSession: false, ...(process.env.SYNDATIS_CLAUDE_BIN ? { pathToClaudeCodeExecutable: process.env.SYNDATIS_CLAUDE_BIN } : {}) } });
    const data = await Promise.race([
      source.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { abortController.abort(); reject(new Error('Usage timed out.')); }, 15_000); }),
    ]);
    return mapClaudeUsage(data);
  } finally { clearTimeout(timer); release(); source?.close(); }
}

const ANTIGRAVITY_USAGE_TTL_MS = 5 * 60_000;

export function getAgentUsage(provider: CodingProvider): Promise<AgentUsage> {
  const hit = cache.get(provider);
  if (hit && hit.expires > Date.now()) return hit.result;
  // Mistral Agents draws on the Mistral Vibe CLI's sign-in, not plan usage read here; asking Codex would be the wrong answer, not a fallback.
  if (provider !== 'claude-code' && provider !== 'codex' && provider !== 'antigravity') {
    return Promise.resolve({ provider, available: false, windows: [], error: `${agentName(provider)} does not report plan usage here.`, fetchedAt: new Date().toISOString() });
  }
  // agy's report is a call to Google's backend, and quota moves slowly: asked for at most every five minutes.
  const entry = { expires: Date.now() + (provider === 'antigravity' ? ANTIGRAVITY_USAGE_TTL_MS : 60_000), result: null as unknown as Promise<AgentUsage> };
  entry.result = (async () => {
    try {
      if (provider === 'claude-code') return await claudeUsage();
      if (provider === 'antigravity') {
        const usage = await antigravityUsage();
        // A failure is asked again soon, not on every request, and never in a loop.
        if (!usage.available) entry.expires = Date.now() + 30_000;
        return usage;
      }
      const client = new CodexAppServer();
      try { return mapCodexUsage(await client.request('account/rateLimits/read')); } finally { await client.close(); }
    } catch {
      entry.expires = Date.now() + 10_000;
      return { provider, available: false, windows: [], error: 'Plan usage is unavailable. Check CLI authentication and try again.', fetchedAt: new Date().toISOString() };
    }
  })();
  cache.set(provider, entry);
  return entry.result;
}
