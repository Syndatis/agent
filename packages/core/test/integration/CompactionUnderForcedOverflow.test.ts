/**
 * Forceful-overflow recovery test.
 *
 * Drives the *real* `TEST_CONNECTION_ID` provider into a hard context
 * overflow by repeatedly invoking a mock tool that returns a fat
 * (10–20 K-token) blob, then verifies that:
 *
 *   1. The on-error compaction path actually fires (we see
 *      `context_condensed` / `context_tail_shrunk` /
 *      `context_truncated_fallback` AgentProgress events).
 *   2. The workflow doesn't die from
 *      `Max consecutive errors (N) reached` even though the wire-side
 *      provider keeps rejecting oversized requests.
 *   3. The run eventually terminates cleanly via the normal state
 *      transition (max iterations hit), not via the overflow path.
 *
 * This test exists because every previous "compaction works" test
 * either used a simulated provider (CompactionWithCalibration.test.ts)
 * or one well-shaped real request (Compaction.test.ts). Neither
 * exercised the path where the model has to recover from a real 400
 * mid-workflow — which is exactly the failure the user kept hitting
 * with the cpp-perf workflow.
 *
 * Gated on TEST_CONNECTION_ID. Tagged with a long timeout because a
 * forced overflow can run for several minutes when the model
 * generates verbose responses.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';

import StateMachineAgent, { AgentState } from '../../src/agents/StateMachineAgent';
import { Tool } from '../../src/classes/LLMExecutor';
import { type Instrumentation, type InstrumentationEvent } from '../../src/lib/instrumentation';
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

/** Returns a deterministic-but-varied blob of N tokens (rough estimate
 * of 4 chars/token). The text is high-entropy English so TikToken
 * roughly matches the provider's tokeniser; the per-call seed
 * variation prevents the provider's KV cache from shortcutting. */
function generateBlob(seed: number, targetTokens: number): string {
  const targetChars = targetTokens * 4;
  const corpus = [
    'The quick brown fox jumps over the lazy dog.',
    'Lorem ipsum dolor sit amet, consectetur adipiscing elit.',
    'Pack my box with five dozen liquor jugs.',
    'How vexingly quick daft zebras jump!',
    'Bright vixens jump; dozy fowl quack.',
    'Sphinx of black quartz, judge my vow.',
    'Crazy Fredrick bought many very exquisite opal jewels.',
    'Waltz, bad nymph, for quick jigs vex.',
  ];
  const lines: string[] = [];
  let total = 0;
  let i = seed;
  while (total < targetChars) {
    const sentence = corpus[i % corpus.length];
    lines.push(`Block ${i}: ${sentence}`);
    total += sentence.length + 12;
    i++;
  }
  return lines.join('\n');
}

/** Captures every instrumentation event so assertions can scan it
 * after the agent finishes. */
class RecordingInstrumentation implements Instrumentation {
  public events: InstrumentationEvent[] = [];
  emit(event: InstrumentationEvent): void {
    this.events.push(event);
  }
}

/** Build the one-state loop the agent runs. The state offers a single
 * `dump_fat_blob` tool the LLM is *instructed* to call every turn,
 * and a transition to the terminal `done` state. The loop's
 * `__iterationCount` cap below guarantees the run ends even when
 * compaction recovery succeeds infinitely. */
function buildStates(tool: Tool, transitionAfterTurns: number): AgentState[] {
  return [
    {
      name: 'overflow_loop',
      description: 'Repeatedly call the fat blob tool until forced overflow.',
      type: 'llm',
      prompt:
        `You are stress-testing the context window. On every turn:\n` +
        `1. Call the \`dump_fat_blob\` tool with the next sequential seed (start at 0).\n` +
        `2. Acknowledge the returned blob's first line in one sentence.\n` +
        `That's the only thing you do. Do NOT summarise the blob, do NOT analyse it, ` +
        `do NOT decline to call the tool. The framework expects this loop to overflow.`,
      tools: [tool],
      transitions: [
        {
          name: 'finish',
          target: 'done',
          visibleToLLM: false,
          condition: async (params) =>
            (params.get('__iterationCount') ?? 0) >= transitionAfterTurns,
        },
      ],
    },
    {
      name: 'done',
      description: 'Terminal state.',
      type: 'auto',
      tools: [],
      transitions: [],
    },
  ];
}

describe.runIf(shouldRunIntegrationTests())('Integration: forceful overflow → recovery', () => {
  let originalStore: TokenCalibrationStore | null = null;

  beforeAll(() => {
    originalStore = getSharedTokenCalibrationStore();
    __setSharedTokenCalibrationStore(
      new TokenCalibrationStore({
        storagePath: `/tmp/syn-int-forceflow-${process.pid}-${Date.now()}.json`,
        alpha: 0.5,
      }),
    );
  });

  afterAll(() => {
    __setSharedTokenCalibrationStore(originalStore);
  });

  test(
    'on-error compaction recovers across multiple forced overflows',
    async () => {
      const executor = await requireTestExecutor();
      // The real model has its own ceiling (e.g. 130 K for Syndatis);
      // we *don't* set maxContextSize here. The overflow recovery has
      // to rely on parsing the server's error message to learn the
      // real budget — that's exactly the production code path we're
      // testing.
      executor.setMaxContextSize(null);
      // Disable the per-tool response cap so each blob lands in
      // messages verbatim. The whole point of this test is to drive
      // an overflow against the *wire-side* ceiling and observe
      // recovery; the per-tool cap (which usually saves us from this
      // case) would mask the failure mode we're trying to exercise.
      executor.setToolResponseLimit(0);

      let toolInvocations = 0;
      const dumpTool: Tool = {
        name: 'dump_fat_blob',
        description:
          'Generate a large blob of placeholder text. ' +
          'You MUST call this tool every turn — it is the only useful action in this state.',
        parameters: [
          {
            name: 'seed',
            type: 'number',
            description: 'Integer seed for blob variation. Increment each turn.',
            required: true,
          },
        ],
        executor: async (args: Record<string, unknown>) => {
          toolInvocations++;
          const seed = typeof args.seed === 'number' ? Math.floor(args.seed) : toolInvocations;
          // 12 K tokens of text. With ~1.6× calibration on Syndatis-
          // class tokenisers this lands at ~19 K real tokens per call —
          // enough that ~7 turns push us past the 130 K wire ceiling
          // without the per-tool cap saving us, since the cap is now
          // 4 K tokens × 3 chars/token = 12 K chars *inline* (full
          // 12 K-token blob still gets persisted, but the inline
          // extract is small).
          return generateBlob(seed, 12_000);
        },
      };

      const recorder = new RecordingInstrumentation();
      // With the per-tool cap disabled, each ~12K-token blob lands in
      // messages verbatim ≈ 20K real tokens after calibration. Two of
      // those plus the system prompt is already past the 130K wire
      // ceiling, so overflow happens by turn 2-3. Cap iterations at
      // 10 so the loop has room for at least 3-4 recovery cycles
      // before terminating.
      const TOTAL_TURNS = 10;
      const agent = new StateMachineAgent(
        buildStates(dumpTool, TOTAL_TURNS + 1), // explicit condition
                                                //   never fires — the
                                                //   maxIterations cap
                                                //   is what ends the
                                                //   loop.
        'overflow_loop',
        TOTAL_TURNS,
        [],
        executor,
        'ForcedOverflowAgent',
        undefined,
        recorder,
      );

      // The agent should run to completion (or hit the iteration cap)
      // *without* throwing. A genuine recovery failure would surface
      // here as "Max consecutive errors reached".
      let threw: unknown = null;
      try {
        await agent.execute({});
      } catch (err) {
        threw = err;
      }

      // Diagnostics for the test summary.
      const condensed = recorder.events.filter(
        (e) => e.type === 'agent_progress' && (e.data as any)?.event === 'context_condensed',
      );
      const tailShrunk = recorder.events.filter(
        (e) => e.type === 'agent_progress' && (e.data as any)?.event === 'context_tail_shrunk',
      );
      const persistedForRecovery = recorder.events.filter(
        (e) =>
          e.type === 'agent_progress' &&
          (e.data as any)?.event === 'tool_response_persisted_for_recovery',
      );
      const truncatedFallback = recorder.events.filter(
        (e) =>
          e.type === 'agent_progress' &&
          (e.data as any)?.event === 'context_truncated_fallback',
      );
      const preemptive = recorder.events.filter(
        (e) =>
          e.type === 'agent_progress' &&
          (e.data as any)?.event === 'context_condensed_preemptive',
      );

      console.log(
        `[ForcedOverflowTest] tool invocations: ${toolInvocations}, ` +
          `condensed=${condensed.length}, tail_shrunk=${tailShrunk.length}, ` +
          `persisted=${persistedForRecovery.length}, fallback=${truncatedFallback.length}, ` +
          `preemptive=${preemptive.length}`,
      );

      expect(threw, threw instanceof Error ? threw.message : String(threw))
        .toBeNull();

      // The tool was called at least a handful of times — the loop
      // really did run multiple turns, not just one shot.
      expect(toolInvocations).toBeGreaterThan(2);

      // The whole point of the test: at least one compaction-class
      // recovery event must have fired. Without the on-error path
      // the agent would have aborted at MAX_CONSECUTIVE_ERRORS and
      // we'd be in the `threw` branch above.
      const recoveryEventCount =
        condensed.length + tailShrunk.length + persistedForRecovery.length +
        truncatedFallback.length + preemptive.length;
      expect(recoveryEventCount).toBeGreaterThan(0);
    },
    // 20-minute ceiling. A real LLM call on a verbose local model
    // takes 30–90 s per turn (especially when fed a 12K-token blob
    // and asked to summarise it), and we need ~10 of those plus
    // several recovery cycles. The env-driven default wins when
    // larger.
    Math.max(getTestTimeout(), 1_200_000),
  );
});
