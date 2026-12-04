import { describe, expect, it } from 'vitest';

import { TikTokenService } from '../../src/lib/token-counting/TikTokenService.js';

/**
 * Regression: js-tiktoken's bytePairMerge is quadratic in the length of a
 * single regex piece, so a giant delimiter-free run (data URI / minified JS
 * inside fetched web content) can block the event loop for hours.
 * countTokens must stay bounded on ANY input.
 */
/**
 * CPU milliseconds this process has spent since `start`. The bounds below are
 * on CPU, not wall-clock time: on a heavily loaded machine the 2M blob can
 * take many times its idle wall-clock time, while a real regression (hours)
 * blows through a CPU bound either way.
 */
function cpuMsSince(start: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

// The 2M blob takes ~8 s of CPU on a fast machine and ~12 s on a CI runner. The
// regression this guards against takes hours, so the bound only has to sit well
// below that.
const CPU_BUDGET_MS = 30_000;

describe('TikTokenService — pathological inputs stay bounded', () => {
  const svc = new TikTokenService();

  it('a multi-megabyte delimiter-free blob counts in bounded time', async () => {
    // 2M chars, no whitespace: one giant BPE piece before the fix.
    const blob = 'A'.repeat(2_000_000);
    const started = process.cpuUsage();
    const tokens = await svc.countTokens(blob, 'gpt-4');
    expect(tokens).toBeGreaterThan(100_000); // sane magnitude for 2M chars
    expect(cpuMsSince(started)).toBeLessThan(CPU_BUDGET_MS); // was effectively infinite
    // The harness budget must exceed the assertion budget above by more than
    // a loaded machine stretches it, or vitest kills the test before the
    // bound is ever evaluated.
  }, 120_000);

  it('a large base64-like payload counts in bounded time', async () => {
    const b64 = Buffer.from(
      Array.from({ length: 300_000 }, (_, i) => i % 251),
    ).toString('base64'); // ~400k chars, no delimiters
    const started = process.cpuUsage();
    const tokens = await svc.countTokens(b64, 'gpt-4');
    expect(tokens).toBeGreaterThan(50_000);
    expect(cpuMsSince(started)).toBeLessThan(CPU_BUDGET_MS);
  }, 120_000);

  it('normal prose still counts accurately (chunking noise is negligible)', async () => {
    const prose = 'The quick brown fox jumps over the lazy dog. '.repeat(200); // ~9k chars
    const tokens = await svc.countTokens(prose, 'gpt-4');
    // ~10 tokens per sentence × 200 — allow generous slack either way.
    expect(tokens).toBeGreaterThan(1_500);
    expect(tokens).toBeLessThan(2_800);
  });
});
