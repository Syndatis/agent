/**
 * A compaction has to reach its target. A long chat (2026-10-11) carried
 * 1.3M tokens against a 1M window: the trigger measured with the calibrated
 * counter, but the planner costed messages at content-length / 4 — no tool
 * calls, no calibration — so the whole history "fit" the 524K target. Five
 * compactions removed ~60 tokens each, and the provider then refused every
 * turn with a 400 nothing recognised as an overflow.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import BaseLLMExecutor, { chunkTranscript } from '../../src/classes/BaseLLMExecutor';
import type { Message, Response } from '../../src/classes/LLMExecutor';
import { TikTokenService } from '../../src/lib/token-counting/TikTokenService';
import { TokenCalibrationStore } from '../../src/lib/token-counting/TokenCalibrationStore';

const MODEL = 'step-test';
const RATIO = 1.8;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'compaction-target-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Compaction inherited as is; the summariser stands in for the provider. */
class Probe extends BaseLLMExecutor {
  summaries: string[] = [];
  failPart?: number;

  constructor(window: number) {
    super();
    this.setMaxContextSize(window);
    this.setModel(MODEL);
    const store = new TokenCalibrationStore({ storagePath: join(dir, 'calibration.json') });
    store.recordSample(MODEL, 1000, 1000 * RATIO);
    this.calibrationStore = store;
  }

  async execute(): Promise<Response> { return { content: '' }; }

  seed(messages: Message[]): void { this.messages = messages; }

  overflow(err: unknown): Promise<boolean> { return this.looksLikeContextOverflow(err); }

  protected async requestCompactionSummary(transcript: string): Promise<string> {
    this.summaries.push(transcript);
    if (this.failPart && transcript.startsWith(`[Part ${this.failPart} of`)) throw new Error('provider down');
    return `S${this.summaries.length}`;
  }
}

/** A coding chat: a request, then rounds whose bulk is a file written through a tool call. */
function codingChat(rounds: number): Message[] {
  const messages: Message[] = [{ role: 'user', content: 'Port the MMB kernels and benchmark them.' } as Message];
  for (let i = 0; i < rounds; i++) {
    messages.push({
      role: 'assistant',
      content: '',
      tool_calls: [{ id: `c${i}`, name: 'fs_write', arguments: { path: `k${i}.cu`, content: `__global__ void k${i}() {}\n`.repeat(300) } }],
    } as Message);
    messages.push({ role: 'tool', tool_call_id: `c${i}`, content: `wrote k${i}.cu; ${'ok '.repeat(600)}` } as Message);
  }
  messages.push({ role: 'assistant', content: 'All kernels written; benchmarking next.' } as Message);
  return messages;
}

describe('compaction reaches its target', () => {
  test("a tool call's arguments count", async () => {
    const tokens = new TikTokenService();
    const call = codingChat(1)[1];
    const bare = { ...call, tool_calls: [] } as Message;
    expect(await tokens.countTokensForMessages([call], MODEL)).toBeGreaterThan(
      (await tokens.countTokensForMessages([bare], MODEL)) + 1000,
    );
  });

  test('when the bulk is in tool calls and the provider counts 1.8× ours', async () => {
    const probe = new Probe(200_000);
    probe.seed(codingChat(40));
    const before = await probe.checkContextLimit();
    const target = Math.floor(before.estimatedTokens / 3);

    const result = await probe.condenseContextIfNeeded('', { targetTokenLimit: target });

    expect(result.condensingApplied).toBe(true);
    expect(result.condensedTokens).toBeLessThanOrEqual(target);
    expect(result.condensedMessageCount).toBeGreaterThan(40);
    const history = probe.getMessages();
    expect(history[0].content).toBe('Port the MMB kernels and benchmark them.');
    expect(String(history[1].content)).toMatch(/^\[Compacted conversation history/);
    expect(history.at(-1)!.content).toBe('All kernels written; benchmarking next.');
  });

  test('a middle bigger than one request is summarised in parts, oldest first, then merged', async () => {
    const probe = new Probe(20_000);
    const lines = Array.from({ length: 30 }, (_, i) => ({ role: 'tool', tool_call_id: `t${i}`, content: `result ${i} ${'x'.repeat(4000)}` }));
    const summary = await (probe as unknown as { summarizeMessages(m: Message[], s: string): Promise<Message> })
      .summarizeMessages(lines as unknown as Message[], 'summarize');
    const parts = probe.summaries.filter((s) => s.startsWith('[Part '));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((p) => Number(/^\[Part (\d+) of/.exec(p)![1]))).toEqual(parts.map((_, i) => i + 1));
    expect(parts[0]).toContain('result 0 ');
    expect(probe.summaries.at(-1)).toMatch(/^\[Summaries of \d+ consecutive parts of one conversation/);
    expect(summary.content).toMatch(new RegExp(`summarised in ${parts.length} parts\\]\\nS${probe.summaries.length}$`));
  });

  test('a part that cannot be summarised keeps an excerpt instead of sinking the rest', async () => {
    const probe = new Probe(20_000);
    probe.failPart = 2;
    const lines = Array.from({ length: 30 }, (_, i) => ({ role: 'tool', tool_call_id: `t${i}`, content: `result ${i} ${'x'.repeat(4000)}` }));
    await (probe as unknown as { summarizeMessages(m: Message[], s: string): Promise<Message> })
      .summarizeMessages(lines as unknown as Message[], 'summarize');
    expect(probe.summaries.at(-1)).toContain('(this part could not be summarised; it began:)');
  });
});

describe('a refused request is compacted for when our estimate is past the window', () => {
  test("StepFun's bare 400, words we know, and a 400 that is not about size", async () => {
    const probe = new Probe(5_000);
    probe.seed(codingChat(10));
    const invalid = Object.assign(new Error('400 The input you provided is invalid'), { status: 400 });
    expect(await probe.overflow(invalid)).toBe(true);
    expect(await probe.overflow(new Error('This model\'s maximum context length is 8192 tokens'))).toBe(true);

    const small = new Probe(5_000_000);
    small.seed(codingChat(1));
    expect(await small.overflow(invalid)).toBe(false);
    expect(await small.overflow(Object.assign(new Error('500 upstream'), { status: 500 }))).toBe(false);
  });
});

describe('chunkTranscript', () => {
  test('keeps order, fills chunks, and splits a line longer than one', () => {
    expect(chunkTranscript(['aaa', 'bbb', 'ccc'], 7)).toEqual(['aaa\nbbb', 'ccc']);
    expect(chunkTranscript(['a', 'x'.repeat(10), 'b'], 4)).toEqual(['a', 'xxxx', 'xxxx', 'xx', 'b']);
    expect(chunkTranscript([], 4)).toEqual(['']);
  });
});
