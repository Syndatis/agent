import { AsyncLocalStorage } from 'node:async_hooks';

import type { Tool, ToolCall } from '../classes/LLMExecutor.js';

export interface ToolPermissionVerdict { allowed: boolean; reason?: string }
export type ToolPermissionGate = (call: ToolCall, tool: Tool, signal?: AbortSignal) => Promise<ToolPermissionVerdict>;
const gates = new AsyncLocalStorage<ToolPermissionGate>();

/** A native chat's permission gate follows calls into nested native executors. */
export function runWithToolPermissionGate<T>(gate: ToolPermissionGate, run: () => T): T {
  return gates.run(gate, run);
}
export async function authorizeToolCall(call: ToolCall, tool: Tool, signal?: AbortSignal): Promise<ToolPermissionVerdict> {
  signal?.throwIfAborted();
  if (tool.permissionExempt?.(call.arguments)) return { allowed: true };
  return gates.getStore()?.(call, tool, signal) ?? { allowed: true };
}
