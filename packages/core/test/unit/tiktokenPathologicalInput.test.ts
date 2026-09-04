import { describe, expect, it } from 'vitest';

import { TikTokenService } from '../../src/lib/token-counting/TikTokenService.js';

/**
 * Regression: js-tiktoken's bytePairMerge is quadratic in the length of a
 * single regex piece. A giant delimiter-free run (data URI / minified JS
 * inside fetched web content) made countTokens spin the server's event
 * loop at 100% CPU for over an hour — the process stopped accepting
 * connections entirely. countTokens must stay bounded on ANY input.
 */
describe('TikTokenService — pathological inputs stay bounded', () => {
  const svc = new TikTokenService();

  it('a multi-megabyte delimiter-free blob counts in bounded time', async () => {
    // 2M chars, no whitespace: one giant BPE piece before the fix.
    const blob = 'A'.repeat(2_000_000);
    const started = Date.now();
    const tokens = await svc.countTokens(blob, 'gpt-4');
    const elapsed = Date.now() - started;
    expect(tokens).toBeGreaterThan(100_000); // sane magnitude for 2M chars
    expect(elapsed).toBeLessThan(10_000); // was effectively infinite
    // The harness budget must exceed the assertion budget above, or vitest's
    // 5s default kills the test before the 10s bound is ever evaluated —
    // which made this pass only on machines fast enough to finish in 5s.
  }, 30_000);

  it('a large base64-like payload counts in bounded time', async () => {
    const b64 = Buffer.from(
      Array.from({ length: 300_000 }, (_, i) => i % 251),
    ).toString('base64'); // ~400k chars, no delimiters
    const started = Date.now();
    const tokens = await svc.countTokens(b64, 'gpt-4');
    expect(tokens).toBeGreaterThan(50_000);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it('normal prose still counts accurately (chunking noise is negligible)', async () => {
    const prose = 'The quick brown fox jumps over the lazy dog. '.repeat(200); // ~9k chars
    const tokens = await svc.countTokens(prose, 'gpt-4');
    // ~10 tokens per sentence × 200 — allow generous slack either way.
    expect(tokens).toBeGreaterThan(1_500);
    expect(tokens).toBeLessThan(2_800);
  });
});
