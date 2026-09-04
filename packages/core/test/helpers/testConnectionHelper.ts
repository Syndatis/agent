/**
 * Test Connection Helper
 *
 * Utilities for integration tests that need real LLM connections.
 *
 * The canonical integration-test executor is resolved via
 *   ~/.synagent/.env  →  TEST_CONNECTION_ID  →  ~/.synagent/connections/{id}.json
 * and instantiated through ConnectionService.createExecutor — the same
 * dispatch used at runtime, so test and prod behaviour cannot drift.
 *
 * For provider-specific tests (GeminiLLMExecutor.test, Mistral…), use
 * the `hasXxxApiKey()` helpers to skip when the relevant key is absent.
 */

import type { LLMExecutor } from '../../src/classes/LLMExecutor.js';
import { ConnectionService } from '../../src/services/ConnectionService.js';
import { EnvService } from '../../src/services/EnvService.js';
import type { ConnectionConfig } from '../../src/types/connection.js';

export interface TestEnvConfig {
  TEST_CONNECTION_ID?: string;
  TEST_TIMEOUT?: number;
}

function liveTestsDisabled(): boolean {
  return process.env.SYNDATIS_SKIP_LIVE_TESTS === '1';
}

/** @deprecated Use EnvService.readEnvFile() directly. Kept for callers. */
export function readTestEnv(): TestEnvConfig {
  const env = EnvService.readEnvFile();
  const out: TestEnvConfig = {};
  if (env.TEST_CONNECTION_ID) out.TEST_CONNECTION_ID = env.TEST_CONNECTION_ID;
  if (env.TEST_TIMEOUT) {
    const n = parseInt(env.TEST_TIMEOUT, 10);
    if (!Number.isNaN(n)) out.TEST_TIMEOUT = n;
  }
  return out;
}

export function getTestConnectionId(): string | undefined {
  return EnvService.get('TEST_CONNECTION_ID');
}

export function getTestTimeout(): number {
  const fromEnv = EnvService.get('TEST_TIMEOUT');
  const n = fromEnv ? parseInt(fromEnv, 10) : NaN;
  return Number.isNaN(n) ? 60000 : n;
}

/** Load the ConnectionConfig referenced by TEST_CONNECTION_ID, or null. */
export async function loadTestConnectionConfig(): Promise<ConnectionConfig | null> {
  const id = getTestConnectionId();
  if (!id) {
    console.warn('TEST_CONNECTION_ID not set. Integration tests may be skipped.');
    return null;
  }
  try {
    return await ConnectionService.getConnection(id);
  } catch (err) {
    console.warn(`Failed to load TEST_CONNECTION_ID='${id}':`, err);
    return null;
  }
}

/**
 * Build an LLM executor from the configured TEST_CONNECTION_ID.
 * Returns null when the connection is unset, missing, or invalid.
 */
export async function createTestExecutor(): Promise<LLMExecutor | null> {
  const config = await loadTestConnectionConfig();
  if (!config) return null;
  try {
    return await ConnectionService.createExecutor(config);
  } catch (err) {
    console.warn(`Failed to instantiate test executor for '${config.id}':`, err);
    return null;
  }
}

/**
 * Create the configured executor for a suite that has already been selected
 * with `describe.runIf(shouldRunIntegrationTests())`. Once selected, a bad
 * connection is a setup failure—not a passing test with an early return.
 */
export async function requireTestExecutor(): Promise<LLMExecutor> {
  const executor = await createTestExecutor();
  if (!executor) {
    throw new Error('TEST_CONNECTION_ID is configured, but its executor could not be created');
  }
  return executor;
}

/**
 * Integration tests should gate on this so they are reported as skipped on
 * plain CI.  Set SYNDATIS_SKIP_LIVE_TESTS=1 to run the repository's
 * self-contained integration checks without contacting a locally configured
 * provider.
 */
export function shouldRunIntegrationTests(): boolean {
  if (liveTestsDisabled()) return false;
  return !!getTestConnectionId();
}

export async function getTestConnectionDescription(): Promise<string> {
  const config = await loadTestConnectionConfig();
  if (!config) return 'No connection configured';
  return `${config.name} (${config.provider}${config.model ? `: ${config.model}` : ''})`;
}

// ---------------------------------------------------------------------------
// Provider-specific skip helpers
//
// Provider-pinned integration tests (GeminiLLMExecutor.test.ts,
// LLMAgent.Mistral.test.ts, etc.) should use these: they return false when
// the relevant API key is empty/missing so the test can skip cleanly.
// ---------------------------------------------------------------------------

export function hasOpenAIKey(): boolean     { return !liveTestsDisabled() && EnvService.has('OPENAI_API_KEY'); }
export function hasAnthropicKey(): boolean  { return !liveTestsDisabled() && EnvService.has('ANTHROPIC_API_KEY'); }
export function hasMistralKey(): boolean    { return !liveTestsDisabled() && EnvService.has('MISTRAL_API_KEY'); }
export function hasGeminiKey(): boolean     { return !liveTestsDisabled() && EnvService.has('GEMINI_API_KEY'); }
export function hasOpenRouterKey(): boolean { return !liveTestsDisabled() && EnvService.has('OPENROUTER_API_KEY'); }

/**
 * Generic provider key check, usable when a test receives a provider
 * name dynamically. Returns true for local-only providers (lmstudio,
 * ollama) since they don't use an API key.
 */
export function hasProviderKey(provider: string): boolean {
  if (liveTestsDisabled()) return false;
  switch (provider.toLowerCase()) {
    case 'openai':
    case 'openai-compatible':
      return hasOpenAIKey();
    case 'anthropic':   return hasAnthropicKey();
    case 'mistral':     return hasMistralKey();
    case 'gemini':
    case 'google':      return hasGeminiKey();
    case 'openrouter':  return hasOpenRouterKey();
    case 'lmstudio':
    case 'ollama':      return true;
    default:            return false;
  }
}
