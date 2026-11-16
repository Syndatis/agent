import type { SubagentHost } from '@syndatis-agent/core/lib/subagent-host';
import { ConnectionService } from '@syndatis-agent/core/services';

type AskModel = NonNullable<SubagentHost['askModel']>;

/** One question to the model that picks guidelines. */
const ASK_TIMEOUT_MS = 12_000;

function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The default text connection's model, asked one question at a time, each
 * capped at ASK_TIMEOUT_MS; undefined when there is no such connection. The
 * model behind a Claude Code run cannot be asked a side question, so this is
 * what picks guidelines for its subagents, as it writes a task's status
 * report on the dashboard.
 */
export async function defaultConnectionModel(): Promise<AskModel | undefined> {
  const id = await ConnectionService.getDefaultExecutorConnectionId();
  const config = id ? await ConnectionService.getConnection(id) : undefined;
  if (!config) return undefined;
  let executor: ReturnType<typeof ConnectionService.createExecutor> | undefined;
  return async (system, user, maxTokens) => {
    executor ??= ConnectionService.createExecutor(config);
    const model = await executor;
    if (!model.requestOneShot) return undefined;
    return within(model.requestOneShot(system, user, maxTokens), ASK_TIMEOUT_MS);
  };
}
