/** The providers the connection form offers and what each one needs. */

import {
  OPENAI_COMPATIBLE_PRESETS,
  openAICompatiblePreset,
  type OpenAICompatiblePreset,
} from '@syndatis-agent/core/types/connection';

type ModelSource = 'openai' | 'anthropic' | 'mistral' | 'gemini' | 'openai-compatible';

export interface ProviderInfo {
  value: string;
  label: string;
  /**
   * `required`: the provider refuses a connection without a key, and its
   * model list needs one too. `optional`: the form asks, but a server may take none.
   */
  apiKey?: 'required' | 'optional';
  /** Whether the form shows a Base URL field. */
  baseUrl?: 'required' | 'optional';
  /** Servers the Base URL can be picked from by name. */
  presets?: readonly OpenAICompatiblePreset[];
  /** Where the model list comes from. */
  models?: { source: ModelSource };
  /** The provider has no default model, so the form needs one. */
  requiresModel?: boolean;
  /** Speaks OpenAI's APIs, so it can use either Chat Completions or Responses. */
  openaiFamily?: boolean;
}

/** Every provider the form offers, with what it needs. The executors ignore a base URL for the ones without the field. */
export const PROVIDERS: ProviderInfo[] = [
  { value: 'claude-code', label: 'Claude Code (subscription)' },
  { value: 'codex', label: 'Codex (subscription)' },
  { value: 'openai', label: 'OpenAI', apiKey: 'required', models: { source: 'openai' }, openaiFamily: true },
  {
    value: 'openai-compatible', label: 'OpenAI Compatible', apiKey: 'optional',
    baseUrl: 'required', presets: OPENAI_COMPATIBLE_PRESETS, models: { source: 'openai-compatible' }, requiresModel: true, openaiFamily: true,
  },
  { value: 'mistral', label: 'Mistral', apiKey: 'required', models: { source: 'mistral' } },
  { value: 'gemini', label: 'Gemini', apiKey: 'required', models: { source: 'gemini' } },
  { value: 'anthropic', label: 'Anthropic', apiKey: 'required', baseUrl: 'optional', models: { source: 'anthropic' } },
];

export const providerInfo = (provider: string | undefined): ProviderInfo | undefined =>
  PROVIDERS.find((p) => p.value === provider);

/** The preset at this address, for a provider that offers presets. */
export function presetAt(provider: string | undefined, baseUrl: string | undefined): OpenAICompatiblePreset | undefined {
  return providerInfo(provider)?.presets ? openAICompatiblePreset(baseUrl) : undefined;
}

/** Whether the key is required here: an OpenAI-compatible server is asked for one only when its preset needs one. */
export function requiresApiKey(provider: string | undefined, baseUrl: string | undefined): boolean {
  const info = providerInfo(provider);
  if (info?.presets) return presetAt(provider, baseUrl)?.requiresApiKey ?? false;
  return info?.apiKey === 'required';
}

/**
 * The base URL after a provider change: nothing when the new provider has no
 * Base URL field (a hidden URL would still be sent and used) or when the old
 * value was a preset of the old provider, otherwise what the user typed.
 */
export function baseUrlAfterProviderChange(current: string | undefined, from: string | undefined, to: string): string {
  const value = current?.trim() ?? '';
  if (!providerInfo(to)?.baseUrl || presetAt(from, value)) return '';
  return value;
}
