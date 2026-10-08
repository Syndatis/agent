/**
 * The abort signal of the tool call now running.
 *
 * `BaseLLMExecutor.executeTool` gives every call its own signal and aborts it
 * when the executor is interrupted. Interrupting used to stop only the model
 * request: a tool already running was awaited to the end, so a `shell_exec`
 * benchmark loop a subagent had started kept launching processes on the GPU
 * long after the chat read idle.
 *
 * Published through an AsyncLocalStorage rather than a second executor
 * argument, like the call description: the wrappers between the executor and
 * a tool (descriptive mode, plugin adapters) call `tool.executor(params)` and
 * would drop anything else. A tool that can stop early reads it with
 * {@link getToolAbortSignal}; one that ignores it runs to the end as before.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage<AbortSignal>();

/** Run `fn` as a tool call that `signal` can abort. */
export function runWithToolAbortSignal<T>(signal: AbortSignal, fn: () => T): T {
  return store.run(signal, fn);
}

/** The running tool call's abort signal, if it runs under an executor. */
export function getToolAbortSignal(): AbortSignal | undefined {
  return store.getStore();
}

/** Why a tool call's signal was aborted, as one line for its result. */
export function toolAbortReason(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.message) return reason.message;
  if (typeof reason === 'string' && reason) return reason;
  return 'Execution interrupted by user';
}
