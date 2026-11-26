/** The providers the connection form offers and what each one needs. */

import { PROVIDER_DEFAULT_BASE_URLS as DEFAULT_URLS } from '@syndatis-agent/core/types/connection';

type ModelSource = 'openai' | 'anthropic' | 'mistral' | 'gemini' | 'lmstudio' | 'ollama' | 'openai-compatible';

export interface ProviderInfo {
  value: string;
  label: string;
  /** The provider refuses a connection without a key; its model list needs one too. */
  requiresApiKey?: boolean;
  /** Whether the form shows a Base URL field. */
  baseUrl?: 'required' | 'optional';
  /** Seeded into a new connection: the server's own default, which ends in /v1 since the SDK appends the path. */
  defaultBaseUrl?: string;
  /** Where the model list comes from, and the fixed endpoint it is asked at. */
  models?: { source: ModelSource; baseUrl?: string };
  /** The provider has no default model, so the form needs one. */
  requiresModel?: boolean;
  /** Speaks OpenAI's APIs, so it can use either Chat Completions or Responses. */
  openaiFamily?: boolean;
}

/** Every provider the form offers, with what it needs. The executors ignore a base URL for the ones without the field. */
export const PROVIDERS: ProviderInfo[] = [
  { value: 'claude-code', label: 'Claude Code (subscription)' },
  { value: 'codex', label: 'Codex (subscription)' },
  { value: 'openai', label: 'OpenAI', requiresApiKey: true, models: { source: 'openai' }, openaiFamily: true },
  {
    value: 'openai-compatible', label: 'OpenAI Compatible', requiresApiKey: true, baseUrl: 'required',
    defaultBaseUrl: DEFAULT_URLS.openai, models: { source: 'openai-compatible' }, requiresModel: true, openaiFamily: true,
  },
  { value: 'mistral', label: 'Mistral', requiresApiKey: true, models: { source: 'mistral' } },
  { value: 'gemini', label: 'Gemini', requiresApiKey: true, models: { source: 'gemini' } },
  { value: 'anthropic', label: 'Anthropic', requiresApiKey: true, baseUrl: 'optional', models: { source: 'anthropic' } },
  {
    value: 'openrouter', label: 'OpenRouter', requiresApiKey: true,
    models: { source: 'openai-compatible', baseUrl: DEFAULT_URLS.openrouter }, openaiFamily: true,
  },
  {
    value: 'chutes', label: 'Chutes', requiresApiKey: true,
    models: { source: 'openai-compatible', baseUrl: DEFAULT_URLS.chutes }, openaiFamily: true,
  },
  {
    value: 'lmstudio', label: 'LMStudio', baseUrl: 'required', defaultBaseUrl: DEFAULT_URLS.lmstudio,
    models: { source: 'lmstudio' }, requiresModel: true, openaiFamily: true,
  },
  {
    value: 'ollama', label: 'Ollama', baseUrl: 'required', defaultBaseUrl: DEFAULT_URLS.ollama,
    models: { source: 'ollama' }, requiresModel: true, openaiFamily: true,
  },
];

export const providerInfo = (provider: string | undefined): ProviderInfo | undefined =>
  PROVIDERS.find((p) => p.value === provider);

/**
 * The base URL after a provider change: the new provider's default when the
 * old value was empty or the old provider's default, nothing when the new
 * provider has no Base URL field (a hidden URL would still be sent and used),
 * otherwise what the user typed.
 */
export function baseUrlAfterProviderChange(current: string | undefined, from: string | undefined, to: string): string {
  const next = providerInfo(to);
  const value = current?.trim() ?? '';
  if (!value || value === providerInfo(from)?.defaultBaseUrl) return next?.defaultBaseUrl ?? '';
  return next?.baseUrl ? value : '';
}
