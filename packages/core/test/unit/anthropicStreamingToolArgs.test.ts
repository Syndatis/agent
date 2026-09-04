import { describe, expect, it } from 'vitest';

import AnthropicLLMExecutor from '../../src/classes/AnthropicLLMExecutor.js';
import type { Tool } from '../../src/classes/LLMExecutor.js';

/**
 * Anthropic streams tool-call arguments incrementally: `content_block_start`
 * carries an empty input `{}`, then `input_json_delta` events carry the JSON
 * arguments as `partial_json` fragments, finalised at `content_block_stop`.
 * The executor used to read only the (empty) start input and ignore the
 * deltas, so EVERY streamed tool call ended up with `arguments: {}` — e.g.
 * browser_navigate called with no `url`, looping forever on
 * "Invalid arguments". These pin that the fragments are accumulated + parsed.
 */

type StreamEvent = Record<string, unknown>;

/** Build an executor whose SDK stream yields the given events. */
function executorWithStream(events: StreamEvent[]): AnthropicLLMExecutor {
  const exec = new AnthropicLLMExecutor('test-key');
  const fakeClient = {
    messages: {
      create: async () => {
        async function* gen() {
          for (const e of events) yield e;
        }
        return gen();
      },
    },
  };
  (exec as unknown as { anthropicClient: unknown }).anthropicClient = fakeClient;
  // A registered tool makes the request include `tools` (realistic); the
  // parse path runs regardless. autoPerformTool stays false so the executor
  // returns the parsed Response instead of trying to run the tool.
  const tool: Tool = {
    name: 'browser_navigate',
    description: 'navigate',
    parameters: [{ name: 'url', type: 'string', required: true }],
    executor: async () => 'ok',
  };
  exec.addTool(tool);
  return exec;
}

function toolUseStart(index: number, id: string, name: string): StreamEvent {
  return { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } };
}
function inputDelta(index: number, partial_json: string): StreamEvent {
  return { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } };
}
function blockStop(index: number): StreamEvent {
  return { type: 'content_block_stop', index };
}

describe('AnthropicLLMExecutor — streaming tool-call argument parsing', () => {
  it('accumulates input_json_delta fragments into the tool arguments', async () => {
    const exec = executorWithStream([
      toolUseStart(0, 'call_function_abc_1', 'browser_navigate'),
      inputDelta(0, '{"url":"https://'),
      inputDelta(0, 'www.facebook.com/x"}'),
      blockStop(0),
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    ]);
    const res = await exec.executeStreaming('go', () => {});
    expect(res.tool_calls).toHaveLength(1);
    expect(res.tool_calls![0].name).toBe('browser_navigate');
    expect(res.tool_calls![0].arguments).toEqual({ url: 'https://www.facebook.com/x' });
  });

  it('handles arguments split across many small fragments', async () => {
    const json = '{"url":"https://example.com/page?a=1&b=2"}';
    const frags = json.match(/.{1,3}/g)!.map((f) => inputDelta(0, f));
    const exec = executorWithStream([
      toolUseStart(0, 'call_function_z_1', 'browser_navigate'),
      ...frags,
      blockStop(0),
    ]);
    const res = await exec.executeStreaming('go', () => {});
    expect(res.tool_calls![0].arguments).toEqual({ url: 'https://example.com/page?a=1&b=2' });
  });

  it('parses two tool calls at different content-block indices independently', async () => {
    const exec = executorWithStream([
      toolUseStart(0, 'call_function_a_1', 'browser_navigate'),
      inputDelta(0, '{"url":"https://a.test"}'),
      blockStop(0),
      toolUseStart(1, 'call_function_b_2', 'browser_navigate'),
      inputDelta(1, '{"url":"https://b.test"}'),
      blockStop(1),
    ]);
    const res = await exec.executeStreaming('go', () => {});
    expect(res.tool_calls).toHaveLength(2);
    expect(res.tool_calls![0].arguments).toEqual({ url: 'https://a.test' });
    expect(res.tool_calls![1].arguments).toEqual({ url: 'https://b.test' });
  });

  it('a tool call with no input deltas yields empty arguments (not a crash)', async () => {
    const exec = executorWithStream([
      toolUseStart(0, 'call_function_n_1', 'browser_snapshot'),
      blockStop(0),
    ]);
    const res = await exec.executeStreaming('go', () => {});
    expect(res.tool_calls![0].arguments).toEqual({});
  });

  it('still works when content_block_stop is missing (safety-net parse)', async () => {
    const exec = executorWithStream([
      toolUseStart(0, 'call_function_m_1', 'browser_navigate'),
      inputDelta(0, '{"url":"https://no-stop.test"}'),
      // no content_block_stop — the post-loop safety net must still parse.
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    ]);
    const res = await exec.executeStreaming('go', () => {});
    expect(res.tool_calls![0].arguments).toEqual({ url: 'https://no-stop.test' });
  });
});
