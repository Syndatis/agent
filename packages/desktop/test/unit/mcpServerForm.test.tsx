/**
 * @vitest-environment jsdom
 *
 * The MCP server editor with remote transports: what the form sends for an
 * http server, what it keeps when a server changes transport, and what a
 * test result says.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import MCPServerForm from '../../src/components/MCPServerForm';
import type { McpServerConfig } from '../../src/lib/api';
import {
  describeTarget,
  describeTestSuccess,
  formatHeaders,
  parseHeaders,
  transportOf,
} from '../../src/lib/mcp-config';

afterEach(cleanup);

async function chooseTransport(label: string): Promise<void> {
  fireEvent.click(document.getElementById('type')!);
  const option = await screen.findByRole('option', { name: label });
  await act(async () => {
    fireEvent.mouseDown(option);
  });
}

function type(id: string, value: string) {
  fireEvent.change(document.getElementById(id)!, { target: { value } });
}

async function submit() {
  await act(async () => {
    fireEvent.click(screen.getByText('Save Server'));
  });
}

describe('MCPServerForm with a remote transport', () => {
  it('sends a url and parsed headers for an http server, and no command', async () => {
    const onSave = vi.fn(async (_c: McpServerConfig) => undefined);
    render(<MCPServerForm onSave={onSave} onCancel={() => {}} />);
    type('name', 'github');
    await chooseTransport('Streamable HTTP (remote)');
    expect(document.getElementById('command')).toBeNull();
    type('url', 'https://api.githubcopilot.com/mcp/');
    type('headers', 'Authorization: Bearer ${GITHUB_PAT}\nX-Trace: on');
    await submit();

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0][0];
    expect(saved).toMatchObject({
      name: 'github',
      type: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer ${GITHUB_PAT}', 'X-Trace': 'on' },
    });
    expect(saved).not.toHaveProperty('command');
    expect(saved).not.toHaveProperty('env');
  });

  it('refuses a missing or non-http url and a malformed header line', async () => {
    const onSave = vi.fn(async () => undefined);
    render(<MCPServerForm onSave={onSave} onCancel={() => {}} />);
    type('name', 'x');
    await chooseTransport('SSE (remote, older protocol)');
    await submit();
    expect(screen.getByText('URL is required')).toBeTruthy();

    type('url', 'ftp://example.com/sse');
    type('headers', 'no colon here');
    await submit();
    expect(screen.getByText('URL must start with http:// or https://')).toBeTruthy();
    expect(screen.getByText('Not a "Name: value" line: no colon here')).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('drops the stdio fields when an existing server is switched to http, keeping its abilities', async () => {
    const onSave = vi.fn(async (_c: McpServerConfig) => undefined);
    const existing: McpServerConfig = {
      name: 'search',
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'search-mcp'],
      env: { KEY: 'v' },
      abilities: { 'internet:search': ['search'] },
    };
    render(<MCPServerForm server={existing} onSave={onSave} onCancel={() => {}} />);
    await chooseTransport('Streamable HTTP (remote)');
    type('url', 'http://192.0.2.20:8000/mcp');
    await submit();
    const saved = onSave.mock.calls[0][0];
    expect(saved).toMatchObject({ type: 'http', url: 'http://192.0.2.20:8000/mcp', abilities: { 'internet:search': ['search'] } });
    expect(saved).not.toHaveProperty('command');
  });

  it('still requires a command for stdio', async () => {
    const onSave = vi.fn(async () => undefined);
    render(<MCPServerForm onSave={onSave} onCancel={() => {}} />);
    type('name', 'local');
    await submit();
    expect(screen.getByText('Command is required')).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('shows what a successful test connected to', async () => {
    const onTest = vi.fn(async () => ({ success: true, detail: describeTestSuccess({ toolCount: 3, transport: 'sse' }) }));
    render(<MCPServerForm onSave={vi.fn()} onCancel={() => {}} onTest={onTest} />);
    type('name', 'r');
    await chooseTransport('Streamable HTTP (remote)');
    type('url', 'https://mcp.example.com/mcp');
    await act(async () => {
      fireEvent.click(screen.getByText('Test Server'));
    });
    expect(screen.getByText('✓ Connected over SSE · 3 tools')).toBeTruthy();
  });
});

describe('saved env and header values', () => {
  const placeholder = (field: string, key: string) => `********stored-value:search:${field}:${key}`;
  const existing: McpServerConfig = {
    name: 'search',
    type: 'stdio',
    command: 'npx',
    env: { TOKEN: placeholder('env', 'TOKEN'), MODE: placeholder('env', 'MODE') },
  };
  const envBox = () => document.getElementById('env') as HTMLTextAreaElement;

  it('show as unchanged, never as the placeholder, and go back as it', async () => {
    const onSave = vi.fn(async (_c: McpServerConfig) => undefined);
    render(<MCPServerForm server={existing} onSave={onSave} onCancel={() => {}} />);
    fireEvent.focus(envBox());
    expect(envBox().value).toBe('TOKEN=(saved value, unchanged)\nMODE=(saved value, unchanged)');
    type('env', 'TOKEN=(saved value, unchanged)\nMODE=fast\nEXTRA=1');
    await submit();
    expect(onSave.mock.calls[0][0].env).toEqual({ TOKEN: placeholder('env', 'TOKEN'), MODE: 'fast', EXTRA: '1' });
  });

  it('refuse text typed around a saved value, and one moved to a new name', async () => {
    const onSave = vi.fn(async () => undefined);
    render(<MCPServerForm server={existing} onSave={onSave} onCancel={() => {}} />);
    type('env', 'TOKEN=(saved value, unchanged)abc');
    await submit();
    expect(screen.getByText('TOKEN: replace all of "(saved value, unchanged)" with the new value, or leave it as it is.')).toBeTruthy();
    type('env', 'OTHER=(saved value, unchanged)');
    await submit();
    expect(screen.getByText('OTHER has no saved value: enter its value.')).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('keep a saved header the same way', async () => {
    const onSave = vi.fn(async (_c: McpServerConfig) => undefined);
    const remote: McpServerConfig = { name: 'search', type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: placeholder('headers', 'Authorization') } };
    render(<MCPServerForm server={remote} onSave={onSave} onCancel={() => {}} />);
    expect((document.getElementById('headers') as HTMLTextAreaElement).value).toBe('Authorization: (saved value, unchanged)');
    await submit();
    expect(onSave.mock.calls[0][0].headers).toEqual({ Authorization: placeholder('headers', 'Authorization') });
  });
});

describe('mcp-config helpers', () => {
  it('parses and formats headers, reporting lines that are not headers', () => {
    expect(parseHeaders('A: 1\n\n B : two words \nbad line\n: novalue')).toEqual({
      headers: { A: '1', B: 'two words' },
      invalid: ['bad line', ': novalue'],
    });
    expect(formatHeaders({ A: '1', B: '2' })).toBe('A: 1\nB: 2');
    expect(formatHeaders(undefined)).toBe('');
  });

  it('reads the transport and describes the target', () => {
    expect(transportOf({ type: 'streamable-http' })).toBe('http');
    expect(transportOf({})).toBe('stdio');
    expect(describeTarget({ name: 'a', command: 'npx', args: ['-y', 'x'] })).toBe('npx -y x');
    expect(describeTarget({ name: 'b', type: 'sse', url: 'https://x/sse' })).toBe('https://x/sse');
    expect(describeTestSuccess({ toolCount: 1, transport: 'http' })).toBe('Connected over Streamable HTTP · 1 tool');
  });
});
