import { afterEach, describe, expect, it, vi } from 'vitest';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }));

import { ClaudeCodeRunner, DEFAULT_ALLOWED_TOOLS } from '../../src/lib/claude-code-runner';
import { eventSessionId, textDelta } from '../../src/lib/opencode-runner';
import { terminalSafe, terminalSafeStyled } from '../../src/lib/terminal-safe';

function messages(...items: unknown[]) {
  return (async function* () {
    for (const item of items) yield item;
  })();
}

const assistant = (id: string, text: string) => ({ type: 'assistant', session_id: 's', uuid: `u-${id}`, message: { id, content: [{ type: 'text', text }] } });

describe('the Claude Code chat runner', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    query.mockReset();
  });

  it('prints each message whole, once, even when a later one is shorter', async () => {
    query.mockReturnValue(messages(
      assistant('m1', "I'll read the config first."),
      assistant('m1', "I'll read the config first."),
      assistant('m2', 'Done.'),
      { type: 'result', subtype: 'success', result: 'Done.', session_id: 's', total_cost_usd: 0, num_turns: 2 },
    ));
    let printed = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      printed += String(chunk);
      return true;
    });
    const result = await new ClaudeCodeRunner().run({ agentType: 'claude-code', prompt: 'go', onOutput: () => undefined });
    expect(printed).toBe("I'll read the config first.\nDone.\n");
    expect(result.resultText).toBe('Done.');
  });

  it('prints an answer that arrives only in the result', async () => {
    query.mockReturnValue(messages({ type: 'result', subtype: 'success', result: 'Only here.', session_id: 's', total_cost_usd: 0, num_turns: 1 }));
    let printed = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      printed += String(chunk);
      return true;
    });
    await new ClaudeCodeRunner().run({ agentType: 'claude-code', prompt: 'go', onOutput: () => undefined });
    expect(printed).toBe('Only here.\n');
  });

  it('gives Claude Code read-only tools unless told otherwise, and asks for the rest', async () => {
    query.mockReturnValue(messages());
    await new ClaudeCodeRunner().run({ agentType: 'claude-code', prompt: 'go', quiet: true });
    const options = query.mock.calls[0][0].options;
    expect(options.allowedTools).toEqual(DEFAULT_ALLOWED_TOOLS);
    expect(options.allowedTools).not.toContain('Bash');
    expect(options.permissionMode).toBe('default');
  });
});

describe('the OpenCode chat runner', () => {
  it("reads an event's session and text from both event shapes", () => {
    expect(eventSessionId({ sessionID: 'a' })).toBe('a');
    expect(eventSessionId({ part: { sessionID: 'b' } })).toBe('b');
    expect(eventSessionId({ info: { sessionID: 'c' } })).toBe('c');
    expect(eventSessionId({})).toBeUndefined();
    expect(textDelta('message.part.delta', { field: 'text', delta: 'x' })).toBe('x');
    expect(textDelta('message.part.updated', { part: { type: 'text' }, delta: 'y' })).toBe('y');
    expect(textDelta('message.part.updated', { part: { type: 'reasoning' }, delta: 'z' })).toBeUndefined();
  });
});

describe('terminal safety', () => {
  it('drops control characters, and in styled text keeps only colour sequences', () => {
    expect(terminalSafe('a\u001b]52;c;eA==\u0007b\r\n\tc\u009b')).toBe('a]52;c;eA==b\n\tc');
    expect(terminalSafeStyled('\u001b[31mred\u001b[39m \u001b[2Jclear')).toBe('\u001b[31mred\u001b[39m [2Jclear');
  });
});
