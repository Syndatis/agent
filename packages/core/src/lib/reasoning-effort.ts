import type { LLMExecutor } from '../classes/LLMExecutor.js';
import { currentProviderName } from '../types/connection.js';

export function reasoningEfforts(name: string): string[] {
  // A chat saved before a provider type was retired still names it in its config.
  const provider = currentProviderName(name);
  if (provider === 'anthropic') return ['low', 'medium', 'high', 'xhigh', 'max'];
  if (provider === 'gemini') return ['minimal', 'low', 'medium', 'high'];
  // The SDK's values; each model takes some (Large 4: low, medium, high) and the API names them when refusing one.
  if (provider === 'mistral') return ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
  if (provider === 'openai' || provider === 'openai-compatible') {
    return ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  }
  return [];
}

export function applyReasoningEffort(executor: LLMExecutor, provider: string, effort?: string): void {
  if (!effort) return;
  if (!reasoningEfforts(provider).includes(effort)) throw new Error(`Effort '${effort}' is not supported by the ${provider} executor.`);
  executor.setParams({ reasoning_effort: effort, ...(provider === 'openai' && effort !== 'none' ? { temperature: undefined, top_p: undefined } : {}) });
}
