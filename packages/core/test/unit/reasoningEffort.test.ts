import AnthropicLLMExecutor from '../../src/classes/AnthropicLLMExecutor.js';
import GeminiLLMExecutor from '../../src/classes/GeminiLLMExecutor.js';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';
import { applyReasoningEffort } from '../../src/lib/reasoning-effort.js';

test('OpenAI sends the selected effort and drops incompatible sampling defaults', async () => {
  const executor = new OpenAILLMExecutor('http://unused.invalid', 'test');
  const create = vi.fn().mockResolvedValue({ id: 'r', choices: [{ message: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  (executor as any).openai = { chat: { completions: { create } } };
  executor.setTokenTrackingEnabled(false);
  executor.setModel('selected-model');
  executor.setParams({ temperature: 0.7, top_p: 0.9 });
  applyReasoningEffort(executor, 'openai', 'high');
  await executor.execute('Hi');
  expect(create.mock.calls[0][0]).toMatchObject({ model: 'selected-model', reasoning_effort: 'high', temperature: undefined, top_p: undefined });
});

test('Anthropic uses adaptive thinking and output effort', async () => {
  const executor = new AnthropicLLMExecutor('test');
  const create = vi.fn().mockImplementation(async () => (async function* () {
    yield { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } };
    yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done' } };
    yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } };
  })());
  (executor as any).anthropicClient = { messages: { create } };
  executor.setTokenTrackingEnabled(false);
  executor.setModel('selected-model');
  applyReasoningEffort(executor, 'anthropic', 'max');
  await executor.execute('Hi');
  expect(create.mock.calls[0][0]).toMatchObject({ model: 'selected-model', output_config: { effort: 'max' }, thinking: { type: 'adaptive' } });
});

test('Gemini sends a thinking level and rejects unsupported effort labels', async () => {
  const executor = new GeminiLLMExecutor('test');
  const generateContent = vi.fn().mockResolvedValue({ text: 'Done', candidates: [{ content: { parts: [{ text: 'Done' }] }, finishReason: 'STOP' }] });
  (executor as any).geminiClient = { models: { generateContent } };
  executor.setTokenTrackingEnabled(false);
  executor.setModel('selected-model');
  applyReasoningEffort(executor, 'gemini', 'low');
  await executor.execute('Hi');
  expect(generateContent.mock.calls[0][0]).toMatchObject({ model: 'selected-model', config: { thinkingConfig: { thinkingLevel: 'LOW', includeThoughts: true } } });
  expect(() => applyReasoningEffort(executor, 'gemini', 'max')).toThrow('not supported');
});
