// @vitest-environment jsdom
/**
 * LM Studio, Ollama, OpenRouter and Chutes are no provider types of their
 * own: the connection form offers their addresses, by name, as suggestions
 * for an openai-compatible connection's base URL.
 */
import { ALL_PROVIDERS } from '@syndatis-agent/api-client';
import { beforeAll, describe, expect, it } from 'vitest';

const post = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { data }));

const context = {
  // What the form panel passes.
  providers: [...ALL_PROVIDERS],
  modelListingProviders: ['openai', 'openai-compatible'],
  connections: [],
  mcpServers: [],
  nativePlugins: [],
  workflows: [],
};

beforeAll(async () => {
  document.body.innerHTML = '<div id="root"></div>';
  (globalThis as any).acquireVsCodeApi = () => ({ postMessage: () => undefined, setState: () => undefined, getState: () => undefined });
  await import('../../src/webview/forms/main');
});

function open(provider: string): HTMLInputElement {
  post({ type: 'init', kind: 'connection', mode: 'create', value: { id: '', name: '', provider }, context });
  return document.getElementById('f-baseUrl') as HTMLInputElement;
}

describe('the base URL of a connection', () => {
  it('offers the known servers by name for an openai-compatible connection', () => {
    const input = open('openai-compatible');
    const list = document.getElementById(input.getAttribute('list') ?? '');
    const offered = [...(list?.querySelectorAll('option') ?? [])].map((o) => [o.getAttribute('label'), o.getAttribute('value')]);
    expect(offered).toEqual([
      ['LM Studio', 'http://127.0.0.1:1234/v1'],
      ['Ollama', 'http://127.0.0.1:11434/v1'],
      ['OpenRouter', 'https://openrouter.ai/api/v1'],
      ['Chutes', 'https://llm.chutes.ai/v1'],
    ]);
  });

  it('offers none for another provider, and the provider list has no retired type', () => {
    const input = open('openai');
    expect(input.getAttribute('list')).toBeNull();
    const options = [...(document.getElementById('f-provider') as HTMLSelectElement).options].map((o) => o.value);
    expect(options).toEqual(['openai', 'anthropic', 'mistral', 'gemini', 'openai-compatible']);
  });
});
