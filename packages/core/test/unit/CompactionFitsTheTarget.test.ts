/**
 * A compaction has to reach its target. A long chat (2026-10-11) carried
 * 1.3M tokens against a 1M window: the trigger measured with the calibrated
 * counter, but the planner costed messages at content-length / 4 — no tool
 * calls, no calibration — so the whole history "fit" the 524K target. Five
 * compactions removed ~60 tokens each, and the provider then refused every
 * turn with a 400 nothing recognised as an overflow.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

  test('reasoning counts, in every turn: it is all sent back', async () => {
    // Uncounted, 1.9M characters of it read as half the window while the
    // provider counted a full one and refused every turn.
    const tokens = new TikTokenService();
    const thinking = 'step by step '.repeat(500);
    const withIt = [{ role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1', thinking }, { role: 'user', content: 'q2' }] as Message[];
    const without = [{ role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'q2' }] as Message[];
    expect(await tokens.countTokensForMessages(withIt, MODEL)).toBeGreaterThan(
      (await tokens.countTokensForMessages(without, MODEL)) + 1000,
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

/** A chat of `turns` user turns, each a request, a reasoned tool call, its result and an answer. */
function chatOfTurns(turns: number): Message[] {
  const messages: Message[] = [];
  for (let t = 1; t <= turns; t++) {
    messages.push({ role: 'user', content: t === 1 ? 'Optimise the GEMV kernel.' : `Turn ${t}: carry on.` } as Message);
    messages.push({
      role: 'assistant', content: '', thinking: `plan for turn ${t} `.repeat(200),
      tool_calls: [{ id: `t${t}`, name: 'shell_exec', arguments: { command: `bench --turn ${t}` } }],
    } as Message);
    messages.push({ role: 'tool', tool_call_id: `t${t}`, content: `turn ${t} result ${'measured '.repeat(450)}` } as Message);
    messages.push({ role: 'assistant', content: `Turn ${t} done.` } as Message);
  }
  return messages;
}

describe('compaction keeps the opening, a summary and the last few turns', () => {
  test('the rest goes to the history file, which the summary names', async () => {
    const probe = new Probe(2_000_000);
    const file = join(dir, 'history', 'sess_x.md');
    probe.setHistoryArchivePath(file);
    probe.seed(chatOfTurns(10));

    // Ample room: the tail is still only the last three turns.
    const result = await probe.condenseContextIfNeeded('', { targetTokenLimit: Math.floor((await probe.checkContextLimit()).estimatedTokens * 0.9) });

    expect(result.condensingApplied).toBe(true);
    const history = probe.getMessages();
    expect(history[0].content).toBe('Optimise the GEMV kernel.');
    const summary = String(history[1].content);
    expect(summary).toMatch(/^\[Compacted conversation history/);
    expect(summary).toContain(`is in ${file}, messages #1–#28`);
    expect(history.slice(2).filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['Turn 8: carry on.', 'Turn 9: carry on.', 'Turn 10: carry on.']);
    expect(history[2].content).toBe('Turn 8: carry on.');

    const recorded = readFileSync(file, 'utf8');
    expect(recorded).toContain('### #1 · user\n\nOptimise the GEMV kernel.');
    expect(recorded).toContain('### #28 · assistant');
    expect(recorded).toContain('<reasoning>\nplan for turn 7');
    expect(recorded).toContain('→ tool call `shell_exec` (t7)');
    expect(recorded).toContain('### #27 · tool result (t7)');
    expect(recorded).not.toContain('Turn 8: carry on.');
  });

  test('fewer turns when three do not fit, and the summariser sees what each step called', async () => {
    const probe = new Probe(2_000_000);
    probe.setHistoryArchivePath(join(dir, 'h.md'));
    probe.seed(chatOfTurns(6));
    const oneTurn = await new TikTokenService().countTokensForMessages(chatOfTurns(1), MODEL);

    // Room for two turns and the summary's reserve (1,800), in the provider's tokens.
    await probe.condenseContextIfNeeded('', { targetTokenLimit: Math.ceil((oneTurn * 2.5 + 1_800) * RATIO) });

    const users = probe.getMessages().slice(2).filter((m) => m.role === 'user').map((m) => m.content);
    expect(users).toEqual(['Turn 5: carry on.', 'Turn 6: carry on.']);
    expect(probe.summaries[0]).toContain('→ shell_exec({"command":"bench --turn 2"})');
  });

  test('one long turn keeps its last few steps, with no result cut from its call', async () => {
    const probe = new Probe(2_000_000);
    probe.setHistoryArchivePath(join(dir, 'h.md'));
    const steps = chatOfTurns(1).slice(0, 1);
    for (let i = 0; i < 30; i++) {
      steps.push({ role: 'assistant', content: '', tool_calls: [{ id: `s${i}`, name: 'fs_read', arguments: { path: `f${i}` } }] } as Message);
      steps.push({ role: 'tool', tool_call_id: `s${i}`, content: `file ${i} ${'contents '.repeat(330)}` } as Message);
    }
    probe.seed(steps);

    await probe.condenseContextIfNeeded('', { targetTokenLimit: Math.floor((await probe.checkContextLimit()).estimatedTokens * 0.9) });

    const tail = probe.getMessages().slice(2);
    expect(tail.filter((m) => m.role === 'assistant')).toHaveLength(6);
    expect(tail[0].role).toBe('assistant');
    expect((tail[0] as { tool_calls?: Array<{ id: string }> }).tool_calls?.[0].id).toBe('s24');
  });

  test('a later compaction appends to the same file, numbering on, without recording the earlier summary', async () => {
    const probe = new Probe(2_000_000);
    const file = join(dir, 'h.md');
    probe.setHistoryArchivePath(file);
    probe.seed(chatOfTurns(5));
    const target = async () => ({ targetTokenLimit: Math.floor((await probe.checkContextLimit()).estimatedTokens * 0.9) });
    await probe.condenseContextIfNeeded('', await target());
    probe.seed([...probe.getMessages(), ...chatOfTurns(4).slice(4).map((m) => ({ ...m }))]);

    await probe.condenseContextIfNeeded('', await target());

    const recorded = readFileSync(file, 'utf8');
    expect(recorded.match(/^## Compaction at /gm)).toHaveLength(2);
    expect(recorded.match(/^### #(\d+) /gm)!.map((h) => Number(h.slice(5)))).toEqual(Array.from({ length: recorded.match(/^### #/gm)!.length }, (_, i) => i + 1));
    expect(recorded).not.toContain('[Compacted conversation history');
    expect(String(probe.getMessages()[1].content)).toMatch(/messages #9–#\d+ \(#1 is the opening request; #1–#8 are what earlier compactions moved there\)/);
  });

  test('only the opening request and the newest exchange: not compacted, and no file written', async () => {
    // Nothing lies between them to summarise; reporting a compaction would claim a change.
    const probe = new Probe(2_000_000);
    const file = join(dir, 'h.md');
    probe.setHistoryArchivePath(file);
    probe.seed([
      { role: 'user', content: 'Read the log.' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'r', name: 'fs_read', arguments: { path: 'run.log' } }] },
      { role: 'tool', tool_call_id: 'r', content: 'line '.repeat(20_000) },
    ] as Message[]);

    const result = await probe.condenseContextIfNeeded('', { targetTokenLimit: (await probe.checkContextLimit()).estimatedTokens - 1 });

    expect(result.condensingApplied).toBe(false);
    expect(probe.getMessages()).toHaveLength(3);
    expect(existsSync(file)).toBe(false);
  });

  test('an executor with no file named writes beside the working directory default, here the test override', async () => {
    const probe = new Probe(2_000_000);
    probe.seed(chatOfTurns(5));
    await probe.condenseContextIfNeeded('', { targetTokenLimit: Math.floor((await probe.checkContextLimit()).estimatedTokens * 0.9) });
    const named = /is in (\S+), messages/.exec(String(probe.getMessages()[1].content))![1];
    expect(named.startsWith(process.env.SYNDATIS_HISTORY_DIR!)).toBe(true);
    expect(existsSync(named)).toBe(true);
  });
});
