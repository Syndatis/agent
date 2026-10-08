/**
 * The `wfDescription` of the tool call now running — the model's one line on
 * what it is doing. The descriptive wrapper strips it from the arguments (an
 * MCP tool forwards its arguments to a server that may reject unknown ones)
 * and publishes it here instead, so a tool that starts a delegation can title
 * the delegate's box with it rather than with "Researcher" or "Codex · high".
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage<{ description?: string }>();

/** Run `fn` as the call described by `description` (undefined: an undescribed call). */
export function runWithCallDescription<T>(description: string | undefined, fn: () => T): T {
  return store.run({ description }, fn);
}

/** The running call's description, if it has one. */
export function getCallDescription(): string | undefined {
  return store.getStore()?.description;
}
