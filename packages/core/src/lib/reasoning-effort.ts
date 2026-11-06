import type { LLMExecutor } from '../classes/LLMExecutor.js';

export function reasoningEfforts(provider: string): string[] {
  if (provider === 'anthropic') return ['low', 'medium', 'high', 'xhigh', 'max'];
  if (provider === 'gemini') return ['minimal', 'low', 'medium', 'high'];
  // The SDK's values; each model takes some (Large 4: low, medium, high) and the API names them when refusing one.
  if (provider === 'mistral') return ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
  if (['openai', 'openai-compatible', 'openrouter', 'chutes', 'ollama', 'lmstudio'].includes(provider)) {
    return ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  }
  return [];
}

export function applyReasoningEffort(executor: LLMExecutor, provider: string, effort?: string): void {
  if (!effort) return;
  if (!reasoningEfforts(provider).includes(effort)) throw new Error(`Effort '${effort}' is not supported by the ${provider} executor.`);
  executor.setParams({ reasoning_effort: effort, ...(provider === 'openai' && effort !== 'none' ? { temperature: undefined, top_p: undefined } : {}) });
}
