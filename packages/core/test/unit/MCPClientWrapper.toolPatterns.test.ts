/**
 * Tests for mcp.json's tool-name pattern matching.
 *
 * mcp.json's `abilities` map lets a server declare which of its tools
 * provide which ability. Each value is an array of patterns; the
 * matcher supports `*` as a wildcard so a verbose server (Playwright,
 * smartsheet, etc.) can map a whole prefix family to one ability
 * without enumerating every tool by hand.
 */

import { describe, test, expect } from 'vitest';

import {
  MCPClientWrapper,
  toolMatchesPattern,
  toolMatchesAnyPattern,
} from '../../src/classes/MCPClientWrapper';

describe('toolMatchesPattern', () => {
  test('exact match', () => {
    expect(toolMatchesPattern('foo', 'foo')).toBe(true);
    expect(toolMatchesPattern('foo', 'bar')).toBe(false);
  });

  test('lone "*" matches every name', () => {
    expect(toolMatchesPattern('browser_click', '*')).toBe(true);
    expect(toolMatchesPattern('', '*')).toBe(true);
    expect(toolMatchesPattern('any.thing-here', '*')).toBe(true);
  });

  test('prefix glob', () => {
    expect(toolMatchesPattern('browser_click', 'browser_*')).toBe(true);
    expect(toolMatchesPattern('browser_', 'browser_*')).toBe(true); // empty tail allowed
    expect(toolMatchesPattern('Browser_click', 'browser_*')).toBe(false); // case-sensitive
    expect(toolMatchesPattern('foo_browser_click', 'browser_*')).toBe(false); // anchored to start
  });

  test('suffix glob', () => {
    expect(toolMatchesPattern('click_browser', '*_browser')).toBe(true);
    expect(toolMatchesPattern('browser', '*_browser')).toBe(false); // requires the underscore
  });

  test('middle glob', () => {
    expect(toolMatchesPattern('browser_click_v2', 'browser_*_v2')).toBe(true);
    expect(toolMatchesPattern('browser_v2', 'browser_*_v2')).toBe(false); // `*` requires non-empty for this shape (no — empty IS allowed) — actually IS allowed
  });

  test('empty `*` segments still match (zero-length wildcard)', () => {
    // `*` matches the empty string too — same convention as shells.
    expect(toolMatchesPattern('browser_v2', 'browser_*v2')).toBe(true);
  });

  test('regex metacharacters in tool names are matched literally', () => {
    // A tool literally named `foo.bar` must NOT be matched by the
    // pattern `foo.bar` if `.` were interpreted as regex — and a
    // pattern like `foo(*)` should not interpret the parens as a
    // capture group.
    expect(toolMatchesPattern('fooXbar', 'foo.bar')).toBe(false);
    expect(toolMatchesPattern('foo.bar', 'foo.bar')).toBe(true);
    expect(toolMatchesPattern('foo(123)', 'foo(*)')).toBe(true);
  });
});

describe('one syntax with the permission packs', () => {
  test('"?" matches exactly one character', () => {
    expect(toolMatchesPattern('fs_write', 'fs_?rite')).toBe(true);
    expect(toolMatchesPattern('fs_rite', 'fs_?rite')).toBe(false);
    expect(toolMatchesPattern('fs_wwrite', 'fs_?rite')).toBe(false);
  });

  test('a "*" backtracks across repeated segments', () => {
    expect(toolMatchesPattern('a_b_a_b_c', '*a_b_c')).toBe(true);
    expect(toolMatchesPattern('a_b_a_b_d', '*a_b_c')).toBe(false);
  });
});

describe('toolMatchesAnyPattern', () => {
  test('empty pattern list = match anything (legacy shorthand)', () => {
    expect(toolMatchesAnyPattern('anything', [])).toBe(true);
  });

  test('single-element ["*"] matches anything', () => {
    // The case from the user's actual mcp.json — Playwright server
    // with `["*"]` should grant the ability to every browser_* tool
    // it exposes.
    expect(toolMatchesAnyPattern('browser_click', ['*'])).toBe(true);
    expect(toolMatchesAnyPattern('browser_take_screenshot', ['*'])).toBe(true);
  });

  test('mixed exact + glob entries are unioned', () => {
    const patterns = ['clear_cache', 'browser_*'];
    expect(toolMatchesAnyPattern('clear_cache', patterns)).toBe(true);
    expect(toolMatchesAnyPattern('browser_navigate', patterns)).toBe(true);
    expect(toolMatchesAnyPattern('unrelated', patterns)).toBe(false);
  });

  test('multiple globs', () => {
    const patterns = ['browser_*', 'page_*'];
    expect(toolMatchesAnyPattern('browser_click', patterns)).toBe(true);
    expect(toolMatchesAnyPattern('page_navigate', patterns)).toBe(true);
    expect(toolMatchesAnyPattern('frame_evaluate', patterns)).toBe(false);
  });
});

describe('MCP transport validation', () => {
  // Remote transports are supported now (see mcpRemoteTransports.test.ts);
  // what still must hold is that a non-stdio entry never spawns its
  // `command`, and that a bad entry is reported rather than thrown, so it
  // cannot stop the servers after it from connecting.
  test('a remote entry never runs its command, and a bad one is reported, not thrown', async () => {
    const wrapper = new MCPClientWrapper();
    await expect(wrapper.initializeClientsFromConfig({
      servers: [
        { name: 'remote-server', type: 'sse', command: 'must-not-run' },
        { name: 'odd-server', type: 'carrier-pigeon', command: 'must-not-run' } as never,
      ],
    })).resolves.toBeUndefined();
    expect(wrapper.getConnectionError('remote-server')).toBe('an sse server needs a url');
    expect(wrapper.getConnectionError('odd-server')).toBe("unsupported MCP transport 'carrier-pigeon'");
    expect(wrapper.getClients().size).toBe(0);
    await wrapper.close();
  });
});

describe('MCP tools as executor tools', () => {
  function build(tools: unknown[]) {
    const wrapper = new MCPClientWrapper([]);
    (wrapper as unknown as { buildToolMap(server: string, tools: unknown[], abilities: Record<string, string[]>): void })
      .buildToolMap('srv', tools, {});
    return wrapper.getToolsForServer('srv')!;
  }

  test('keep each parameter\'s whole schema', () => {
    const [fill] = build([{
      name: 'browser_fill_form',
      inputSchema: {
        type: 'object',
        properties: { fields: { type: 'array', items: { type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'] } } },
        required: ['fields'],
      },
    }]);
    expect(fill.parameters).toEqual([expect.objectContaining({
      name: 'fields', type: 'array', required: true,
      items: { type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'] },
    })]);
  });

  test('are read-only exactly when the server says so', () => {
    const tools = build([
      { name: 'read', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      { name: 'read_and_destructive', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: true } },
      { name: 'write', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } },
      { name: 'unknown', inputSchema: { type: 'object' } },
    ]);
    expect(Object.fromEntries(tools.map((t) => [t.name, t.readOnly === true]))).toEqual({
      read: true, read_and_destructive: true, write: false, unknown: false,
    });
  });
});
