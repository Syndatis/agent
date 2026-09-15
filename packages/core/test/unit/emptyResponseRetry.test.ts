import BaseLLMExecutor, { EmptyResponseError } from '../../src/classes/BaseLLMExecutor';
import { Response, StreamingChunk } from '../../src/classes/LLMExecutor';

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

const empty: Response = { content: '' };
const blank: Response = { content: '   \n ' };
const real: Response = { content: 'here is the answer' };
const toolOnly: Response = { content: '', tool_calls: [{ name: 'fs_read', arguments: {} }] };

describe('empty-response retry', () => {
  it('applies configured transient retries to base providers without stacking failed history', async () => {
    const provider = new TransientProvider();
    provider.setRetryPolicy({
      maxRetries: 1,
      initialDelay: 0,
      maxDelay: 0,
      backoffMultiplier: 1,
      useJitter: false,
    });

    await expect(provider.execute('go')).resolves.toMatchObject({ content: 'recovered' });
    expect(provider.attempts).toBe(2);
    expect(provider.historyLengths).toEqual([0, 0]);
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

  it('applies to the streaming path too', async () => {
    const p = new ScriptedProvider([empty, real]);
    const r = await p.executeStreaming('go', () => {});
    expect(r.content).toBe('here is the answer');
    expect(p.attempts).toBe(2);
  });
});
