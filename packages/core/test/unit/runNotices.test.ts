/**
 * The executor tells the user when it steps in on the agent's behalf — a loop
 * guard flags or refuses a repeated call, the round limit stops the agent —
 * and says so in words, as it already does for a stall. Those interventions
 * change what the agent sees, so a transcript without them leaves a long quiet
 * stretch unexplained.
 */
import { describe, expect, it } from 'vitest';

import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import type { Response, Tool } from '../../src/classes/LLMExecutor';
import { InstrumentationEventType, type InstrumentationEvent } from '../../src/lib/instrumentation';
import { describeCompaction, describeToolSpill } from '../../src/lib/run-notices';

class TestExecutor extends BaseLLMExecutor {
  async execute(): Promise<Response> { return { content: '' }; }
  limit(calls: Array<{ name: string; arguments: Record<string, unknown>; id?: string }>) { return this.beginAutoToolRound(calls); }
}

function watched(tool: Tool) {
  const e = new TestExecutor();
  e.addTool(tool);
  const notices: Array<{ kind: string; message: string }> = [];
  e.setInstrumentation({
    emit: (event: InstrumentationEvent) => {
      if (event.type === InstrumentationEventType.ExecutorNotice) notices.push(event.data as { kind: string; message: string });
    },
  });
  return { e, notices };
}

describe('executor notices', () => {
  it('reports the repeat warning and, later, the refusal', async () => {
    const { e, notices } = watched({ name: 'web_search', description: '', parameters: [], executor: async () => 'RESULTS' });
    const call = { name: 'web_search', arguments: { query: 'x' } };
    for (let i = 0; i < 8; i++) await e.executeTool(call);
    expect(notices.some((n) => n.kind === 'loop_guard' && n.message.startsWith('Warned the agent: `web_search`'))).toBe(true);
    expect(notices.some((n) => n.kind === 'loop_guard' && n.message.startsWith('Refused to run `web_search` again'))).toBe(true);
  });

  it('reports the streak nudge', async () => {
    const { e, notices } = watched({ name: 'poke', description: '', parameters: [], executor: async () => 'ok' });
    for (let i = 0; i < 10; i++) await e.executeTool({ name: 'poke', arguments: { n: i } });
    expect(notices).toEqual([{ kind: 'streak', message: expect.stringContaining('`poke` was called 10 times in a row') }]);
  });

  it('reports the round limit once, however many calls it cut off', () => {
    const { e, notices } = watched({ name: 'poke', description: '', parameters: [], executor: async () => 'ok' });
    e.setAutoToolRoundLimit(0);
    e.limit([{ name: 'poke', arguments: {}, id: 'a' }, { name: 'poke', arguments: {}, id: 'b' }]);
    expect(notices).toEqual([{ kind: 'round_limit', message: expect.stringContaining('after 0 automatic tool rounds') }]);
  });
});

describe('notice wording', () => {
  it('describes a saved tool result and a compaction', () => {
    expect(describeToolSpill({ toolName: 'run_coding_agent', originalLength: 150974, truncatedLength: 45000, persistedTo: '/x/.synagent/logs/a.log' }))
      .toBe('Long result from `run_coding_agent` (150,974 chars) saved to a file; the agent sees the first 45,000 chars. Full output: /x/.synagent/logs/a.log');
    expect(describeCompaction({ originalTokens: 190000, condensedTokens: 45000 })).toBe('Context compacted: 190,000 → 45,000 tokens.');
    expect(describeCompaction({ strategy: 'collapse-to-user', originalMessages: 40 })).toBe('Context collapsed: 40 messages summarised into one.');
  });
});
