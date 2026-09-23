import { describe, expect, it } from 'vitest';

import {
  cleanMcpServer,
  describeMcpTest,
  mcpServerFields,
  parseHeaderLines,
  transportOf,
} from '../../src/webview/forms/mcp-fields';

/**
 * The MCP server form in the extension: its fields follow the transport, and
 * a server saved under one transport carries no fields of the other.
 */
describe('mcpServerFields', () => {
  const keys = (type: unknown) => mcpServerFields(type).map((f) => f.key);

  it('asks a stdio server for a command line', () => {
    expect(keys(undefined)).toEqual(['name', 'type', 'command', 'args', 'env']);
    expect(keys('stdio')).toEqual(['name', 'type', 'command', 'args', 'env']);
  });

  it('asks a remote server for a url and headers instead', () => {
    expect(keys('http')).toEqual(['name', 'type', 'url', 'headers']);
    expect(keys('sse')).toEqual(['name', 'type', 'url', 'headers']);
    expect(keys('streamable-http')).toEqual(['name', 'type', 'url', 'headers']);
    expect(mcpServerFields('http').find((f) => f.key === 'url')?.required).toBe(true);
    expect(mcpServerFields('http').find((f) => f.key === 'type')?.options).toEqual(['stdio', 'http', 'sse']);
  });

  it('round-trips headers through the textarea', () => {
    const field = mcpServerFields('http').find((f) => f.key === 'headers')!;
    const text = field.format!({ Authorization: 'Bearer ${T}', 'X-A': '1' });
    expect(text).toBe('Authorization: Bearer ${T}\nX-A: 1');
    expect(field.parse!(text)).toEqual({ Authorization: 'Bearer ${T}', 'X-A': '1' });
  });
});

describe('parseHeaderLines', () => {
  it('skips lines that are not headers', () => {
    expect(parseHeaderLines('A: 1\nnot a header\n: x\nB C: 2\n\nD:3')).toEqual({ A: '1', D: '3' });
  });
});

describe('cleanMcpServer', () => {
  it('drops stdio fields from a remote server and normalises the type', () => {
    expect(
      cleanMcpServer({ name: 'r', type: 'streamable-http', url: 'https://x/mcp', command: 'npx', args: ['a'], env: { K: 'v' } }),
    ).toEqual({ name: 'r', type: 'http', url: 'https://x/mcp' });
  });

  it('drops remote fields from a stdio server, keeping everything else', () => {
    expect(
      cleanMcpServer({ name: 's', command: 'npx', url: 'https://x', headers: { A: '1' }, abilities: { 'a:b': ['t'] } }),
    ).toEqual({ name: 's', type: 'stdio', command: 'npx', abilities: { 'a:b': ['t'] } });
  });
});

describe('transportOf / describeMcpTest', () => {
  it('reads the transport', () => {
    expect(transportOf('sse')).toBe('sse');
    expect(transportOf('whatever')).toBe('stdio');
  });

  it('says which protocol answered and how many tools it has', () => {
    expect(describeMcpTest({ ok: true, toolCount: 12, transport: 'sse' })).toBe('Connected over SSE · 12 tools.');
    expect(describeMcpTest({ ok: true, toolCount: 1, transport: 'http' })).toBe('Connected over Streamable HTTP · 1 tool.');
    expect(describeMcpTest({ ok: false })).toBe('Server did not respond.');
  });
});
