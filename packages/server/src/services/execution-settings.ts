import type { LLMExecutor } from '@syndatis-agent/core/classes/LLMExecutor';
import { applyReasoningEffort, reasoningEfforts } from '@syndatis-agent/core/lib/reasoning-effort';
import type { ExecutionSettings } from '@syndatis-agent/session-view';

export function executionSettings(input: ExecutionSettings): ExecutionSettings {
  // A saved config may hold null for "none chosen": a chat moved to another
  // connection without a model was saved so, and every resume of it failed here.
  const model = (input.model as unknown) === null ? undefined : input.model;
  const effort = (input.effort as unknown) === null ? undefined : input.effort;
  if (model !== undefined && (typeof model !== 'string' || !model.trim() || model.length > 200)) throw new Error('Model must be a non-empty identifier of at most 200 characters.');
  if (effort !== undefined && (typeof effort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(effort))) throw new Error('Invalid effort level.');
  return { ...(model ? { model: model.trim() } : {}), ...(effort ? { effort } : {}) };
}

export function applyExecutionSettings(executor: LLMExecutor, provider: string, settings: ExecutionSettings): void {
  const selected = executionSettings(settings);
  if (selected.model) executor.setModel(selected.model);
  applyReasoningEffort(executor, provider, selected.effort);
}

export function validateCodingSettings(provider: string, input: ExecutionSettings): ExecutionSettings {
  const selected = executionSettings(input);
  if (provider === 'claude-code' && selected.effort && !reasoningEfforts('anthropic').includes(selected.effort)) throw new Error('Invalid Claude Code effort level.');
  return selected;
}
