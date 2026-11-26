// @vitest-environment jsdom
/**
 * The connection form (`webview/forms/main.ts`) and a saved key. A read gives
 * the key out as a placeholder (`********stored-key:<id>`); the field must not
 * show it as a key, typing must not append to it, and listing models for the
 * saved connection names the connection instead of sending a key.
 */
import { beforeAll, describe, expect, it } from 'vitest';

const sent: Array<{ type: string; [k: string]: unknown }> = [];
const post = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { data }));

const context = {
  providers: ['openai-compatible'],
  modelListingProviders: ['openai-compatible'],
  connections: [],
  mcpServers: [],
  nativePlugins: [],
  workflows: [],
};

beforeAll(async () => {
  document.body.innerHTML = '<div id="root"></div>';
  (globalThis as any).acquireVsCodeApi = () => ({
    postMessage: (m: { type: string }) => sent.push(m),
    setState: () => undefined,
    getState: () => undefined,
  });
  await import('../../src/webview/forms/main');
});

function open(apiKey?: string): HTMLInputElement {
  post({
    type: 'init',
    kind: 'connection',
    mode: 'edit',
    value: { id: 'c1', name: 'Local', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:8080/v1', ...(apiKey ? { apiKey } : {}) },
    context,
  });
  return document.getElementById('f-apiKey') as HTMLInputElement;
}

function type(input: HTMLInputElement, text: string): void {
  input.value = text;
  input.dispatchEvent(new Event('input'));
}

describe('the connection form and a saved key', () => {
  it('shows an empty field that says the saved key is kept', () => {
    const input = open('********stored-key:c1');
    expect(input.value).toBe('');
    expect(input.getAttribute('placeholder')).toContain('Saved key kept');
  });

  it('lists models for the saved connection by its id, not by a key', () => {
    open('********stored-key:c1');
    sent.length = 0;
    (document.getElementById('f-model-fetch') as HTMLButtonElement).click();
    expect(sent.at(-1)).toMatchObject({ type: 'fetchModels', connectionId: 'c1', apiKey: undefined });
  });

  it('sends a retyped key whole, and keeps the saved one when the field is emptied again', () => {
    const input = open('********stored-key:c1');
    type(input, 'sk-new');
    sent.length = 0;
    (document.getElementById('f-model-fetch') as HTMLButtonElement).click();
    expect(sent.at(-1)).toMatchObject({ apiKey: 'sk-new', connectionId: undefined });

    type(input, '');
    sent.length = 0;
    (document.getElementById('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    expect(sent.at(-1)).toMatchObject({ type: 'save', value: { id: 'c1', apiKey: '********stored-key:c1' } });
  });
});
