import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';
import { InstrumentationEventType, type InstrumentationEvent } from '../../src/lib/instrumentation';

/**
 * Some models / local OpenAI-compatible servers omit the id on tool calls.
 * The executors used to fall back to the per-turn buffer index ("0", "1", …),
 * which is NOT unique across turns — turn 2's first tool call reused id "0"
 * from turn 1. Anything keyed by id (the desktop Execution Log; the
 * assistant↔tool message pairing) then collapsed successive calls onto the
 * first row. `ensureToolCallId` must hand out a globally-unique id whenever
 * the model didn't supply a usable one.
 */
class TestExecutor extends BaseLLMExecutor {
  async execute(_prompt: string): Promise<Response> {
    return { content: '', thinking: undefined, tool_calls: undefined };
  }
  // Expose the protected helper for testing.
  public id(raw: unknown): string {
    return this.ensureToolCallId(raw);
  }
}

describe('ensureToolCallId — missing tool-call ids never collide', () => {
  test('passes through a real, non-empty id unchanged', () => {
    const ex = new TestExecutor();
    expect(ex.id('call_abc123')).toBe('call_abc123');
    expect(ex.id('toolu_01XYZ')).toBe('toolu_01XYZ');
  });

  test('synthesises a unique id for missing / empty / non-string ids', () => {
    const ex = new TestExecutor();
    const generated = [
      ex.id(undefined),
      ex.id(null),
      ex.id(''),
      ex.id('   '),
      ex.id(0 as unknown),
    ];
    // None fell back to a falsy/blank id, and all are distinct.
    for (const g of generated) {
      expect(typeof g).toBe('string');
      expect(g.trim().length).toBeGreaterThan(0);
    }
    expect(new Set(generated).size).toBe(generated.length);
  });

  test('two turns that both omit ids do NOT collide (the clobber bug)', () => {
    const ex = new TestExecutor();
    // Simulate turn 1 (buffer indices "0","1") and turn 2 (indices reset to
    // "0","1") — the old `id ?? idx` produced "0","1","0","1".
    const turn1 = [ex.id(undefined), ex.id(undefined)];
    const turn2 = [ex.id(undefined), ex.id(undefined)];
    const all = [...turn1, ...turn2];
    expect(new Set(all).size).toBe(4); // all four distinct → no execLog clobber
  });

  test('ids are unique even within a tight loop (counter + entropy)', () => {
    const ex = new TestExecutor();
    const ids = Array.from({ length: 500 }, () => ex.id(undefined));
    expect(new Set(ids).size).toBe(500);
  });

  test('instrumentation ids are unique even when the provider repeats its id', async () => {
    const ex = new TestExecutor();
    const events: InstrumentationEvent[] = [];
    ex.addTool({
      name: 'read',
      description: 'read',
      parameters: [],
      executor: async () => 'ok',
    });
    ex.setInstrumentation({ emit: (event) => events.push(event) });

    await ex.executeTool({ id: 'provider-duplicate', name: 'read', arguments: { path: 'a' } });
    await ex.executeTool({ id: 'provider-duplicate', name: 'read', arguments: { path: 'b' } });

    const requested = events
      .filter((event) => event.type === InstrumentationEventType.ToolCallRequested)
      .map((event) => (event.data as { id: string }).id);
    const finished = events
      .filter((event) => event.type === InstrumentationEventType.ToolCallFinished)
      .map((event) => ((event.data as { toolCall: { id: string } }).toolCall.id));
    expect(new Set(requested).size).toBe(2);
    expect(requested.every((id) => id !== 'provider-duplicate')).toBe(true);
    expect(finished).toEqual(requested);
  });

  test('a failed call reports its error as text', async () => {
    // The Error itself serialized to `{}`: a call to a tool that does not
    // exist showed an empty error in the transcript.
    const ex = new TestExecutor();
    const events: InstrumentationEvent[] = [];
    ex.setInstrumentation({ emit: (event) => events.push(event) });

    await expect(ex.executeTool({ id: 'c1', name: 'bash', arguments: {} })).rejects.toThrow("Tool 'bash' not found.");

    const finished = events.find((event) => event.type === InstrumentationEventType.ToolCallFinished);
    expect((finished?.data as { error: unknown }).error).toBe("Tool 'bash' not found.");
  });
});
