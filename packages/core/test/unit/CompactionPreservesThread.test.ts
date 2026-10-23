import { describe, expect, test, vi } from 'vitest';

import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';

// These histories are padded with long runs of one character, on which the
// real tokenizer's byte-pair merge is quadratic: ~0.7 s a test here, past the
// 5 s default on a CI runner.
vi.setConfig({ testTimeout: 30_000 });

/**
 * What compaction is *for*: the agent reads the condensed history on its next
 * turn and carries on. These tests assert the things that make that possible —
 * the original task is still reachable, nothing vanishes unaccounted for, and
 * the history still reads oldest → newest — rather than only that the token
 * count went down, which is all the existing compaction tests check.
 */

/** Minimal concrete executor: compaction is inherited from the base class. */
class ProbeExecutor extends BaseLLMExecutor {
  /** Transcripts handed to the summariser, so a test can see if one ran. */
  public summarised: string[] = [];

  constructor(budget: number) {
    super();
    this.tokenTrackingEnabled = true;
    this.setMaxContextSize(budget);
    this.setModel('gpt-4');
  }

  seed(messages: Array<{ role: string; content: string }>): void {
    this.messages = messages.map((m) => ({ ...m })) as typeof this.messages;
  }

  get history(): Array<{ role: string; content: string }> {
    return this.messages as unknown as Array<{ role: string; content: string }>;
  }

  /** Stand in for the summariser LLM: record the input, return a marked summary. */
  protected async summarizeMessages(
    messages: Array<{ role: string; content: string }>,
  ): Promise<{ role: string; content: string }> {
    const labels = messages.map(labelOf).join(',');
    this.summarised.push(labels);
    return { role: 'assistant', content: `[SUMMARY of ${labels}]` };
  }

  async execute(prompt: string): Promise<Response> {
    return { content: `echo: ${prompt}` } as Response;
  }

  async executeStreaming(_prompt: string): Promise<Response> {
    return this.execute('');
  }
}

/** `[m07] body…` -> `m07`. */
function labelOf(message: { content: string }): string {
  return message.content.slice(1, message.content.indexOf(']'));
}

/** A conversation whose every turn is labelled and large enough to overflow. */
function conversation(turns: number, bytesPerTurn = 600): Array<{ role: string; content: string }> {
  const body = 'x'.repeat(bytesPerTurn);
  return Array.from({ length: turns }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `[m${String(i).padStart(2, '0')}] ${i === 0 ? 'THE ORIGINAL TASK ' : ''}${body}`,
  }));
}

describe('compaction keeps the thread the agent is working on', () => {
  test('the original task is still in the history afterwards', async () => {
    const executor = new ProbeExecutor(600);
    executor.seed(conversation(20));

    await executor.condenseContextIfNeeded('carry on');

    const surviving = executor.history.map((m) => m.content).join('\n');
    expect(
      surviving.includes('THE ORIGINAL TASK') || surviving.includes('m00'),
      `the first user message was neither preserved nor summarised.\nHistory now: ${executor.history
        .map(labelOf)
        .join(' ')}`,
    ).toBe(true);
  });

  test('every dropped message is accounted for by a summary', async () => {
    const executor = new ProbeExecutor(600);
    const original = conversation(20);
    executor.seed(original);

    await executor.condenseContextIfNeeded('carry on');

    const kept = new Set(executor.history.filter((m) => !m.content.startsWith('[SUMMARY')).map(labelOf));
    const summarised = new Set(executor.summarised.join(',').split(',').filter(Boolean));
    const lost = original.map(labelOf).filter((l) => !kept.has(l) && !summarised.has(l));

    expect(lost, `messages dropped without ever reaching the summariser: ${lost.join(' ')}`).toEqual([]);
  });

  test('history still reads oldest to newest', async () => {
    const executor = new ProbeExecutor(600);
    const original = conversation(20);
    executor.seed(original);

    await executor.condenseContextIfNeeded('carry on');

    const summaryAt = executor.history.findIndex((m) => m.content.startsWith('[SUMMARY'));
    expect(summaryAt, 'no summary was produced').toBeGreaterThanOrEqual(0);

    // The summary stands in for a contiguous run of the original conversation,
    // so everything kept verbatim before it must be older than that run, and
    // everything after it newer. Anything else and the model reads a restated
    // goal as the newest thing in the context.
    const order = (label: string) => original.findIndex((m) => labelOf(m) === label);
    const summarised = executor.summarised.join(',').split(',').filter(Boolean).map(order);
    const oldest = Math.min(...summarised);
    const newest = Math.max(...summarised);

    const before = executor.history.slice(0, summaryAt).map(labelOf).map(order);
    const after = executor.history.slice(summaryAt + 1).map(labelOf).map(order);
    const shown = executor.history.map((m) => (m.content.startsWith('[SUMMARY') ? '<SUMMARY>' : labelOf(m)));

    expect(
      before.every((i) => i < oldest),
      `messages newer than the summarised run appear before the summary: ${shown.join(' ')}`,
    ).toBe(true);
    expect(
      after.every((i) => i > newest),
      `messages older than the summarised run appear after the summary: ${shown.join(' ')}`,
    ).toBe(true);
  });

  test('compaction never leaves the agent with recent turns and nothing else', async () => {
    const executor = new ProbeExecutor(600);
    executor.seed(conversation(20));

    const before = executor.history.length;
    await executor.condenseContextIfNeeded('carry on');

    const hasSummary = executor.history.some((m) => m.content.startsWith('[SUMMARY'));
    expect(
      hasSummary,
      `history shrank ${before} -> ${executor.history.length} messages with no summary produced: ` +
        `everything before the last few turns was simply discarded.`,
    ).toBe(true);
  });
});

describe('compaction leaves a history the provider will accept', () => {
  /**
   * A conversation of assistant tool_call -> tool result pairs.
   *
   * `trailing` appends a plain assistant turn, which shifts the parity of the
   * whole history by one. Without it a fixed-size window always happens to
   * land on an assistant turn in this shape and the severing never shows up.
   */
  function toolConversation(pairs: number, trailing = false, bytesPerTurn = 600) {
    const body = 'x'.repeat(bytesPerTurn);
    const out: Array<Record<string, unknown>> = [
      { role: 'user', content: `[m00] THE ORIGINAL TASK ${body}` },
    ];
    for (let i = 0; i < pairs; i++) {
      const id = `call_${i}`;
      out.push({
        role: 'assistant',
        content: `[c${String(i).padStart(2, '0')}] calling`,
        tool_calls: [{ id, type: 'function', function: { name: 'probe', arguments: '{}' } }],
      });
      out.push({ role: 'tool', tool_call_id: id, content: `[r${String(i).padStart(2, '0')}] ${body}` });
    }
    if (trailing) out.push({ role: 'assistant', content: `[tail] ${body}` });
    return out as Array<{ role: string; content: string }>;
  }

  // Whether a fixed-size window severs a tool pair depends on how the
  // conversation length lines up with it, so sweep several lengths rather
  // than trusting one fixture to land on the bad boundary.
  test.each([
    [8, false], [9, false], [10, false],
    [8, true], [9, true], [10, true],
  ])('never orphans a tool result (%i pairs, trailing=%s)', async (pairs, trailing) => {
    const executor = new ProbeExecutor(600);
    executor.seed(toolConversation(pairs as number, trailing as boolean));

    await executor.condenseContextIfNeeded('carry on');

    // Anthropic rejects a tool_result whose tool_use is absent, so every
    // surviving result must still be able to name its call.
    const offered = new Set<string>();
    for (const message of executor.history as unknown as Array<Record<string, any>>) {
      for (const call of message.tool_calls ?? []) offered.add(call.id);
      if (message.role === 'tool') {
        expect(
          offered.has(message.tool_call_id),
          `tool result ${message.tool_call_id} survived without its assistant tool_call. ` +
            `History roles: ${(executor.history as any[]).map((m) => m.role).join(' ')}`,
        ).toBe(true);
      }
    }
  });

  test('does not fold the pending prompt into the stored history', async () => {
    const executor = new ProbeExecutor(600);
    executor.seed(conversation(20));

    await executor.condenseContextIfNeeded('THE PENDING PROMPT');

    // The caller appends the prompt itself at dispatch. If compaction also
    // stores it, the model is shown the same instruction twice.
    const occurrences = executor.history.filter((m) =>
      typeof m.content === 'string' && m.content.includes('THE PENDING PROMPT'),
    ).length;
    expect(occurrences, 'the not-yet-sent prompt was written into the history').toBe(0);
  });
});

describe('compaction actually shrinks a history dominated by tool results', () => {
  /**
   * One assistant turn that fires many tool calls, then all their results in
   * a row — the shape a research/indexing agent produces, and the shape that
   * defeated the first version of the tool-pair guard: snapping the cut
   * *backwards* out of a 150-long run of `role:'tool'` messages rewound past
   * the entire conversation, so the tail became everything and compaction
   * removed nothing.
   */
  function fanOutConversation(calls: number, words = 90) {
    // Real words, not a run of one character: BPE collapses `'x'.repeat(n)`
    // into very few tokens, so a filler fixture can quietly sit under the
    // budget and never trigger compaction at all.
    const body = Array.from({ length: words }, (_, i) => `payload${i}`).join(' ');
    const ids = Array.from({ length: calls }, (_, i) => `call_${i}`);
    const out: Array<Record<string, unknown>> = [
      { role: 'user', content: '[m00] THE ORIGINAL TASK' },
      {
        role: 'assistant',
        content: '[fanout] calling everything',
        tool_calls: ids.map((id) => ({
          id,
          type: 'function',
          function: { name: 'probe', arguments: '{}' },
        })),
      },
      ...ids.map((id, i) => ({
        role: 'tool',
        tool_call_id: id,
        content: `[r${String(i).padStart(3, '0')}] ${body}`,
      })),
      { role: 'user', content: '[tail] carry on' },
    ];
    return out as Array<{ role: string; content: string }>;
  }

  test('a long run of tool results is summarised, not carried whole', { timeout: 30_000 }, async () => {
    const executor = new ProbeExecutor(4000);
    const history = fanOutConversation(60);
    executor.seed(history);

    await executor.condenseContextIfNeeded('next');

    expect(
      executor.history.length,
      `history did not shrink: ${history.length} -> ${executor.history.length}. ` +
        `The tool-result run was carried into the tail instead of the summary.`,
    ).toBeLessThan(history.length / 2);
    expect(executor.history.some((m) => m.content.startsWith('[SUMMARY'))).toBe(true);
  });

  test('and the survivors still contain no orphaned tool result', { timeout: 30_000 }, async () => {
    const executor = new ProbeExecutor(4000);
    executor.seed(fanOutConversation(60));

    await executor.condenseContextIfNeeded('next');

    const offered = new Set<string>();
    for (const m of executor.history as unknown as Array<Record<string, any>>) {
      for (const call of m.tool_calls ?? []) offered.add(call.id);
      if (m.role === 'tool') {
        expect(offered.has(m.tool_call_id), `orphaned ${m.tool_call_id}`).toBe(true);
      }
    }
  });

  test('the reported before/after are measured the same way', { timeout: 30_000 }, async () => {
    const executor = new ProbeExecutor(4000);
    executor.seed(fanOutConversation(60));

    const result = await executor.condenseContextIfNeeded('next');

    // A calibrated `originalTokens` against a raw `condensedTokens` conjures a
    // reduction out of the calibration ratio, so a no-op reads as a success.
    const reEstimated = await executor.estimateTokensForMessages(executor.getMessages());
    expect(result.condensedTokens).toBeGreaterThanOrEqual(reEstimated);
    expect(result.condensedTokens).toBeLessThan(result.originalTokens);
  });
});
