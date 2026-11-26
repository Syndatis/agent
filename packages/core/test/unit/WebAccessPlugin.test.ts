import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Tool } from '../../src/classes/LLMExecutor.js';
import { createWebAccessPlugin } from '../../src/plugins/builtin/web-access/index.js';

function getTool(plugin: ReturnType<typeof createWebAccessPlugin>, name: string): Tool {
  const tool = plugin.tools.find(t => t.name === name);
  if (!tool) throw new Error(`tool '${name}' not found on plugin`);
  return tool;
}

function toolText(result: Awaited<ReturnType<Tool['executor']>>): string {
  return typeof result === 'string' ? result : result.content;
}

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

describe('web-access plugin', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('fetch_content', () => {
    it('GETs Jina Reader and returns markdown', async () => {
      fetchMock.mockResolvedValueOnce(
        new Response('# Hello world', {
          status: 200,
          headers: { 'content-type': 'text/markdown' },
        }),
      );
      const plugin = createWebAccessPlugin();
      await plugin.initialize?.({ config: {}, env: {} });

      const out = await getTool(plugin, 'fetch_content').executor({ url: 'https://example.com' });
      const parsed = JSON.parse(toolText(out));

      expect(fetchMock).toHaveBeenCalledOnce();
      expect((fetchMock.mock.calls[0]![0] as string)).toBe('https://r.jina.ai/https://example.com/');
      expect(parsed.url).toBe('https://example.com');
      expect(parsed.content).toBe('# Hello world');
      expect(parsed.truncated).toBe(false);
      expect(parsed.error).toBeUndefined();
    });

    it('the timeout covers the body: headers then a stalled body still end the call', async () => {
      // A body stream that never ends unless the request's signal aborts, as undici's does.
      fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'));
          init.signal?.addEventListener('abort', () => controller.error(init.signal!.reason));
        },
      }), { status: 200 }));
      const plugin = createWebAccessPlugin();
      await plugin.initialize?.({ config: { fetchTimeoutMs: 50 }, env: {} });
      const started = Date.now();
      const parsed = JSON.parse(toolText(await getTool(plugin, 'fetch_content').executor({ url: 'https://example.com' })));
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(parsed.error).toMatch(/timeout|abort/i);
      expect(parsed.content).toBe('');
    });

    it('stopping the tool call cancels the request', async () => {
      const { runWithToolAbortSignal } = await import('../../src/lib/tool-abort.js');
      let seen: AbortSignal | undefined;
      fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        seen = init.signal ?? undefined;
        init.signal?.addEventListener('abort', () => reject(init.signal!.reason));
      }));
      const plugin = createWebAccessPlugin();
      await plugin.initialize?.({ config: {}, env: {} });
      const stop = new AbortController();
      const pending = runWithToolAbortSignal(stop.signal, () => getTool(plugin, 'fetch_content').executor({ url: 'https://example.com' }));
      await vi.waitFor(() => expect(seen).toBeDefined());
      stop.abort(new Error('stopped by the user'));
      const parsed = JSON.parse(toolText(await pending));
      expect(parsed.error).toMatch(/stopped by the user/);
    });

    it('truncates large responses to maxChars', async () => {
      const big = 'x'.repeat(5_000);
      fetchMock.mockResolvedValueOnce(new Response(big, { status: 200 }));
      const plugin = createWebAccessPlugin();
      await plugin.initialize?.({ config: {}, env: {} });

      const out = await getTool(plugin, 'fetch_content').executor({ url: 'https://example.com', maxChars: 1_000 });
      const parsed = JSON.parse(toolText(out));

      expect(parsed.content.length).toBe(1_000);
      expect(parsed.truncated).toBe(true);
    });

    it('returns an error response for an invalid URL without calling fetch', async () => {
      const plugin = createWebAccessPlugin();
      await plugin.initialize?.({ config: {}, env: {} });

      const out = await getTool(plugin, 'fetch_content').executor({ url: 'not-a-url' });
      const parsed = JSON.parse(toolText(out));

      expect(fetchMock).not.toHaveBeenCalled();
      expect(parsed.error).toMatch(/Invalid URL/);
    });

    it.each([
      'file:///etc/passwd',
      'http://localhost:3000/admin',
      'http://127.0.0.1/private',
      'http://169.254.169.254/latest/meta-data',
      'http://192.168.1.10/',
      'http://[::1]/',
      'https://user:password@example.com/private',
    ])('rejects non-public or credential-bearing target %s', async (url) => {
      const plugin = createWebAccessPlugin();
      await plugin.initialize?.({ config: {}, env: {} });

      const out = await getTool(plugin, 'fetch_content').executor({ url });
      const parsed = JSON.parse(toolText(out));

      expect(fetchMock).not.toHaveBeenCalled();
      expect(parsed.error).toMatch(/supported/);
    });

    it('sends the configured Jina API key as a Bearer token', async () => {
      fetchMock.mockResolvedValueOnce(new Response('ok', { status: 200 }));
      const plugin = createWebAccessPlugin();
      await plugin.initialize?.({ config: { jinaApiKey: 'jk_xyz' }, env: {} });

      await getTool(plugin, 'fetch_content').executor({ url: 'https://example.com' });

      const init = fetchMock.mock.calls[0]![1] as RequestInit;
      expect((init.headers as Record<string, string>).authorization).toBe('Bearer jk_xyz');
    });
  });

  describe('web_search', () => {
    it('uses Exa when an exaApiKey is configured', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          results: [
            { title: 'A', url: 'https://a.example', text: 'aaaa' },
            { title: 'B', url: 'https://b.example', snippet: 'bb' },
          ],
        }),
      );
      const plugin = createWebAccessPlugin();
      await plugin.initialize?.({ config: { exaApiKey: 'sk_exa' }, env: {} });

      const out = await getTool(plugin, 'web_search').executor({ query: 'hi', numResults: 5 });
      const parsed = JSON.parse(toolText(out));

      expect(fetchMock.mock.calls[0]![0]).toBe('https://api.exa.ai/search');
      const init = fetchMock.mock.calls[0]![1] as RequestInit;
      expect((init.headers as Record<string, string>)['x-api-key']).toBe('sk_exa');
      expect(parsed.provider).toBe('exa');
      expect(parsed.results).toHaveLength(2);
      expect(parsed.results[0].url).toBe('https://a.example');
    });

    it('falls back to Jina when Exa fails (with jina key configured)', async () => {
      fetchMock.mockResolvedValueOnce(new Response('boom', { status: 500 }));
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          data: [{ title: 'JinaHit', url: 'https://j.example', description: 'desc' }],
        }),
      );
      const plugin = createWebAccessPlugin();
      // Jina is no longer in the keyless fallback chain — caller must
      // configure jinaApiKey to participate.
      await plugin.initialize?.({ config: { exaApiKey: 'sk_exa', jinaApiKey: 'jk' }, env: {} });

      const out = await getTool(plugin, 'web_search').executor({ query: 'hi' });
      const parsed = JSON.parse(toolText(out));

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(parsed.provider).toBe('jina');
      expect(parsed.results[0].url).toBe('https://j.example');
    });

    it('uses Exa MCP as the keyless default provider', async () => {
      // Keyless path: pi-web-access pattern — call mcp.exa.ai/mcp with
      // a JSON-RPC tools/call body and parse the text-block response.
      const mcpText =
        'Title: Example One\nURL: https://x.example/1\nText: body of one\n---\n' +
        'Title: Example Two\nURL: https://x.example/2\nText: body of two';
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [{ type: 'text', text: mcpText }] },
        }),
      );
      const plugin = createWebAccessPlugin();
      await plugin.initialize?.({ config: {}, env: {} });

      const out = await getTool(plugin, 'web_search').executor({ query: 'q' });
      const parsed = JSON.parse(toolText(out));

      expect(fetchMock.mock.calls[0]![0]).toBe('https://mcp.exa.ai/mcp');
      const init = fetchMock.mock.calls[0]![1] as RequestInit;
      const body = JSON.parse(String(init.body));
      expect(body.method).toBe('tools/call');
      expect(body.params.name).toBe('web_search_exa');
      expect(body.params.arguments.query).toBe('q');

      expect(parsed.provider).toBe('exa');
      expect(parsed.results).toHaveLength(2);
      expect(parsed.results[0].url).toBe('https://x.example/1');
      expect(parsed.results[1].url).toBe('https://x.example/2');
    });

    it('returns an error response for an empty query', async () => {
      const plugin = createWebAccessPlugin();
      await plugin.initialize?.({ config: {}, env: {} });

      const out = await getTool(plugin, 'web_search').executor({ query: '   ' });
      const parsed = JSON.parse(toolText(out));

      expect(fetchMock).not.toHaveBeenCalled();
      expect(parsed.error).toMatch(/Empty query/);
      expect(parsed.results).toEqual([]);
    });

    it('honours an explicit provider override', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ data: [{ title: 'j', url: 'https://j.example', description: '' }] }),
      );
      const plugin = createWebAccessPlugin();
      // exaApiKey configured, but the call forces jina anyway
      await plugin.initialize?.({ config: { exaApiKey: 'sk' }, env: {} });

      const out = await getTool(plugin, 'web_search').executor({ query: 'q', provider: 'jina' });
      const parsed = JSON.parse(toolText(out));

      expect((fetchMock.mock.calls[0]![0] as string).startsWith('https://s.jina.ai/')).toBe(true);
      expect(parsed.provider).toBe('jina');
    });
  });

  describe('plugin manifest', () => {
    it('declares the expected abilities', () => {
      const plugin = createWebAccessPlugin();
      expect(plugin.name).toBe('web-access');
      expect(plugin.abilities).toEqual({
        'internet:search': ['web_search'],
        'internet:fetch': ['fetch_content'],
      });
      expect(plugin.tools.map(t => t.name).sort()).toEqual(['fetch_content', 'web_search']);
    });
  });
});
