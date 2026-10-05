import { describe, expect, it, vi } from 'vitest';

import {
  ApiError,
  SseFrameDecoder,
  SyndatisClient,
  decodeResponse,
  parseSseFrame,
} from '../../src/index.js';

describe('response decoding', () => {
  it('preserves structured server errors', async () => {
    const response = new Response(JSON.stringify({ error: 'invalid workflow', detail: 7 }), {
      status: 422,
      headers: { 'content-type': 'application/json' },
    });
    await expect(decodeResponse(response)).rejects.toMatchObject({
      name: 'ApiError',
      message: 'invalid workflow',
      status: 422,
      body: { error: 'invalid workflow', detail: 7 },
    });
    expect(ApiError).toBeDefined();
  });

  it('returns undefined for a 204 response without consuming a body', async () => {
    await expect(decodeResponse(new Response(null, { status: 204 }))).resolves.toBeUndefined();
  });
});

describe('SSE framing', () => {
  it('parses comments, replay ids, and multiline data', () => {
    expect(parseSseFrame(': keepalive\r\nid: 19\r\ndata: first\r\ndata: second')).toEqual({
      id: '19',
      data: 'first\nsecond',
    });
  });

  it('retains chunk-split CRLF frames until complete', () => {
    const decoder = new SseFrameDecoder();
    expect(decoder.push('id: 1\r\nda')).toEqual([]);
    expect(decoder.push('ta: {"ok":true}\r\n\r\nid: 2\n')).toEqual([
      { id: '1', data: '{"ok":true}' },
    ]);
    expect(decoder.push('data: done\n\n')).toEqual([{ id: '2', data: 'done' }]);
  });
});

describe('SyndatisClient', () => {
  it('owns endpoint construction while delegating environment-specific transport', async () => {
    const transport = vi.fn(async (path: string, init?: RequestInit) => {
      expect(path).toBe('/api/agent-sessions/a%2Fb/messages');
      expect(init).toMatchObject({ method: 'POST' });
      expect(JSON.parse(String(init?.body))).toEqual({ content: 'hello', mode: 'careful' });
      return new Response(null, { status: 204 });
    });
    const client = new SyndatisClient(transport);

    await client.sendMessage('a/b', 'hello', undefined, { mode: 'careful' });
    expect(transport).toHaveBeenCalledOnce();
  });

  it('passes provider credentials separately from connection data', async () => {
    const transport = vi.fn(async () => new Response(JSON.stringify({ models: [{ id: 'm1' }] })));
    const client = new SyndatisClient(transport);

    await expect(client.fetchModels('openai-compatible', {
      baseUrl: 'http://model.test/v1',
      providerApiKey: 'provider-secret',
    })).resolves.toEqual([{ id: 'm1' }]);
    expect(transport).toHaveBeenCalledWith(
      '/api/models/openai-compatible?baseUrl=http%3A%2F%2Fmodel.test%2Fv1',
      {},
      { providerApiKey: 'provider-secret' },
    );
  });
});
