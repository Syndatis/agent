import { isCodingProvider, type ExecutorModelCatalog, type TaskExecutor } from '@syndatis-agent/session-view';
import { useEffect, useState } from 'react';

import { getExecutorModels } from '../lib/api';

const UNAVAILABLE: ExecutorModelCatalog = { models: [], efforts: [], warning: "Could not load the agent's models; enter a model ID." };

/**
 * The models and efforts a coding agent (Claude Code, Codex, Antigravity,
 * Mistral Agents) offers, from its own catalogue; null while it loads, or when
 * `provider` is not a coding agent. A catalogue that cannot be read is an
 * empty one with a warning, so a model can still be typed in.
 */
export function useExecutorModels(provider: TaskExecutor | string | undefined): ExecutorModelCatalog | null {
  const [catalog, setCatalog] = useState<ExecutorModelCatalog | null>(null);
  useEffect(() => {
    setCatalog(null);
    if (!isCodingProvider(provider)) return;
    let alive = true;
    // A call that throws at once fails like one that rejects.
    Promise.resolve()
      .then(() => getExecutorModels(provider))
      .then((next) => { if (alive) setCatalog(next); })
      .catch(() => { if (alive) setCatalog(UNAVAILABLE); });
    return () => { alive = false; };
  }, [provider]);
  return catalog;
}
