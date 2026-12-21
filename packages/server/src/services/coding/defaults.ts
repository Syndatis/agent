import type { CodingProvider } from '@syndatis-agent/session-view';

export const DEFAULT_CODING_MODELS: Readonly<Record<CodingProvider, string>> = {
  codex: 'gpt-6.2-sol',
  // Opus 5.5 on Claude Code 2.1.322 (Agent SDK 0.3.322), where `fable` is Fable
  // 5.2. The SDK runs the CLI it bundles, not the installed one: on 0.3.199 this
  // alias was opus[1m], Opus 4.8, while the installed CLI already offered Opus 5.5.
  'claude-code': 'opus',
  // Empty: `agy` runs the model the account's own default names; a runner treats
  // an empty model as unset and sends none.
  antigravity: '',
  // Empty: `vibe-acp` runs the model the account's own default names; the
  // runner sends no model override when the value is empty.
  'mistral-agents': '',
};

/**
 * The effort a delegated run (`run_coding_agent`, `coding_agent_start`) gets
 * when the call names none, whatever model it asked for: Sol by default,
 * Astra when the user names it, both at high.
 */
export const DEFAULT_DELEGATE_EFFORTS: Readonly<Partial<Record<CodingProvider, string>>> = {
  codex: 'high',
};
