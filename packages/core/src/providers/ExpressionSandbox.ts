/**
 * Expression Sandbox
 *
 * Evaluates workflow expressions. An untrusted expression (the default) runs
 * in the interpreter of `safe-expression.ts`, which gives it no way into the
 * host and stops it at its deadline. A trusted one (`trusted: true`, allowed
 * only by a workflow's `allowTrustedExpressions`) runs as JavaScript in the
 * server process with full Node access; its deadline cannot interrupt a
 * synchronous loop, since it is the author's own code.
 */

import { allowFunction, evaluateSafeExpression, protect } from './safe-expression.js';

/**
 * Result of sandbox evaluation.
 */
export interface SandboxResult {
  success: boolean;
  value?: unknown;
  error?: string;
}

/**
 * Context available to sandboxed expressions.
 */
export interface SandboxContext {
  /** State parameters */
  params: Map<string, unknown>;
  /** Result from a previous provider (for validators) */
  result?: unknown;
  /**
   * Workflow memory snapshot (key→value strings written by
   * `memory_set` tool calls). Exposed inside the expression as
   * `memory` so providers can read workflow-memory keys with
   * `memory['someKey']` bracket access (and `memory.get('someKey')`
   * for symmetry with `params`). Read-only — mutations must go
   * through the `memory_set` / `memory_remove` LLM tools, not
   * through provider expressions.
   */
  memory?: Record<string, string>;
}

/**
 * Sandbox options.
 */
export interface SandboxOptions {
  /** Timeout in milliseconds */
  timeout?: number;
  /** Whether this is a trusted expression (has full access) */
  trusted?: boolean;
}

/**
 * Default sandbox timeout (5 seconds).
 */
const DEFAULT_TIMEOUT = 5000;

/** A copy of a value handed to an untrusted expression, so it cannot change the caller's. */
function copyIn(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

/**
 * The read-only `memory` view: the snapshot's keys as properties (bracket
 * access), with `get` / `has` / `entries` / `keys` / `values` on its
 * prototype so they are not own keys when the expression iterates it.
 */
function buildMemoryView(snapshot: Record<string, string>, allow: <T extends (...args: never[]) => unknown>(fn: T) => T): Readonly<Record<string, string>> {
  return Object.freeze(
    Object.assign(Object.create({
      get: allow((key: string) => snapshot[key]),
      has: allow((key: string) => Object.prototype.hasOwnProperty.call(snapshot, key)),
      entries: allow(() => Object.entries(snapshot)),
      keys: allow(() => Object.keys(snapshot)),
      values: allow(() => Object.values(snapshot)),
    }), snapshot),
  );
}

/**
 * The `params` view, Map-like. Untrusted expressions get copies of the
 * values and no way to change the map; trusted ones may `set` / `delete`.
 */
function buildParamsView(
  params: Map<string, unknown>,
  options: { writable: boolean; copy: (value: unknown) => unknown; allow: <T extends (...args: never[]) => unknown>(fn: T) => T },
): Record<string, unknown> {
  const { copy, allow } = options;
  const view: Record<string, unknown> = {
    get: allow((key: string) => copy(params.get(key))),
    has: allow((key: string) => params.has(key)),
    entries: allow(() => Array.from(params.entries(), ([key, value]) => [key, copy(value)])),
    keys: allow(() => Array.from(params.keys())),
    values: allow(() => Array.from(params.values(), copy)),
  };
  if (options.writable) {
    view.set = (key: string, value: unknown) => params.set(key, value);
    view.delete = (key: string) => params.delete(key);
    view.forEach = (fn: (value: unknown, key: string) => void) => params.forEach(fn);
  }
  return view;
}

/**
 * Expression sandbox.
 */
export class ExpressionSandbox {
  /** Kept for callers that initialise the sandbox before use; nothing needs loading. */
  async initialize(): Promise<void> {}

  /**
   * Evaluate an expression in a sandboxed context.
   */
  async evaluate(
    expression: string,
    context: SandboxContext,
    options: SandboxOptions = {}
  ): Promise<SandboxResult> {
    const timeout = options.timeout ?? DEFAULT_TIMEOUT;
    return options.trusted
      ? this.evaluateTrusted(expression, context, timeout)
      : this.evaluateUntrusted(expression, context, timeout);
  }

  /** Untrusted: the interpreter, which reaches only what it is given and stops at the deadline. */
  private evaluateUntrusted(expression: string, context: SandboxContext, timeout: number): SandboxResult {
    try {
      const value = evaluateSafeExpression(expression, {
        params: protect(Object.freeze(buildParamsView(context.params, { writable: false, copy: copyIn, allow: allowFunction }))),
        memory: protect(buildMemoryView({ ...(context.memory ?? {}) }, allowFunction)),
        result: copyIn(context.result),
      }, { timeoutMs: timeout });
      return { success: true, value };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Trusted: JavaScript with full Node.js access. Only for workflows that set
   * `allowTrustedExpressions`; the timer cannot stop a synchronous loop.
   */
  private async evaluateTrusted(
    expression: string,
    context: SandboxContext,
    timeout: number
  ): Promise<SandboxResult> {
    return new Promise((resolve) => {
      const timeoutId = setTimeout(() => {
        resolve({
          success: false,
          error: 'Expression evaluation timed out',
        });
      }, timeout);

      try {
        const same = <T,>(fn: T) => fn;
        const params = buildParamsView(context.params, { writable: true, copy: (value) => value, allow: same });
        // Memory is read-only here too: changes go through the memory_set /
        // memory_remove tools, so they are in the workflow's event log and
        // survive an interrupt and resume.
        const memory = buildMemoryView(context.memory ?? {}, same);
        const evalResult = (0, eval)(`
          (function(params, result, memory) {
            return (${expression});
          })
        `)(params, context.result, memory);

        clearTimeout(timeoutId);
        resolve({
          success: true,
          value: evalResult,
        });

      } catch (error) {
        clearTimeout(timeoutId);
        resolve({
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  /** Kept for callers that dispose the sandbox; it holds nothing. */
  dispose(): void {}
}

/**
 * Shared sandbox instance.
 */
let sharedSandbox: ExpressionSandbox | null = null;

/**
 * Get the shared sandbox instance.
 */
export async function getSandbox(): Promise<ExpressionSandbox> {
  if (!sharedSandbox) {
    sharedSandbox = new ExpressionSandbox();
    await sharedSandbox.initialize();
  }
  return sharedSandbox;
}

/**
 * Reset the shared sandbox (for testing).
 */
export function resetSandbox(): void {
  sharedSandbox = null;
}
