import { describe, expect, it, vi } from 'vitest';

import MistralLLMExecutor from '../../src/classes/MistralLLMExecutor.js';

function completion(content: string, withToolCall = false) {
  return {
    choices: [{
      message: {
        content,
        ...(withToolCall ? {
          toolCalls: [{
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: { path: 'notes.txt' } },
          }],
        } : {}),
      },
    }],
  };
}

describe('Mistral tool history', () => {
  it('round-trips assistant tool calls and matching tool result ids', async () => {
    const complete = vi.fn()
      .mockResolvedValueOnce(completion('I will inspect it.', true))
      .mockResolvedValueOnce(completion('The file is current.'));
    const client = { chat: { complete } };
    const executor = new MistralLLMExecutor('test-key', client as never);

    await executor.execute('Inspect the notes');
    executor.addMessage({ role: 'tool', tool_call_id: 'call-1', content: 'release=v2' });
    await executor.execute('What did you find?');

    const storedAssistant = executor.getMessages().find(message => (
      message.role === 'assistant' && 'tool_calls' in message
    ));
    expect(storedAssistant).toMatchObject({
      content: 'I will inspect it.',
      tool_calls: [{ id: 'call-1', name: 'read_file', arguments: { path: 'notes.txt' } }],
    });

    const secondRequest = complete.mock.calls[1][0];
    expect(secondRequest.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        role: 'assistant',
        content: 'I will inspect it.',
        toolCalls: [expect.objectContaining({
          id: 'call-1',
          function: { name: 'read_file', arguments: { path: 'notes.txt' } },
        })],
      }),
      expect.objectContaining({
        role: 'tool',
        content: 'release=v2',
        toolCallId: 'call-1',
      }),
    ]));
  });
});
