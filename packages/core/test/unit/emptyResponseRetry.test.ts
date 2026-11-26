import BaseLLMExecutor, { EmptyResponseError } from '../../src/classes/BaseLLMExecutor';
import { Message, Response, StreamingChunk } from '../../src/classes/LLMExecutor';
import { repairToolExchanges } from '../../src/lib/history-repair';
import { TokenCalibrationStore, __setSharedTokenCalibrationStore } from '../../src/lib/token-counting/TokenCalibrationStore';

/**
 * A provider that returns whatever the script says, recording how many
 * completions were attempted and what the message history looked like each time.
 *
 * It implements the `performExecute` hook rather than `execute`, which is what
 * real providers do — `execute` is the base class's retry wrapper.
 */
class ScriptedProvider extends BaseLLMExecutor {
  public attempts = 0;
  /** Message-history length observed at the start of each attempt. */
  public readonly historyLengths: number[] = [];

  constructor(private readonly script: Response[]) {
    super();
  }

  protected async performExecute(): Promise<Response> {
    this.historyLengths.push(this.messages.length);
    const response = this.script[Math.min(this.attempts, this.script.length - 1)];
    this.attempts++;
    // Every real provider appends its turn to the history before returning; the
    // retry has to undo that, so the mock must do it too.
    this.messages.push({ role: 'assistant', content: response.content ?? '' });
    return response;
  }

  protected async performExecuteStreaming(
    _prompt: string,
    _chunkHandler: (chunk: StreamingChunk) => void,
  ): Promise<Response> {
    return this.performExecute();
  }

  async registerToolResponse(): Promise<Response> {
    return { content: '' };
  }

  async toResponse(response: unknown): Promise<Response> {
    return response as Response;
  }
}

class TransientProvider extends BaseLLMExecutor {
  attempts = 0;
  historyLengths: number[] = [];
  protected async performExecute(): Promise<Response> {
    this.historyLengths.push(this.messages.length);
    this.messages.push({ role: 'user', content: 'attempt' });
    this.attempts += 1;
    if (this.attempts === 1) throw new Error('Request timed out.');
    return { content: 'recovered' };
  }
}


type Step = 'work-then-empty' | 'empty' | 'answer';

/**
 * A provider whose own tool loop has already run when it returns: an attempt
 * records the prompt, a finished tool round (an edit and its result), and then
 * the reply that followed it. `during` runs after the round, before the reply.
 */
class ToolLoopProvider extends BaseLLMExecutor {
  readonly prompts: string[] = [];
  readonly historyAtStart: Message[][] = [];
  during?: (self: ToolLoopProvider) => Promise<void>;

  constructor(private readonly steps: Step[], private readonly rounds = 1, private readonly resultWords = 60) {
    super();
  }

  history(): Message[] {
    return this.messages;
  }

  async compactTo(targetTokenLimit: number) {
    return this.condenseContextIfNeeded('', { targetTokenLimit });
  }

  async requestOneShot(): Promise<string> {
    return 'Summary: the agent read the files and edited src/file1.ts.';
  }

  protected async performExecute(prompt: string): Promise<Response> {
    this.historyAtStart.push([...this.messages]);
    this.prompts.push(prompt);
    this.messages.push({ role: 'user', content: prompt });
    const step = this.steps[Math.min(this.prompts.length - 1, this.steps.length - 1)];
    if (step === 'answer') {
      this.messages.push({ role: 'assistant', content: 'done' });
      return { content: 'done' };
    }
    if (step === 'work-then-empty') {
      for (let round = 0; round < this.rounds; round++) {
        const id = `call_${this.prompts.length}_${round}`;
        this.messages.push({ role: 'assistant', content: '', tool_calls: [{ id, name: 'fs_edit', arguments: { path: `src/file${this.prompts.length}.ts` } }] });
        this.messages.push({ role: 'tool', tool_call_id: id, content: `{"ok": true, "note": "${'edited '.repeat(this.resultWords)}"}` });
      }
      await this.during?.(this);
    }
    this.messages.push({ role: 'assistant', content: '', thinking: 'reasoning '.repeat(500) });
    return { content: '', thinking: 'reasoning' };
  }
}

const userTexts = (messages: Message[]) =>
  messages.filter((m) => m.role === 'user').map((m) => String(m.content));

const empty: Response = { content: '' };
const blank: Response = { content: '   \n ' };
const real: Response = { content: 'here is the answer' };
const toolOnly: Response = { content: '', tool_calls: [{ name: 'fs_read', arguments: {} }] };

describe('empty-response retry', () => {
  // Compaction reads the shared calibration ratio; keep the user's own file out of it.
  beforeAll(() => {
    __setSharedTokenCalibrationStore(new TokenCalibrationStore({ storagePath: `${process.env.SYNDATIS_HISTORY_DIR}/../calibration.json` }));
  });
  afterAll(() => __setSharedTokenCalibrationStore(null));

  it('does not run a failed turn again: transient retries are per request, inside the provider', async () => {
    // Re-running the turn from its prompt would run its tool rounds again.
    const provider = new TransientProvider();
    provider.setRetryPolicy({
      maxRetries: 1,
      initialDelay: 0,
      maxDelay: 0,
      backoffMultiplier: 1,
      useJitter: false,
    });

    await expect(provider.execute('go')).rejects.toThrow('Request timed out.');
    expect(provider.attempts).toBe(1);
  });
  it('retries an empty completion and returns the first real one', async () => {
    const p = new ScriptedProvider([empty, real]);
    const r = await p.execute('go');
    expect(r.content).toBe('here is the answer');
    expect(p.attempts).toBe(2);
  });

  it('replays from the previous message record rather than stacking blank turns', async () => {
    const p = new ScriptedProvider([empty, empty, real]);
    await p.execute('go');
    // Each attempt started from the same history length: the failed turns were
    // rolled back instead of conditioning the retry on their own emptiness.
    expect(p.historyLengths).toEqual([0, 0, 0]);
    // Only the successful turn survives.
    expect(p.getMessages()).toHaveLength(1);
  });

  it('fails with a clear error after three empty responses', async () => {
    const p = new ScriptedProvider([empty]);
    await expect(p.execute('go')).rejects.toThrow('Provider returned an empty response 3 times');
    await expect(p.execute('go')).rejects.toBeInstanceOf(EmptyResponseError);
    expect(p.attempts).toBe(6); // three per call
  });

  it('treats whitespace-only content as empty', async () => {
    const p = new ScriptedProvider([blank, real]);
    await p.execute('go');
    expect(p.attempts).toBe(2);
  });

  it('accepts a tool-call-only response — that is work, not silence', async () => {
    const p = new ScriptedProvider([toolOnly]);
    const r = await p.execute('go');
    expect(r.tool_calls).toHaveLength(1);
    expect(p.attempts).toBe(1);
  });

  it('does not retry when the run was interrupted', async () => {
    const p = new ScriptedProvider([empty]);
    p.interrupt('user stopped it');
    // An interrupted turn looks empty, but that is a stop, not a provider fault.
    const r = await p.execute('go');
    expect(r).toBeDefined();
    expect(p.attempts).toBe(1);
  });

  it('announces each retry through instrumentation, and only the retries', async () => {
    // A console line is not enough: a dead provider once cost three attempts
    // at ten minutes each with nothing in the transcript until the final
    // error. The final failure is the thrown error, so it is not repeated.
    const events: Array<{ type: string; data: unknown }> = [];
    const p = new ScriptedProvider([empty]);
    p.setInstrumentation({ emit: (e: any) => { events.push(e); } } as any);

    await expect(p.execute('go')).rejects.toBeInstanceOf(EmptyResponseError);

    const notices = events.filter((e) => e.type === 'prompt_execution_error').map((e) => String(e.data));
    expect(notices).toEqual([
      'Provider returned an empty response (attempt 1/3); retrying from the previous message.',
      'Provider returned an empty response (attempt 2/3); retrying from the previous message.',
    ]);
  });

  it('continues from the last answered tool round instead of restarting the turn', async () => {
    const p = new ToolLoopProvider(['work-then-empty', 'answer']);
    const events: Array<{ type: string; data: unknown }> = [];
    p.setInstrumentation({ emit: (e: any) => { events.push(e); } } as any);

    await expect(p.execute('Fix the bug.')).resolves.toMatchObject({ content: 'done' });

    expect(p.prompts[0]).toBe('Fix the bug.');
    expect(p.prompts[1]).toMatch(/^\[recovery\]/);
    expect(p.prompts[1]).toContain('Files written or edited in the steps above: src/file1.ts.');
    // The retry saw the prompt and the finished round, not an empty history.
    expect(p.historyAtStart[1].map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(p.history().map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
    expect(userTexts(p.history()).filter((text) => text === 'Fix the bug.')).toHaveLength(1);
    expect(p.history().some((m) => 'thinking' in m && m.thinking)).toBe(false);
    expect(events.filter((e) => e.type === 'prompt_execution_error').map((e) => String(e.data))).toEqual([
      'Provider returned an empty response (attempt 1/3); continuing from the last completed tool results.',
    ]);
  });

  it('keeps the finished rounds, and no notes or blank turns, when every attempt is empty', async () => {
    const p = new ToolLoopProvider(['work-then-empty', 'empty', 'empty']);
    await expect(p.execute('Fix the bug.')).rejects.toBeInstanceOf(EmptyResponseError);
    expect(p.prompts).toHaveLength(3);
    expect(p.prompts.slice(1).every((prompt) => prompt.startsWith('[recovery]'))).toBe(true);
    expect(p.history().map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
  });

  it('moves the resume point past rounds made after a recovery note', async () => {
    const p = new ToolLoopProvider(['work-then-empty', 'work-then-empty', 'answer']);
    await p.execute('Fix the bug.');
    expect(p.prompts[2]).toContain('src/file1.ts, src/file2.ts');
    expect(userTexts(p.history()).filter((text) => text.startsWith('[recovery]'))).toHaveLength(2);
    expect(repairToolExchanges(p.history())).toMatchObject({ filled: 0, dropped: 0 });
  });

  it('follows the turn through a compaction that kept its prompt', async () => {
    const p = new ToolLoopProvider(['work-then-empty', 'answer'], 2);
    // Nine earlier messages: once compacted, the history is shorter than the
    // turn's old start index, so the retry only finds the turn if it was moved.
    p.getMessages().push({ role: 'user', content: 'An earlier question.' });
    for (let i = 0; i < 4; i++) {
      p.getMessages().push(
        { role: 'assistant', content: `older answer ${i} words `.repeat(400) },
        { role: 'user', content: `older follow-up ${i} words `.repeat(400) },
      );
    }
    p.during = async (self) => { expect((await self.compactTo(3000)).condensingApplied).toBe(true); };

    await p.execute('Fix the bug.');

    const before = p.historyAtStart[1];
    expect(String(before[1].content)).toMatch(/^\[Compacted conversation history/);
    expect(before.slice(2).map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool']);
    expect(before[2].content).toBe('Fix the bug.');
    expect(before).toHaveLength(7);
    expect(p.prompts[1]).toMatch(/^\[recovery\]/);
    expect(repairToolExchanges(p.history())).toMatchObject({ filled: 0, dropped: 0 });
  });

  it('follows the turn through a compaction that summarised its prompt', async () => {
    const p = new ToolLoopProvider(['work-then-empty', 'answer'], 8, 400);
    p.getMessages().push({ role: 'user', content: 'An earlier question.' }, { role: 'assistant', content: 'An earlier answer.' });
    p.during = async (self) => { expect((await self.compactTo(3000)).condensingApplied).toBe(true); };

    await p.execute('Fix the bug.');

    const before = p.historyAtStart[1];
    expect(before[0].content).toBe('An earlier question.');
    expect(String(before[1].content)).toMatch(/^\[Compacted conversation history/);
    expect(userTexts(before)).not.toContain('Fix the bug.');
    expect(before.at(-1)?.role).toBe('tool');
    // The task goes on from the summary and the kept rounds; the prompt is not sent again.
    expect(p.prompts).toHaveLength(2);
    expect(p.prompts[1]).toMatch(/^\[recovery\]/);
    expect(repairToolExchanges(p.history())).toMatchObject({ filled: 0, dropped: 0 });
  });

  it('applies to the streaming path too', async () => {
    const p = new ScriptedProvider([empty, real]);
    const r = await p.executeStreaming('go', () => {});
    expect(r.content).toBe('here is the answer');
    expect(p.attempts).toBe(2);
  });
});
