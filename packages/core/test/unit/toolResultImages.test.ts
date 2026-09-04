import { describe, expect, test } from 'vitest';

import AnthropicLLMExecutor from '../../src/classes/AnthropicLLMExecutor';
import type { Message } from '../../src/classes/LLMExecutor';
import { mcpResultToToolOutput } from '../../src/classes/MCPClientWrapper';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor';

const IMG = { data: 'QkFTRTY0', mimeType: 'image/png' };

describe('mcpResultToToolOutput — image extraction from MCP results', () => {
  test('an MCP result with an image block becomes a structured {content, images}', () => {
    const out = mcpResultToToolOutput({
      content: [
        { type: 'text', text: 'screenshot captured' },
        { type: 'image', data: IMG.data, mimeType: IMG.mimeType },
      ],
    });
    expect(typeof out).toBe('object');
    expect(out).toMatchObject({ content: 'screenshot captured', images: [IMG] });
  });

  test('image-only result still yields a non-empty text marker', () => {
    const out = mcpResultToToolOutput({ content: [{ type: 'image', data: IMG.data, mimeType: IMG.mimeType }] });
    expect(typeof out).toBe('object');
    const r = out as { content: string; images: unknown[] };
    expect(r.images).toHaveLength(1);
    expect(r.content.length).toBeGreaterThan(0); // "[1 image(s) returned by the tool]"
  });

  test('a text-only result is JSON-stringified exactly as before (no behavior change)', () => {
    const result = { content: [{ type: 'text', text: 'hello' }], isError: false };
    const out = mcpResultToToolOutput(result);
    expect(typeof out).toBe('string');
    expect(JSON.parse(out as string)).toEqual(result);
  });

  test('defaults a missing mimeType to image/png', () => {
    const out = mcpResultToToolOutput({ content: [{ type: 'image', data: 'X' }] }) as { images: Array<{ mimeType: string }> };
    expect(out.images[0].mimeType).toBe('image/png');
  });
});

describe('executeTool threads tool images through (text truncates, images pass through)', () => {
  test('a tool returning {content, images} is returned structured, images intact', async () => {
    const exec = new OpenAILLMExecutor('test-key-not-used');
    exec.addTool({
      name: 'take_screenshot',
      description: 'returns a screenshot',
      parameters: [],
      executor: async () => ({ content: 'snapped', images: [IMG] }),
    });
    const r = await exec.executeTool({ id: 'c1', name: 'take_screenshot', arguments: {} });
    expect(typeof r).toBe('object');
    expect(r).toMatchObject({ content: 'snapped', images: [IMG] });
  });

  test('a plain-string tool result is unchanged', async () => {
    const exec = new OpenAILLMExecutor('test-key-not-used');
    exec.addTool({ name: 'echo', description: 'echo', parameters: [], executor: async () => 'plain text' });
    const r = await exec.executeTool({ id: 'c1', name: 'echo', arguments: {} });
    expect(r).toBe('plain text');
  });
});

describe('OpenAI conversion renders tool-result images as a follow-up user turn', () => {
  test('tool message with images → tool message (text) + user message with image_url part', () => {
    const exec = new OpenAILLMExecutor('test-key-not-used');
    const messages: Message[] = [
      { role: 'assistant', tool_calls: [{ id: 'c1', name: 'take_screenshot', arguments: {} }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok', images: [IMG] },
    ];
    const out = (exec as unknown as { convertMessagesToOpenAIFormat: (m: Message[]) => any[] }).convertMessagesToOpenAIFormat(messages);
    // The tool result text stays a tool message...
    const toolMsg = out.find(m => m.role === 'tool');
    expect(toolMsg).toMatchObject({ tool_call_id: 'c1', content: 'ok' });
    // ...and the image is delivered as a user message AFTER the tool group.
    const toolIdx = out.findIndex(m => m.role === 'tool');
    const userMsg = out[toolIdx + 1];
    expect(userMsg.role).toBe('user');
    expect(Array.isArray(userMsg.content)).toBe(true);
    const imgPart = userMsg.content.find((p: any) => p.type === 'image_url');
    expect(imgPart.image_url.url).toBe(`data:${IMG.mimeType};base64,${IMG.data}`);
  });

  test('a user message that itself carries images becomes a multimodal content array', () => {
    const exec = new OpenAILLMExecutor('test-key-not-used');
    const out = (exec as unknown as { convertMessagesToOpenAIFormat: (m: Message[]) => any[] }).convertMessagesToOpenAIFormat([
      { role: 'user', content: 'what is this?', images: [IMG] },
    ]);
    expect(Array.isArray(out[0].content)).toBe(true);
    expect(out[0].content[0]).toEqual({ type: 'text', text: 'what is this?' });
    expect(out[0].content[1].type).toBe('image_url');
  });
});

describe('Anthropic conversion embeds tool-result images inline in the tool_result block', () => {
  test('tool message images become image blocks inside the tool_result content (no extra user turn)', () => {
    const exec = new AnthropicLLMExecutor('test-key-not-used');
    const messages: Message[] = [
      { role: 'assistant', tool_calls: [{ id: 'c1', name: 'take_screenshot', arguments: {} }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok', images: [IMG] },
    ];
    const out = (exec as unknown as { convertMessagesToAnthropicFormat: (m: Message[]) => any[] }).convertMessagesToAnthropicFormat(messages);
    // Find the tool_result block.
    let toolResult: any;
    for (const m of out) {
      if (m.role === 'user' && Array.isArray(m.content)) {
        const tr = m.content.find((b: any) => b.type === 'tool_result');
        if (tr) toolResult = tr;
      }
    }
    expect(toolResult).toBeDefined();
    const imgBlock = toolResult.content.find((b: any) => b.type === 'image');
    expect(imgBlock).toBeDefined();
    expect(imgBlock.source).toMatchObject({ type: 'base64', media_type: IMG.mimeType, data: IMG.data });
  });
});
