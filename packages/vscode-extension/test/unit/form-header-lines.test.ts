// @vitest-environment jsdom
/**
 * The MCP server form's header lines. A line that is not `Name: value` was
 * dropped without a word, so "Authorization Bearer x" saved a server with no
 * auth header and the user met a 401 later. The form names the line instead,
 * and does not save until it is fixed.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { headerLinesProblem } from '../../src/webview/forms/mcp-fields';

const sent: Array<{ type: string; [k: string]: unknown }> = [];
const post = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { data }));

beforeAll(async () => {
  document.body.innerHTML = '<div id="root"></div>';
  (globalThis as any).acquireVsCodeApi = () => ({
    postMessage: (m: { type: string }) => sent.push(m),
    setState: () => undefined,
    getState: () => undefined,
  });
  await import('../../src/webview/forms/main');
});

function type(text: string): void {
  const headers = document.getElementById('f-headers') as HTMLTextAreaElement;
  headers.value = text;
  headers.dispatchEvent(new Event('input'));
}

function submit(): void {
  (document.getElementById('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
}

describe('headerLinesProblem', () => {
  it('names the first line that is not Name: value', () => {
    expect(headerLinesProblem('Authorization: Bearer x\n\nX-Team: core')).toBeUndefined();
    expect(headerLinesProblem('X-Team: core\nAuthorization Bearer x')).toBe('Line 2 is not "Name: value": Authorization Bearer x');
    expect(headerLinesProblem(': value')).toBe('Line 1 is not "Name: value": : value');
    expect(headerLinesProblem('My Header: v')).toBe('Line 1: a header name has no spaces ("My Header").');
  });
});

describe('the MCP server form', () => {
  it('refuses to save a header line it cannot read, and saves once it is fixed', () => {
    post({
      type: 'init',
      kind: 'mcpServer',
      mode: 'edit',
      value: { name: 'remote', type: 'http', url: 'https://mcp.example.com/mcp', headers: {} },
      context: { providers: [], modelListingProviders: [], connections: [], mcpServers: [], nativePlugins: [], workflows: [] },
    });
    type('Authorization Bearer x');
    sent.length = 0;
    submit();
    expect(sent.some((m) => m.type === 'save')).toBe(false);
    expect(document.querySelector('.field[data-field="headers"] .field-error')?.textContent).toContain('Line 1 is not "Name: value"');

    type('Authorization: Bearer x');
    submit();
    expect(sent.at(-1)).toMatchObject({ type: 'save', value: { headers: { Authorization: 'Bearer x' } } });
  });
});
