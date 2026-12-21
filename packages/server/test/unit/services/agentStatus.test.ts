import { query } from '@anthropic-ai/claude-agent-sdk';

import { getAgentAuth, invalidateAgentAuth, mapClaudeAuth, mapCodexAuth } from '../../../src/services/agent/status.js';
import { getAgentUsage, invalidateAgentUsage, mapClaudeUsage, mapCodexUsage } from '../../../src/services/agent/usage.js';
import { resetVibeProbe } from '../../../src/services/agent/vibe.js';
import { fakeVibe } from '../../fixtures/vibe-test.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); invalidateAgentAuth('claude-code'); invalidateAgentUsage('claude-code'); });

test('maps signed-out and both Codex account kinds without inventing authentication', () => {
  expect(mapCodexAuth({ account: null }).authenticated).toBe(false);
  expect(mapCodexAuth({ account: { type: 'apiKey' } }).authenticated).toBe(true);
  expect(mapCodexAuth({ account: { type: 'chatgpt', planType: 'pro' } })).toMatchObject({ authenticated: true, account: { plan: 'pro' } });
  expect(mapClaudeAuth({ loggedIn: true, subscriptionType: 'max', orgName: 'Organization' })).toMatchObject({ authenticated: true, account: { plan: 'max', organization: 'Organization' } });
});

test('maps Codex windows, reset seconds and credits', () => {
  expect(mapCodexUsage({ rateLimits: { planType: 'pro', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1000 }, secondary: { usedPercent: 42, windowDurationMins: 10080 }, credits: { unlimited: false, balance: '2' } } })).toMatchObject({ available: true, plan: 'pro', windows: [{ label: '5-hour window', percent: 12, resetsAt: new Date(1000000).toISOString() }, { label: '7-day window', percent: 42 }], credits: { unlimited: false, balance: '2' } });
});

test('maps Claude limits and older windows, preserves unavailable status', () => {
  expect(mapClaudeUsage({ rate_limits_available: true, rate_limits: { limits: [{ kind: 'five_hour', percent: 93, severity: 'critical', scope: { model: { display_name: 'Opus' } } }] } })).toMatchObject({ available: true, windows: [{ percent: 93, severity: 'critical', scope: 'Opus' }] });
  expect(mapClaudeUsage({ rate_limits: { five_hour: { utilization: 10 }, seven_day: { utilization: 20 } } }).windows).toHaveLength(2);
  expect(mapClaudeUsage({ rate_limits_available: false }).available).toBe(false);
});

test('Claude usage holds input open, caches and closes its query', async () => {
  const close = vi.fn();
  vi.mocked(query).mockReturnValue({ usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({ rate_limits: { five_hour: { utilization: 8 } } }), close } as never);
  expect((await getAgentUsage('claude-code')).available).toBe(true);
  await getAgentUsage('claude-code');
  expect(query).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledOnce();
});

test('missing Claude binary is safe and cached', async () => {
  vi.stubEnv('SYNDATIS_CLAUDE_BIN', '/nonexistent/syndatis-test-claude');
  const auth = await getAgentAuth('claude-code');
  expect(auth).toMatchObject({ authenticated: false, binary: { found: false }, error: 'Claude Code CLI is not on PATH.' });
  expect(await getAgentAuth('claude-code')).toBe(auth);
});

test('a fresh Vibe check probes again while a plain read reuses both caches', async () => {
  const fake = fakeVibe();
  resetVibeProbe();
  try {
    const probes = () => fake.requests().filter(({ method }) => method === 'initialize').length;
    await getAgentAuth('mistral-agents');
    await getAgentAuth('mistral-agents');
    expect(probes()).toBe(1);
    await getAgentAuth('mistral-agents', { fresh: true });
    expect(probes()).toBe(2);
  } finally {
    invalidateAgentAuth('mistral-agents'); resetVibeProbe(); fake.close();
  }
});
