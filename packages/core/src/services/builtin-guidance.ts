/**
 * The rules the product ships, next to the user's own (`rules.ts`): every
 * chat, persona subagent, workflow state and Claude Code / Codex run gets all
 * of them. A new one is added here, and so reaches every kind of session.
 */
import { appendConnectionGuidance } from './connection-guidance.js';
import { appendStorageGuidance } from './storage-guidance.js';

/** `prompt` with each shipped block added once. Fixed text, so it does not disturb the prompt cache. */
export function appendBuiltinGuidance(prompt: string): string {
  return appendConnectionGuidance(appendStorageGuidance(prompt));
}
