import { describe, expect, it } from 'vitest';

import { isLocalEndpoint } from '../../src/lib/endpoint-locality.js';

/**
 * Decides how long the streaming watchdog waits for a first token: a local
 * model gets minutes of prefill, a hosted gateway does not.
 */
describe('isLocalEndpoint', () => {
  it.each([
    'http://localhost:1234/v1',
    'http://app.localhost:3000/v1',
    'http://127.0.0.1:8080/v1',
    'http://[::1]:8080/v1',
    'http://0.0.0.0:2345/v1',
    'http://10.0.0.5/v1',
    'http://172.16.4.4:8000/v1',
    'http://172.31.255.1/v1',
    'http://192.0.2.10:8080/v1',
    'http://169.254.10.10/v1',
    'http://[fd12:3456::1]:8080/v1',
    'http://[fe80::1]:8080/v1',
    'http://strixhalo:2345/v1',
    'http://llama.local:8080/v1',
    'http://gpu-box.lan/v1',
    'https://inference.internal/v1',
    'http://nas.home.arpa:8080/v1',
  ])('%s is local', (url) => {
    expect(isLocalEndpoint(url)).toBe(true);
  });

  it.each([
    'https://opencode.ai/zen/go/v1',
    'https://api.openai.com/v1',
    'https://openrouter.ai/api/v1',
    'https://llm.chutes.ai/v1',
    'http://172.32.0.1/v1', // just outside 172.16/12
    'http://192.169.0.1/v1',
    'http://11.0.0.1/v1',
    'https://8.8.8.8/v1',
  ])('%s is remote', (url) => {
    expect(isLocalEndpoint(url)).toBe(false);
  });

  it('treats what it cannot parse as local — the generous allowance is the safe default', () => {
    expect(isLocalEndpoint(undefined)).toBe(true);
    expect(isLocalEndpoint('')).toBe(true);
    expect(isLocalEndpoint('not a url')).toBe(true);
  });
});
