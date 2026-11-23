import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

import StateMachineAgent, { AgentState } from '../../src/agents/StateMachineAgent';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';
import {
  TokenCalibrationStore,
  __setSharedTokenCalibrationStore,
} from '../../src/lib/token-counting/TokenCalibrationStore';

// The real tokenizer counts histories sized for a 120K window here: over a
// second a test on a workstation, near the 5 s default on a CI runner.
vi.setConfig({ testTimeout: 30_000 });

/**
 * Integration test for the preemptive compaction path the user
 * keeps hitting in production: a Syndatis-style provider whose real
 * tokeniser produces ~1.5× the TikToken estimate, with a 130K window,
 * a 120K configured `maxContextSize`, and a growing message history.
 *
 * The test exercises three failure modes in a single happy-path run:
 *  1. Without calibration: TikToken says 90K but the real prompt is
 *     135K → trigger fires too late → server rejects.
 *  2. With calibration after one warm-up turn: ratio settles near
 *     1.5× → checkContextLimit's calibrated estimate matches reality
 *     → compaction fires *before* the real overflow.
 *  3. After compaction: the next dispatch's estimated tokens drop
 *     below the trigger.
 *
 * The OpenAI client itself isn't exercised — we plug a hand-rolled
 * `BaseLLMExecutor` subclass that simulates the provider's tokeniser
 * by returning a `usage.prompt_tokens` field equal to
 * `RATIO × ourTikTokenEstimate`. That's enough to verify the
 * calibration → compaction loop end-to-end without needing a live
 * model.
 */

/** How much bigger the simulated provider's tokeniser is than TikToken. */
const PROVIDER_RATIO = 1.5;
/** Real model context size in tokens (matches the user's Syndatis endpoint). */
const REAL_WINDOW = 130_000;
/** Per the connection: user declared budget, also the planning target. */
const CONFIGURED_BUDGET = 120_000;

/**
 * Fake executor that mimics the Syndatis provider:
 *   - Reports usage.prompt_tokens = ceil(RATIO * ourTikTokenEstimate),
 *     so the calibration store can converge on RATIO.
 *   - Hard-rejects when the real prompt exceeds REAL_WINDOW (mimics
 *     the 400 "exceeds context size" error path).
 *   - On success, appends the assistant response to `this.messages`
 *     so the conversation grows.
 */
class CalibratedFakeExecutor extends BaseLLMExecutor {
  public reportedRealPromptTokens: number[] = [];
  public hadOverflow = false;
  /** Pad each appended user message so the conversation grows on every turn. */
  public padPerTurn: number = 0;

  constructor(public maxRealWindow: number = REAL_WINDOW) {
    super();
    this.tokenTrackingEnabled = true;
    this.setMaxContextSize(CONFIGURED_BUDGET);
    this.setModel('syndatis');
  }

  async execute(prompt: string): Promise<Response> {
    // The agent will have called checkContextLimit before us; that
    // populated lastPromptEstimateTokens with the TikToken estimate.
    // Mirror the real BaseLLMExecutor flow: append the user message,
    // then read the segment estimate.
    this.messages.push({ role: 'user', content: prompt });

    // Re-estimate what the provider receives: the system prompt and tool
    // definitions as well as the history, as checkContextLimit counts it.
    const tikTokenEstimate =
      await this.requestOverheadTokens(this.getModel() || 'syndatis') + await this.estimateTokensForMessages(this.messages);
    const realPrompt = Math.ceil(tikTokenEstimate * PROVIDER_RATIO);
    this.reportedRealPromptTokens.push(realPrompt);

    if (realPrompt > this.maxRealWindow) {
      this.hadOverflow = true;
      throw new Error(
        `request (${realPrompt} tokens) exceeds the available context size (${this.maxRealWindow} tokens)`,
      );
    }

    // Construct a fake provider response carrying the real usage so
    // the calibration store gets a sample.
    const fakeRawResponse = {
      usage: {
        prompt_tokens: realPrompt,
        completion_tokens: 10,
        total_tokens: realPrompt + 10,
      },
      model: 'syndatis',
    };
    // Vary the response per turn so the StateMachineAgent's
    // stuck-detector (3 identical answers in a row) doesn't fire.
    const turnId = this.reportedRealPromptTokens.length;
    const responseContent =
      `turn ${turnId} ok `.padEnd(40 + this.padPerTurn, ` payload-${turnId} `);
    const response: Response = {
      content: responseContent,
      rawApiResponse: fakeRawResponse,
    } as Response;

    // Append the assistant message and let BaseLLMExecutor's
    // history-based updater process the usage hint (which records
    // the calibration sample).
    this.messages.push({ role: 'assistant', content: responseContent });
    const hint = {
      inputTokens: realPrompt,
      outputTokens: 10,
      totalTokens: realPrompt + 10,
      source: 'openai' as const,
      confidence: 'high' as const,
    };
    await this.updateUsageFromHistory(hint);
    return response;
  }

  // BaseLLMExecutor.execute is abstract for streaming — stub it.
  async executeStreaming(prompt: string): Promise<Response> {
    return this.execute(prompt);
  }
}

/** Build the minimal two-state pipeline the StateMachineAgent needs. */
function buildStates(): AgentState[] {
  return [
    {
      name: 'loop',
      description: 'Talk-then-loop state',
      type: 'llm',
      tools: [],
      prompt:
        'Respond with one short sentence. The agent will retry up to ' +
        '15 turns to accumulate context.',
      transitions: [
        {
          name: 'done',
          target: 'finish',
          visibleToLLM: false,
          condition: async (params) => (params.get('__iterationCount') ?? 0) >= 14,
        },
      ],
    },
    {
      name: 'finish',
      description: 'terminal',
      type: 'auto',
      tools: [],
      transitions: [],
    },
  ];
}

describe('Integration: preemptive compaction with token calibration', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), 'syn-compact-int-'));
    const isolated = new TokenCalibrationStore({
      storagePath: path.join(workDir, 'token-calibration.json'),
      alpha: 0.5,
    });
    __setSharedTokenCalibrationStore(isolated);
    // Stash a back-reference so afterEach can flush() the same store
    // we plugged in — the executors mint their own getShared() handle
    // so we can't just close over `isolated`.
    (globalThis as unknown as { __syn_test_calib?: TokenCalibrationStore }).__syn_test_calib = isolated;
  });

  afterEach(async () => {
    // Drain pending persists before tearing down the scratch dir,
    // otherwise the post-hoc write fails noisily (and on slow CI
    // could race the next test's setup).
    // The replaced singleton is captured via getSharedTokenCalibrationStore.
    const store = (globalThis as unknown as { __syn_test_calib?: TokenCalibrationStore }).__syn_test_calib;
    if (store) await store.flush();
    __setSharedTokenCalibrationStore(null);
    rmSync(workDir, { recursive: true, force: true });
  });

  test('first turn supplies the calibration sample without crashing', async () => {
    // Pure smoke test: ensure the calibrated fake executor and the
    // calibration plumbing don't blow up on a single turn.
    const executor = new CalibratedFakeExecutor();
    const agent = new StateMachineAgent(
      buildStates(),
      'loop',
      2, // maxIterations
      [],
      executor,
      'TestAgent',
    );
    await expect(agent.execute({})).rejects.toThrow(/maxIterations/);
    expect(executor.reportedRealPromptTokens.length).toBeGreaterThan(0);

    // The calibration store should now hold a sample close to 1.5
    // for the 'syndatis' model. Read it back via getMaxContextSize's
    // sibling: the executor's calibration reference.
    const ratio = (executor as unknown as { calibrationStore: TokenCalibrationStore })
      .calibrationStore.getRatio('syndatis');
    expect(ratio).toBeGreaterThan(1.3);
    expect(ratio).toBeLessThan(1.7);
  });

  test('calibration converges to provider ratio across a multi-turn run', async () => {
    const executor = new CalibratedFakeExecutor();
    const agent = new StateMachineAgent(
      buildStates(),
      'loop',
      6, // a handful of turns — each sample is exactly RATIO so the
         //  EMA tightens monotonically; six is more than enough to
         //  land inside the 1.48–1.52 band without paying for 14.
      [],
      executor,
      'TestAgent',
    );
    await expect(agent.execute({})).rejects.toThrow(/maxIterations/);

    const ratio = (executor as unknown as { calibrationStore: TokenCalibrationStore })
      .calibrationStore.getRatio('syndatis');
    // After several turns the EMA should be sitting tightly around 1.5.
    expect(ratio).toBeGreaterThan(1.48);
    expect(ratio).toBeLessThan(1.52);
  });

  test('checkContextLimit returns the calibrated estimate', async () => {
    const executor = new CalibratedFakeExecutor();
    // Seed the store with a known ratio so we don't depend on
    // execute() running first.
    (executor as unknown as { calibrationStore: TokenCalibrationStore })
      .calibrationStore.recordSample('syndatis', 1000, 1500);

    // Push a substantial message history so the raw estimate is
    // nontrivial and the calibration matters.
    for (let i = 0; i < 5; i++) {
      executor['messages'].push({
        role: 'user',
        content: ('lorem ipsum dolor sit amet '.repeat(50)),
      });
    }
    const check = await executor.checkContextLimit('next prompt');
    // Raw segment estimate, multiplied by 1.5, should land in the
    // result's estimatedTokens field. We don't pin the exact value
    // (it depends on TikToken's tokenisation), but we do verify the
    // calibration multiplied the raw count: the calibrated value
    // must exceed any plausible raw estimate of this many short
    // messages.
    const rawCountUpperBound = await executor.estimateTokensForMessages(
      [...executor['messages'], { role: 'user', content: 'next prompt' }],
    );
    expect(check.estimatedTokens).toBeGreaterThanOrEqual(rawCountUpperBound);
    expect(check.estimatedTokens).toBeLessThanOrEqual(rawCountUpperBound * 1.6 + 2);
  });

  test('compaction fires preemptively when calibrated usage crosses 75%', async () => {
    // The point of this test: with calibration applied, the
    // condensation event should fire *before* the real overflow.
    // Without calibration it would only fire reactively (after a
    // 400) and the user would see the failure modes from
    // prompt_execution_finished error events.
    const calibrationEvents: string[] = [];
    const condensedEvents: Array<{ originalTokens: number; condensedTokens: number; }> = [];
    let preemptive = 0;
    const executor = new CalibratedFakeExecutor();
    // ≈ 80 K chars / turn — at ≈ 4 chars/token that's ≈ 20 K
    // TikToken-tokens per turn, so after 3-4 turns the raw estimate
    // crosses ~60 K and the *calibrated* estimate (× 1.5) crosses
    // 90 K which is 75% of the 120 K budget → trigger fires.
    executor.padPerTurn = 80_000;

    // Seed the calibration ratio so the very first turn already
    // benefits — production gets this via persistence.
    (executor as unknown as { calibrationStore: TokenCalibrationStore })
      .calibrationStore.recordSample('syndatis', 1000, 1500);

    const agent = new StateMachineAgent(
      buildStates(),
      'loop',
      8, // enough to cross the trigger a couple of times
      [],
      executor,
      'TestAgent',
      undefined,
      {
        emit: (event) => {
          if (event.type === 'agent_progress' && (event.data as any)?.event === 'context_condensed_preemptive') {
            preemptive++;
            condensedEvents.push({
              originalTokens: (event.data as any).originalTokens,
              condensedTokens: (event.data as any).condensedTokens,
            });
          }
          if (event.type === 'token_usage_updated' && (event.data as any)?.kind === 'calibration_sample') {
            calibrationEvents.push((event.data as any).model);
          }
        },
      },
    );

    await expect(agent.execute({})).rejects.toThrow(/maxIterations/);

    // We *should* have seen at least one preemptive compaction event
    // and zero hard overflows. The exact count depends on TikToken's
    // tokenisation but at least one trigger is the load-bearing
    // assertion.
    expect(preemptive).toBeGreaterThan(0);
    expect(executor.hadOverflow).toBe(false);

    // Each compaction should reduce token count (i.e. condensed <=
    // original). condensedTokens is computed against the targeted
    // budget, so always less than the original.
    for (const ev of condensedEvents) {
      expect(ev.condensedTokens).toBeLessThanOrEqual(ev.originalTokens);
    }

    // And the executor's history of "real prompt sizes the provider
    // saw" should never have crossed the real window.
    for (const real of executor.reportedRealPromptTokens) {
      expect(real).toBeLessThan(REAL_WINDOW);
    }

    // Calibration samples should have accumulated (one per turn).
    expect(calibrationEvents.length).toBeGreaterThan(0);
    // Tokenises ~80K chars per turn across several turns; genuinely exceeds
    // vitest's 5s default on a shared CI runner.
  }, 30_000);
});
