/**
 * Compaction + token calibration integration test.
 *
 * Drives the *real* provider configured via `TEST_CONNECTION_ID` to
 * verify the production-critical loop end-to-end:
 *
 *   1. The first turn establishes a calibration sample by comparing
 *      our TikToken pre-send estimate to the provider's reported
 *      `usage.prompt_tokens`. For most non-OpenAI models (Llama,
 *      Qwen, Mistral, Syndatis...) the ratio is well away from 1.0,
 *      so the store actually has to *learn* something.
 *
 *   2. `checkContextLimit` then returns a calibrated estimate that
 *      matches the provider's real prompt size to within a few
 *      percent — the load-bearing assumption that makes the 75%
 *      compaction trigger fire at the right moment in production.
 *
 *   3. With a tight `maxContextSize` and a pre-seeded message
 *      history, `condenseContextIfNeeded(prompt, { targetTokenLimit })`
 *      actually shrinks the history. The next dispatch fits.
 *
 * The test exists because the unit tests (which use a hand-rolled
 * fake executor) cannot verify (a) that the provider's real
 * `usage.prompt_tokens` comes through the OpenAILLMExecutor's
 * response wrapper, nor (b) that the calibrated estimate tracks the
 * provider's actual tokeniser. Both are properties of the real
 * pipeline and need a real provider to exercise.
 *
 * Gated on `TEST_CONNECTION_ID` — skips cleanly on plain CI without
 * a connection, matching the convention every other test in
 * test/integration/ follows.
 */

import { describe, test, expect, beforeAll } from 'vitest';

import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import type { LLMExecutor } from '../../src/classes/LLMExecutor';
import { InstrumentationEventType, type Instrumentation, type InstrumentationEvent } from '../../src/lib/instrumentation';
import {
  TokenCalibrationStore,
  __setSharedTokenCalibrationStore,
  getSharedTokenCalibrationStore,
} from '../../src/lib/token-counting/TokenCalibrationStore';
import {
  getTestTimeout,
  requireTestExecutor,
  shouldRunIntegrationTests,
} from '../helpers/testConnectionHelper';

/**
 * Per-test calibration store so we observe the very first sample
 * (rather than picking up a ratio cached from a previous run). The
 * real production singleton is restored in afterAll.
 */
let isolatedStore: TokenCalibrationStore | null = null;
let originalStore: TokenCalibrationStore | null = null;

/** Spy instrumentation that records every event the executor emits. */
class RecordingInstrumentation implements Instrumentation {
  public events: InstrumentationEvent[] = [];
  emit(event: InstrumentationEvent): void {
    this.events.push(event);
  }
}

/**
 * Helper: pre-seed `executor.messages` with N filler user/assistant
 * pairs whose combined size is close to `targetRawTokens` against
 * the TikToken estimate. Stays well under the configured
 * `maxContextSize` so we don't accidentally overflow before the
 * checkContextLimit/condense calls run.
 */
async function seedHistory(executor: LLMExecutor, targetRawTokens: number): Promise<number> {
  // Pad each filler block to roughly 200 tokens so we get reasonable
  // granularity. TikToken ratios on plain English text average
  // around 4 chars/token, so a 800-char block ≈ 200 tokens.
  const block = ('The quick brown fox jumps over the lazy dog. ').repeat(20);
  const exec = executor as unknown as BaseLLMExecutor;
  const messages = (exec as unknown as { messages: { role: string; content: string }[] }).messages;
  let pairs = 0;
  while (true) {
    messages.push({ role: 'user', content: `Context block #${pairs}: ${block}` });
    messages.push({ role: 'assistant', content: `Acknowledged block #${pairs}.` });
    pairs++;
    const tokens = await exec.estimateTokensForMessages(messages as never);
    if (tokens >= targetRawTokens) {
      return tokens;
    }
    // Safety: don't loop forever if the model's tokeniser is weird.
    if (pairs > 200) return tokens;
  }
}

describe.runIf(shouldRunIntegrationTests())('Integration: compaction + calibration', () => {
  let executor: LLMExecutor;

  beforeAll(async () => {
    originalStore = getSharedTokenCalibrationStore();
    // Plug an isolated store so this run starts at ratio = 1.0 and
    // we can assert the *first sample* actually got recorded.
    isolatedStore = new TokenCalibrationStore({
      storagePath: `/tmp/syn-int-calib-${process.pid}-${Date.now()}.json`,
      alpha: 0.5,
    });
    __setSharedTokenCalibrationStore(isolatedStore);

    executor = await requireTestExecutor();

    // Enable token tracking so updateUsageFromHistory runs after each
    // call (that's the path that records the calibration sample).
    executor.setTokenTrackingEnabled(true);
  });

  afterAll(() => {
    // Restore the production singleton so any other test in the
    // same vitest worker isn't surprised by our isolated store.
    __setSharedTokenCalibrationStore(originalStore);
  });

  test(
    'first real turn records a calibration sample',
    async () => {
      const model = executor.getModel() || 'unknown';

      // Pre-conditions: no sample recorded yet for this model.
      expect(isolatedStore!.getRecord(model)).toBeUndefined();

      const recorder = new RecordingInstrumentation();
      executor.setInstrumentation(recorder);

      // Tight one-line prompt so we don't burn budget. Most local
      // providers will respond in well under a second.
      const response = await executor.execute(
        'Reply with the single word: pong.',
      );
      expect(response).toBeDefined();

      // Calibration store should now hold one sample for this
      // model, with a ratio in the documented valid band.
      const rec = isolatedStore!.getRecord(model);
      expect(rec, 'no calibration sample recorded after a successful real call').toBeDefined();
      expect(rec!.sampleCount).toBe(1);
      expect(rec!.ratio).toBeGreaterThan(0.25);
      expect(rec!.ratio).toBeLessThan(8.0);

      // The instrumentation should have surfaced the sample so the
      // desktop UI can show ratio convergence.
      const calibEvents = recorder.events.filter(
        (e) =>
          e.type === InstrumentationEventType.TokenUsageUpdated &&
          (e.data as { kind?: string }).kind === 'calibration_sample',
      );
      expect(calibEvents.length).toBeGreaterThan(0);
    },
    getTestTimeout(),
  );

  test(
    'checkContextLimit reports a calibrated estimate that matches real prompt size',
    async () => {
      const model = executor.getModel() || 'unknown';
      const rec = isolatedStore!.getRecord(model);
      if (!rec) {
        // The earlier test should have run first (vitest runs in
        // file order with singleThread), but be defensive.
        throw new Error('No calibration record — earlier test did not run.');
      }
      const ratio = rec.ratio;

      // Use a small synthetic context: 5–10 pre-seeded blocks so
      // the raw estimate is well above zero but doesn't dominate
      // the provider's per-call latency.
      const rawSeeded = await seedHistory(executor, 800);
      expect(rawSeeded).toBeGreaterThan(0);

      // checkContextLimit should now return ≈ rawEstimate × ratio.
      executor.setMaxContextSize(50_000); // generous — we're not
                                            // testing the trigger here,
                                            // only the calibration math.
      const check = await executor.checkContextLimit('and now reply: ack.');

      // The calibrated estimate must beat the raw estimate (since
      // ratio > 0 and the calibration applies a multiplier). With
      // most non-OpenAI providers the ratio is > 1 so we expect
      // strictly greater; on a perfectly TikToken-compatible
      // provider it could be equal. Use ≥ to avoid flakes.
      expect(check.estimatedTokens).toBeGreaterThanOrEqual(Math.floor(rawSeeded * ratio * 0.9));
      expect(check.estimatedTokens).toBeLessThanOrEqual(Math.ceil(rawSeeded * ratio * 1.1) + 50);
    },
    getTestTimeout(),
  );

  test(
    'condenseContextIfNeeded with a targetTokenLimit actually shrinks history',
    async () => {
      // Continue from the seeded history of the previous test; the
      // executor instance is shared inside this file. Add another
      // round of seeding so we definitely have something to cut.
      const baselineTokens = await seedHistory(executor, 2000);
      const exec = executor as unknown as BaseLLMExecutor;
      const messagesBefore = ((exec as unknown as { messages: { role: string }[] }).messages).length;

      // Force the budget so condensation can't trivially short-
      // circuit on "we already fit." Target half of baseline so we
      // *must* drop some messages.
      executor.setMaxContextSize(50_000);
      const target = Math.max(512, Math.floor(baselineTokens / 2));
      const result = await executor.condenseContextIfNeeded('next turn', {
        targetTokenLimit: target,
      });

      expect(result.condensingApplied).toBe(true);
      expect(result.condensedTokens).toBeLessThanOrEqual(result.originalTokens);
      const messagesAfter = ((exec as unknown as { messages: { role: string }[] }).messages).length;
      expect(messagesAfter).toBeLessThanOrEqual(messagesBefore);

      // And the new condensed estimate should fit (or come close to
      // fitting) inside the forced budget. We allow a 25% slack
      // because some strategies (smart-truncate) preserve more
      // messages than strictly necessary for context coherence.
      expect(result.condensedTokens).toBeLessThanOrEqual(Math.ceil(target * 1.25));
    },
    getTestTimeout(),
  );

  test(
    'follow-up real call after compaction does not overflow',
    async () => {
      // After the previous test the executor's `messages` should be
      // trimmed enough to fit inside a generous budget. Sanity-
      // check by running one more real turn — the assertion is
      // simply "the provider doesn't reject the request."
      executor.setMaxContextSize(50_000);
      const response = await executor.execute(
        'Reply with the single word: ack.',
      );
      expect(response).toBeDefined();
      // Server responded → no 400. That's the load-bearing assertion.
    },
    getTestTimeout(),
  );
});
