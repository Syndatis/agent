import type { SubagentHost } from '@syndatis-agent/core/lib/subagent-host';
import { ConnectionService } from '@syndatis-agent/core/services';

type AskModel = NonNullable<SubagentHost['askModel']>;

/**
 * The default text connection's model for guideline selection in coding sessions.
 */
export async function defaultConnectionModel(): Promise<AskModel | undefined> {
  const id = await ConnectionService.getDefaultExecutorConnectionId();
  const config = id ? await ConnectionService.getConnection(id) : undefined;
  if (!config) return undefined;
  let executor: ReturnType<typeof ConnectionService.createExecutor> | undefined;
  return async (system, user, maxTokens, signal) => {
    executor ??= ConnectionService.createExecutor(config);
    const model = await executor;
    signal?.throwIfAborted();
    return model.requestOneShot?.(system, user, maxTokens, signal);
  };
}
