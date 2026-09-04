import { describe, expect, it } from 'vitest';

import AnthropicLLMExecutor, { normalizeAnthropicBaseUrl } from '../../src/classes/AnthropicLLMExecutor.js';

/**
 * The Anthropic provider must support a custom endpoint (an
 * Anthropic-compatible proxy / gateway / self-host) instead of being
 * pinned to api.anthropic.com. The constructor takes an optional
 * `baseUrl` (apiKey-first, to stay backward-compatible with the many
 * existing `new AnthropicLLMExecutor(apiKey)` call sites) and forwards
 * it to the SDK as `baseURL`. A blank/omitted value keeps the SDK
 * default. The SDK's `baseURL` is the ground truth we assert against.
 */
function sdkBaseURL(exec: AnthropicLLMExecutor): string {
  // anthropicClient is protected; reach it for the test only.
  return (exec as unknown as { anthropicClient: { baseURL: string } }).anthropicClient.baseURL;
}

describe('AnthropicLLMExecutor — custom endpoint support', () => {
  it('defaults to the Anthropic endpoint when no baseUrl is given (backward-compatible)', () => {
    const exec = new AnthropicLLMExecutor('test-key');
    expect(sdkBaseURL(exec)).toContain('api.anthropic.com');
  });

  it('uses a custom baseUrl when provided', () => {
    const exec = new AnthropicLLMExecutor('test-key', 'https://my-proxy.example.com');
    expect(sdkBaseURL(exec)).toBe('https://my-proxy.example.com');
  });

  it('treats a blank/whitespace baseUrl as "use the default"', () => {
    for (const blank of ['', '   ', undefined]) {
      const exec = new AnthropicLLMExecutor('test-key', blank);
      expect(sdkBaseURL(exec)).toContain('api.anthropic.com');
    }
  });

  it('accepts the base WITH or WITHOUT /v1 — both resolve to the same SDK base', () => {
    // The SDK appends `/v1/messages` itself, so a user-entered `/v1` must be
    // stripped or requests double to `/v1/v1/messages`. Both forms must land
    // on the same origin so inference works exactly like model-listing.
    const withV1 = new AnthropicLLMExecutor('test-key', 'https://host.example.com/v1');
    const withoutV1 = new AnthropicLLMExecutor('test-key', 'https://host.example.com');
    const withV1Slash = new AnthropicLLMExecutor('test-key', 'https://host.example.com/v1/');
    expect(sdkBaseURL(withV1)).toBe('https://host.example.com');
    expect(sdkBaseURL(withoutV1)).toBe('https://host.example.com');
    expect(sdkBaseURL(withV1Slash)).toBe('https://host.example.com');
  });
});

describe('normalizeAnthropicBaseUrl', () => {
  it('strips a trailing /v1 and trailing slashes (with or without /v1 → same)', () => {
    expect(normalizeAnthropicBaseUrl('https://host')).toBe('https://host');
    expect(normalizeAnthropicBaseUrl('https://host/')).toBe('https://host');
    expect(normalizeAnthropicBaseUrl('https://host/v1')).toBe('https://host');
    expect(normalizeAnthropicBaseUrl('https://host/v1/')).toBe('https://host');
    expect(normalizeAnthropicBaseUrl('https://host/V1')).toBe('https://host'); // case-insensitive
    // A nested base keeps its path, only the /v1 segment is dropped.
    expect(normalizeAnthropicBaseUrl('https://host/proxy/v1')).toBe('https://host/proxy');
  });

  it('returns undefined for empty / whitespace (→ SDK default)', () => {
    expect(normalizeAnthropicBaseUrl(undefined)).toBeUndefined();
    expect(normalizeAnthropicBaseUrl('')).toBeUndefined();
    expect(normalizeAnthropicBaseUrl('   ')).toBeUndefined();
  });
});
