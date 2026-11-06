/**
 * Locks in the cross-provider contract for round-tripping reasoning
 * (`thinking`) on assistant messages. Each executor's converter must
 * carry the prior turn's thinking trace into the next outbound request
 * in the provider's native shape, so interleaved-thinking models pick
 * up where they left off instead of recomputing from scratch.
 *
 * We probe the converters directly — no SDK / network — by reaching
 * through `as any` to the private methods. That keeps the test
 * deterministic and independent of credentials.
 */
import { describe, expect, it } from 'vitest';

import AnthropicLLMExecutor from '../../src/classes/AnthropicLLMExecutor.js';
import GeminiLLMExecutor from '../../src/classes/GeminiLLMExecutor.js';
import type { Message } from '../../src/classes/LLMExecutor.js';
import MistralLLMExecutor from '../../src/classes/MistralLLMExecutor.js';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';

function withThinking(thinking: string, signature?: string): Message[] {
  return [
    { role: 'user', content: 'compute 17*23' },
    {
      role: 'assistant',
      content: '391',
      thinking,
      ...(signature ? { thinkingSignature: signature } : {}),
    },
    { role: 'user', content: 'first digit?' },
  ];
}

describe('reasoning round-trip', () => {
  it('OpenAI converter attaches reasoning_content on assistant messages', () => {
    const exec = new OpenAILLMExecutor('test-key');
    const out: any[] = (exec as any).convertMessagesToOpenAIFormat(
      withThinking('multiply 17*23: 17*20=340, 17*3=51, sum=391'),
    );
    const assistant = out.find((m) => m.role === 'assistant');
    expect(assistant).toBeDefined();
    expect(assistant.content).toBe('391');
    expect(assistant.reasoning_content).toContain('17*20=340');
  });

  it('Mistral converter sends a reasoning model its thinking as a thinking chunk', () => {
    // Not `reasoning_content`: the SDK strips fields it does not know.
    const exec = new MistralLLMExecutor('test-key');
    (exec as any).modelCard = { reasoning: true };
    const out: any[] = (exec as any).convertMessagesToMistralFormat(
      withThinking('reasoning trace'),
    );
    const assistant = out.find((m) => m.role === 'assistant');
    expect(assistant).toBeDefined();
    expect(assistant.content).toEqual([
      { type: 'thinking', thinking: [{ type: 'text', text: 'reasoning trace' }] },
      { type: 'text', text: '391' },
    ]);
  });

  it('Gemini converter emits a thought:true part before the content part', () => {
    const exec = new GeminiLLMExecutor('test-key');
    const out: any[] = (exec as any).convertMessagesToGeminiFormat(
      withThinking('a thought'),
    );
    const model = out.find((m) => m.role === 'model');
    expect(model).toBeDefined();
    expect(model.parts[0]).toEqual({ text: 'a thought', thought: true });
    expect(model.parts[1]).toEqual({ text: '391' });
  });

  it('Anthropic converter emits a thinking block ONLY when signature is present', () => {
    const exec = new AnthropicLLMExecutor('test-key');

    // Without signature: must NOT emit a thinking block (would be rejected
    // by the API as an unsigned forgery in extended-thinking mode).
    const noSig: any[] = (exec as any).convertMessagesToAnthropicFormat(
      withThinking('a thought'),
    );
    const noSigAssistant = noSig.find((m) => m.role === 'assistant');
    expect(noSigAssistant.content.some((b: any) => b.type === 'thinking')).toBe(false);

    // With signature: emits a thinking block carrying both fields verbatim.
    const withSig: any[] = (exec as any).convertMessagesToAnthropicFormat(
      withThinking('a thought', 'sig-abc'),
    );
    const sigAssistant = withSig.find((m) => m.role === 'assistant');
    const thinkingBlock = sigAssistant.content.find((b: any) => b.type === 'thinking');
    expect(thinkingBlock).toBeDefined();
    expect(thinkingBlock.thinking).toBe('a thought');
    expect(thinkingBlock.signature).toBe('sig-abc');
  });
});
