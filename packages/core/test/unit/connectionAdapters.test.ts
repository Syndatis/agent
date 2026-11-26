import { describe, expect, it } from 'vitest';

import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';
import {
  applyConnectionAdapters,
  collectAdapterHeaders,
  createAdapterContext,
  listConnectionAdapters,
  registerConnectionAdapter,
  resolveConnectionAdapters,
  type ConnectionAdapter,
} from '../../src/services/ConnectionAdapters.js';
import { ConnectionService } from '../../src/services/ConnectionService.js';
import type { ConnectionConfig } from '../../src/types/connection.js';

function connection(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: 'test',
    name: 'Test',
    provider: 'openai-compatible',
    apiKey: 'k',
    ...overrides,
  } as ConnectionConfig;
}

/**
 * Headers the client actually puts on the wire.
 *
 * Asserted by intercepting fetch and issuing one request rather than by
 * reading the SDK's private `_options`, so the test pins the behaviour that
 * matters (the header reaches the provider) and survives SDK internals moving.
 *
 * The executor is built INSIDE the interception window on purpose: the SDK
 * binds its fetch implementation at client construction, so a stub installed
 * afterwards is never consulted.
 */
async function sentHeaders(
  create: () => Promise<OpenAILLMExecutor>,
): Promise<Record<string, string>> {
  const original = globalThis.fetch;
  let captured: Record<string, string> | null = null;
  globalThis.fetch = (async (_input: unknown, init?: { headers?: HeadersInit }) => {
    captured = Object.fromEntries(new Headers(init?.headers ?? {}).entries());
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;

  try {
    const executor = await create();
    const client = (executor as unknown as {
      openai: { chat: { completions: { create(body: unknown): Promise<unknown> } } };
    }).openai;
    await client.chat.completions
      .create({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })
      .catch(() => undefined);
  } finally {
    globalThis.fetch = original;
  }

  if (captured === null) throw new Error('the client never issued a request');
  return captured;
}

describe('connection adapters', () => {
  describe('matching', () => {
    it('matches OpenCode on host, not on provider', () => {
      // These connections are configured as generic openai-compatible, so the
      // provider field cannot be what identifies them.
      const matched = resolveConnectionAdapters(
        connection({ baseUrl: 'https://opencode.ai/zen/go/v1' }),
      );
      expect(matched.map((a) => a.name)).toContain('opencode');
    });

    it('matches OpenCode subdomains', () => {
      const matched = resolveConnectionAdapters(
        connection({ baseUrl: 'https://api.opencode.ai/v1' }),
      );
      expect(matched.map((a) => a.name)).toContain('opencode');
    });

    it('does not match unrelated hosts, including lookalikes', () => {
      for (const baseUrl of [
        'https://api.openai.com/v1',
        'http://127.0.0.1:1234/v1',
        'https://notopencode.ai/v1',
        'https://opencode.ai.evil.test/v1',
      ]) {
        const names = resolveConnectionAdapters(connection({ baseUrl })).map((a) => a.name);
        expect(names, baseUrl).not.toContain('opencode');
      }
    });

    it('tolerates a missing or unparseable baseUrl', () => {
      expect(() => resolveConnectionAdapters(connection({ baseUrl: undefined }))).not.toThrow();
      expect(() => resolveConnectionAdapters(connection({ baseUrl: 'not a url' }))).not.toThrow();
    });

    it('survives an adapter whose predicate throws', () => {
      registerConnectionAdapter({
        name: 'test-throwing',
        matches: () => {
          throw new Error('boom');
        },
      });
      expect(() => resolveConnectionAdapters(connection())).not.toThrow();
      expect(resolveConnectionAdapters(connection()).map((a) => a.name)).not.toContain(
        'test-throwing',
      );
    });
  });

  describe('session id', () => {
    it('is stable within one context and distinct across contexts', () => {
      const config = connection({ baseUrl: 'https://opencode.ai/zen/go/v1' });
      const a = createAdapterContext(config);
      const b = createAdapterContext(config);

      expect(collectAdapterHeaders(config, a)['x-opencode-session']).toBe(a.sessionId);
      expect(a.sessionId).not.toBe(b.sessionId);
    });

    it('honours an explicit id over a generated one, for resumed runs', () => {
      const config = connection({ baseUrl: 'https://opencode.ai/zen/go/v1' });
      const context = createAdapterContext(config, 'resumed-run-42');
      expect(collectAdapterHeaders(config, context)['x-opencode-session']).toBe('resumed-run-42');
    });

    it('honours a pinned metadata.sessionId', () => {
      const config = connection({
        baseUrl: 'https://opencode.ai/zen/go/v1',
        metadata: { sessionId: 'pinned' },
      });
      expect(createAdapterContext(config).sessionId).toBe('pinned');
    });

    it('prefers the explicit argument over the pinned value', () => {
      const config = connection({
        baseUrl: 'https://opencode.ai/zen/go/v1',
        metadata: { sessionId: 'pinned' },
      });
      expect(createAdapterContext(config, 'explicit').sessionId).toBe('explicit');
    });
  });

  describe('metadata.headers escape hatch', () => {
    it('carries arbitrary headers with no adapter code', () => {
      const config = connection({ metadata: { headers: { 'x-tenant': 'acme' } } });
      expect(collectAdapterHeaders(config, createAdapterContext(config))).toEqual({
        'x-tenant': 'acme',
      });
    });

    it('coerces numbers and booleans, dropping unrepresentable values', () => {
      const config = connection({
        metadata: { headers: { n: 1, b: true, nested: { a: 1 }, nope: null } },
      });
      expect(collectAdapterHeaders(config, createAdapterContext(config))).toEqual({
        n: '1',
        b: 'true',
      });
    });

    it('overrides a built-in adapter on the same key', () => {
      // metadata-headers is registered last, so an operator can always
      // override a computed value without touching core.
      const config = connection({
        baseUrl: 'https://opencode.ai/zen/go/v1',
        metadata: { headers: { 'x-opencode-session': 'forced' } },
      });
      expect(collectAdapterHeaders(config, createAdapterContext(config))['x-opencode-session']).toBe(
        'forced',
      );
    });

    it('ignores a non-object metadata.headers', () => {
      const config = connection({ metadata: { headers: 'nope' } });
      expect(collectAdapterHeaders(config, createAdapterContext(config))).toEqual({});
    });
  });

  describe('registry', () => {
    it('replaces an adapter of the same name rather than duplicating it', () => {
      const before = listConnectionAdapters().length;
      const first: ConnectionAdapter = { name: 'test-dup', matches: () => false };
      registerConnectionAdapter(first);
      registerConnectionAdapter({ name: 'test-dup', matches: () => false });
      expect(listConnectionAdapters().filter((a) => a.name === 'test-dup')).toHaveLength(1);
      expect(listConnectionAdapters().length).toBe(before + 1);
    });

    it('keeps metadata.headers last, so a registered adapter cannot override them', () => {
      registerConnectionAdapter({
        name: 'test-late-header',
        matches: () => true,
        headers: () => ({ 'x-tenant': 'adapter' }),
      });
      expect(listConnectionAdapters().at(-1)?.name).toBe('metadata-headers');
      const config = connection({ metadata: { headers: { 'x-tenant': 'own' } } });
      expect(collectAdapterHeaders(config, createAdapterContext(config))['x-tenant']).toBe('own');
    });

    it('runs the post-construction hook', () => {
      const seen: string[] = [];
      registerConnectionAdapter({
        name: 'test-apply',
        matches: (c) => c.id === 'apply-me',
        apply: (_executor, _config, context) => seen.push(context.sessionId),
      });
      const config = connection({ id: 'apply-me' });
      const context = createAdapterContext(config, 'sid');
      applyConnectionAdapters({} as never, config, context);
      expect(seen).toEqual(['sid']);
    });
  });

  describe('end to end through createExecutor', () => {
    it('sends the OpenCode session header on every request', async () => {
      const headers = await sentHeaders(
        () =>
          ConnectionService.createExecutor(
            connection({ baseUrl: 'https://opencode.ai/zen/go/v1', model: 'hy3' }),
            { sessionId: 'conv-1' },
          ) as Promise<OpenAILLMExecutor>,
      );

      expect(headers['x-opencode-session']).toBe('conv-1');
    });

    it('leaves unrelated providers without adapter headers', async () => {
      const headers = await sentHeaders(
        () =>
          ConnectionService.createExecutor(
            connection({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' }),
          ) as Promise<OpenAILLMExecutor>,
      );

      // Guard against a vacuous pass: the request must really have happened.
      expect(headers.authorization).toBeDefined();
      expect(headers['x-opencode-session']).toBeUndefined();
    });

    it('generates a distinct session per executor when none is supplied', async () => {
      const config = connection({ baseUrl: 'https://opencode.ai/zen/go/v1', model: 'hy3' });
      const build = () => ConnectionService.createExecutor(config) as Promise<OpenAILLMExecutor>;

      const first = (await sentHeaders(build))['x-opencode-session'];
      const second = (await sentHeaders(build))['x-opencode-session'];
      expect(first).toBeTruthy();
      expect(first).not.toBe(second);
    });
  });
});
