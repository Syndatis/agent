import type { CodingProvider } from '@syndatis-agent/session-view';

export const DEFAULT_CODING_MODELS: Readonly<Record<CodingProvider, string>> = {
  codex: 'gpt-6.1-sol',
  'claude-code': 'opus[1m]',
};
