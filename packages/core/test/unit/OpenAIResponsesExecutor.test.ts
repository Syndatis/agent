import { describe, expect, it } from 'vitest';

import type { Message, Tool } from '../../src/classes/LLMExecutor.js';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';
import OpenAIResponsesLLMExecutor from '../../src/classes/OpenAIResponsesLLMExecutor.js';
import { ConnectionService } from '../../src/services/ConnectionService.js';

/**
 * The Responses API executor: the request it sends (strict-free tools,
 * `store: false`, sealed reasoning asked for), what it reads from the stream
 * (summaries as thinking, tool calls by call id, usage), the sealed reasoning
 * sent back within a turn and not after it, optional settings an endpoint
 * refuses, and failures the stream reports in-band.
 */

type Event = Record<string, unknown>;
type Reply = Event[] | Error | Record<string, unknown>;

/** An executor whose SDK answers each request with the next reply: a list of stream events, an error, or an unstreamed body. */
function executorWith(replies: Reply[], model = 'gpt-test') {
  const exec = new OpenAIResponsesLLMExecutor('http://127.0.0.1:1/v1', 'test-key');
  exec.setParams({ model });
  exec.setRetryPolicy({ maxRetries: 0, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1, useJitter: false });
  const requests: any[] = [];
  (exec as unknown as { openai: unknown }).openai = {
    responses: {
      create: async (params: any) => {
        requests.push(JSON.parse(JSON.stringify(params)));
        const reply = replies.shift();
        if (!reply) throw new Error('no more replies');
        if (reply instanceof Error) throw reply;
        if (!Array.isArray(reply)) return reply;
        return (async function* () { for (const e of reply) yield e; })();
      },
    },
  };
  return { exec, requests };
}

const readFile: Tool = {
  name: 'read_file',
  description: 'Read a file',
  parameters: [
    { name: 'path', type: 'string', required: true },
    { name: 'limit', type: 'integer', required: false },
  ],
  executor: async () => 'file contents',
};

const sealedReasoning = { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Need the file first.' }], encrypted_content: 'SEALED' };

/** A reasoning summary, then a read_file call streamed in pieces. */
function toolRound(): Event[] {
  return [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } },
    { type: 'response.reasoning_summary_part.added', output_index: 0, summary_index: 0 },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Need the file ' },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'first.' },
    { type: 'response.output_item.done', output_index: 0, item: sealedReasoning },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '{"path":' },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '"a.txt"}' },
    { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' } },
    { type: 'response.completed', response: { id: 'resp_1', model: 'gpt-test', usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 } } },
  ];
}

function textReply(text: string): Event[] {
  return [
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
    { type: 'response.completed', response: { id: 'resp_2', usage: { input_tokens: 200, output_tokens: 5, total_tokens: 205 } } },
  ];
}

const types = (input: any[]) => input.map((i) => i.type);

describe('OpenAIResponsesLLMExecutor', () => {
  it('sends a request the Responses API accepts', async () => {
    const { exec, requests } = executorWith([textReply('ok')]);
    exec.setParams({ reasoning_effort: 'high', temperature: 0.7, max_completion_tokens: 4096 });
    exec.addTool(readFile);
    await exec.executeStreaming('hello', () => {});
    const [body] = requests;
    expect(body).toMatchObject({
      model: 'gpt-test', stream: true, store: false, include: ['reasoning.encrypted_content'],
      reasoning: { effort: 'high', summary: 'auto' }, max_output_tokens: 4096, temperature: 0.7,
    });
    expect(body.max_completion_tokens).toBeUndefined();
    expect(body.reasoning_effort).toBeUndefined();
    // Strict is the API's default and refuses a schema with an optional parameter.
    expect(body.tools).toEqual([{
      type: 'function', name: 'read_file', description: 'Read a file', strict: false,
      parameters: { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'integer' } }, required: ['path'] },
    }]);
    expect(body.input.at(-1)).toEqual({ type: 'message', role: 'user', content: 'hello' });
  });

  it('carries the sealed reasoning through a tool round, and not into the next turn', async () => {
    const { exec, requests } = executorWith([toolRound(), textReply('It says hello.'), textReply('Sure.')]);
    exec.addTool(readFile);
    exec.setAutoPerformTool(true);
    const thinking: string[] = [];
    const res = await exec.executeStreaming('What is in a.txt?', (c) => { if (c.reasoning_delta) thinking.push(c.reasoning_delta); });
    expect(res.content).toBe('It says hello.');
    expect(thinking.join('')).toBe('Need the file first.');

    const followUp = requests[1].input;
    const at = (type: string) => followUp.findIndex((i: any) => i.type === type);
    expect(followUp[at('reasoning')]).toEqual(sealedReasoning);
    expect(followUp[at('function_call')]).toEqual({ type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' });
    expect(followUp[at('function_call_output')]).toEqual({ type: 'function_call_output', call_id: 'call_1', output: 'file contents' });
    expect(at('reasoning')).toBeLessThan(at('function_call'));

    const assistant = exec.getMessages().find((m: Message) => m.role === 'assistant' && 'tool_calls' in m) as any;
    expect(assistant.thinking).toBe('Need the file first.');
    expect(assistant.providerReasoning).toEqual({ api: 'openai-responses', items: [sealedReasoning] });

    await exec.executeStreaming('Thanks!', () => {});
    const nextTurn = requests[2].input;
    expect(types(nextTurn)).not.toContain('reasoning');
    expect(types(nextTurn)).toContain('function_call');
  });

  it('asks again without an optional setting the endpoint refuses, and remembers it', async () => {
    const refusal = Object.assign(new Error("400 Unsupported parameter: 'temperature' is not supported with this model."), { status: 400, param: 'temperature' });
    const { exec, requests } = executorWith([refusal, textReply('ok')], 'gpt-no-temperature');
    exec.setParams({ temperature: 0.7, top_p: 0.9 });
    await exec.executeStreaming('hi', () => {});
    expect(requests).toHaveLength(2);
    expect(requests[0].temperature).toBe(0.7);
    expect(requests[1].temperature).toBeUndefined();
    expect(requests[1].top_p).toBe(0.9);

    const again = executorWith([textReply('ok')], 'gpt-no-temperature');
    again.exec.setParams({ temperature: 0.7 });
    await again.exec.executeStreaming('hi', () => {});
    expect(again.requests).toHaveLength(1);
    expect(again.requests[0].temperature).toBeUndefined();
  });

  it('drops reasoning summaries the organisation may not have, but never the effort the user chose', async () => {
    const summaries = Object.assign(new Error('400 Your organization must be verified to generate reasoning summaries.'), { status: 400, param: 'reasoning.summary' });
    const { exec, requests } = executorWith([summaries, textReply('ok')], 'gpt-unverified');
    exec.setParams({ reasoning_effort: 'low' });
    await exec.executeStreaming('hi', () => {});
    expect(requests[1].reasoning).toEqual({ effort: 'low' });

    const effort = Object.assign(new Error("400 Unsupported value: 'reasoning.effort' does not support 'max' with this model."), { status: 400, param: 'reasoning.effort' });
    const strict = executorWith([effort], 'gpt-no-max');
    strict.exec.setParams({ reasoning_effort: 'max' });
    await expect(strict.exec.executeStreaming('hi', () => {})).rejects.toThrow(/reasoning.effort/);
    expect(strict.requests).toHaveLength(1);
  });

  it('retries a failure the stream reports in-band', async () => {
    const { exec, requests } = executorWith([
      [{ type: 'response.failed', response: { error: { code: 'server_error', message: 'The server had an error.' } } }],
      textReply('recovered'),
    ]);
    exec.setRetryPolicy({ maxRetries: 1, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1, useJitter: false });
    const res = await exec.executeStreaming('hi', () => {});
    expect(res.content).toBe('recovered');
    expect(requests).toHaveLength(2);
  });

  it('reads an unstreamed reply: text, reasoning, calls and usage', async () => {
    const { exec, requests } = executorWith([{
      id: 'resp_9', status: 'completed', model: 'gpt-test',
      usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
      output: [
        sealedReasoning,
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reading it.', annotations: [] }] },
        { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'read_file', arguments: '{"path":"b.txt"}' },
      ],
    }]);
    exec.addTool(readFile);
    const res = await exec.execute('read b.txt');
    expect(requests[0].stream).toBe(false);
    expect(res.content).toBe('Reading it.');
    expect(res.thinking).toBe('Need the file first.');
    expect(res.tool_calls).toEqual([{ id: 'call_2', name: 'read_file', arguments: { path: 'b.txt' } }]);
    expect(res.providerReasoning).toEqual({ api: 'openai-responses', items: [sealedReasoning] });
    expect(exec.extractSegmentTokenHint(res.rawApiResponse)).toMatchObject({ inputTokens: 50, outputTokens: 10, totalTokens: 60 });
  });

  it('turns the history into input items', () => {
    const { exec } = executorWith([]);
    const png = { data: 'AAAA', mimeType: 'image/png' };
    const input = (exec as unknown as { buildInput: (m: Message[]) => any[] }).buildInput([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Look', images: [png], audio: [{ data: 'BBBB', mimeType: 'audio/wav' }] },
      { role: 'assistant', tool_calls: [{ id: 'c1', name: 'shot', arguments: {} }], content: '' },
      { role: 'tool', tool_call_id: 'c1', content: 'taken', images: [png] },
      { role: 'assistant', content: 'A cat.' },
    ]);
    expect(input).toEqual([
      { type: 'message', role: 'system', content: 'Be brief.' },
      { type: 'message', role: 'user', content: [
        { type: 'input_text', text: "Look\n\n[1 audio clip(s) attached; this connection's API cannot take audio input.]" },
        { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,AAAA' },
      ] },
      { type: 'function_call', call_id: 'c1', name: 'shot', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: 'taken' },
      { type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'Here is the image returned by the previous tool call. Analyse it.' },
        { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,AAAA' },
      ] },
      { type: 'message', role: 'assistant', content: 'A cat.' },
    ]);
  });

  it('is what a connection set to the Responses API gets', async () => {
    const base = { id: 'oai', name: 'OpenAI', provider: 'openai' as const, apiKey: 'k', model: 'gpt-test' };
    const responses = await ConnectionService.createExecutor({ ...base, wireApi: 'responses' });
    expect(responses).toBeInstanceOf(OpenAIResponsesLLMExecutor);
    const chat = await ConnectionService.createExecutor(base);
    expect(chat).toBeInstanceOf(OpenAILLMExecutor);
    expect(chat).not.toBeInstanceOf(OpenAIResponsesLLMExecutor);
    const validation = await ConnectionService.validateConnection({ ...base, wireApi: 'soap' });
    expect(validation.errors).toContain("wireApi must be 'chat' or 'responses'");
  });
});
