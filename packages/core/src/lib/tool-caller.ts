/**
 * Which agent is making the tool call now running, and which agents it runs
 * under: the ids of the executors from the outermost call down to this one.
 *
 * A session id does not tell agents apart. A chat's persona subagents run
 * under the chat's id, and every state and parallel branch of a workflow
 * under its execution id. The hardware queue needs the difference: an agent
 * that asks again for what it holds, or a subagent whose parent holds it,
 * must not wait behind that grant, while two parallel branches must take turns.
 *
 * `BaseLLMExecutor` publishes it around every tool call, extending the chain
 * it was called under, the way the tool abort signal is chained.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage<readonly string[]>();

/** Run `fn` as a tool call by the agent `callerId`, under the agents already calling. */
export function runAsToolCaller<T>(callerId: string, fn: () => T): T {
  const enclosing = store.getStore() ?? [];
  const chain = enclosing[enclosing.length - 1] === callerId ? enclosing : [...enclosing, callerId];
  return store.run(chain, fn);
}

/** The calling agents, outermost first and the current one last; empty outside a tool call. */
export function getToolCallerChain(): readonly string[] {
  return store.getStore() ?? [];
}
