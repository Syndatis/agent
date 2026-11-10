import type { CodingProvider } from '@syndatis-agent/session-view';

export const DEFAULT_CODING_MODELS: Readonly<Record<CodingProvider, string>> = {
  codex: 'gpt-6.1-sol',
  // Opus 5.5 on Claude Code 2.1.322 (Agent SDK 0.3.322), where `fable` is Fable
  // 5.2. The SDK runs the CLI it bundles, not the installed one: on 0.3.199 this
  // alias was opus[1m], Opus 4.8, while the installed CLI already offered Opus 5.5.
  'claude-code': 'opus',
};
