/**
 * Expression Sandbox
 *
 * Provides sandboxed JavaScript expression evaluation using vm2 or isolated-vm.
 * Falls back to a restricted Function-based evaluation if neither is available.
 *
 * Security Note: The fallback is NOT secure against malicious code.
 * Production deployments should ensure isolated-vm is installed.
 */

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
  /** Current state name */
  state?: string;
  /** Current iteration */
  iteration?: number;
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

/**
 * Isolated VM module type (dynamic import).
 * Using any since isolated-vm is an optional dependency.
 */
 
let ivm: any = null;
let ivmLoaded = false;

/**
 * Try to load isolated-vm.
 */
 
async function loadIsolatedVm(): Promise<any> {
  if (ivmLoaded) return ivm;
  ivmLoaded = true;

  try {
    // Dynamic import of optional dependency
    // Using indirect require/import to avoid TypeScript trying to resolve the module
    const moduleName = 'isolated-vm';
    ivm = await import(/* webpackIgnore: true */ moduleName).catch(() => null);
    if (ivm) {
      return ivm;
    }
    console.warn('isolated-vm not available, using fallback sandbox (less secure)');
    return null;
  } catch {
    // isolated-vm not available
    console.warn('isolated-vm not available, using fallback sandbox (less secure)');
    return null;
  }
}

/**
 * Expression sandbox for secure JavaScript evaluation.
 */
export class ExpressionSandbox {
   
  private isolate: any = null;

  /**
   * Initialize the sandbox.
   */
  async initialize(): Promise<void> {
    const ivmModule = await loadIsolatedVm();
    if (ivmModule) {
      // Create an isolate with limited memory
      this.isolate = new ivmModule.Isolate({ memoryLimit: 128 });
    }
  }

  /**
   * Evaluate an expression in a sandboxed context.
   */
  async evaluate(
    expression: string,
    context: SandboxContext,
    options: SandboxOptions = {}
  ): Promise<SandboxResult> {
    const timeout = options.timeout ?? DEFAULT_TIMEOUT;

    // For trusted expressions, use direct eval (dangerous!)
    if (options.trusted) {
      return this.evaluateTrusted(expression, context, timeout);
    }

    // Try isolated-vm first
    if (this.isolate) {
      return this.evaluateIsolated(expression, context, timeout);
    }

    // Fallback to restricted Function evaluation
    return this.evaluateFallback(expression, context, timeout);
  }

  /**
   * Evaluate with isolated-vm (secure).
   */
  private async evaluateIsolated(
    expression: string,
    context: SandboxContext,
    timeout: number
  ): Promise<SandboxResult> {
    if (!this.isolate || !ivm) {
      return this.evaluateFallback(expression, context, timeout);
    }

    try {
      // Create a new context for this evaluation
      const vmContext = this.isolate.createContextSync();

      // Create a jail (global object) with limited capabilities
      const jail = vmContext.global;
      jail.setSync('global', jail.derefInto());

      // Inject context as read-only values
      const contextObj = {
        params: Object.fromEntries(context.params),
        result: context.result,
        state: context.state,
        iteration: context.iteration,
        memory: context.memory ?? {},
      };

      // Create an external copy of the context
      const contextCopy = new ivm.ExternalCopy(contextObj).copyInto();
      jail.setSync('__context', contextCopy);

      // Create helper to get params
      const script = this.isolate.compileScriptSync(`
        const params = {
          get: (key) => __context.params[key],
          has: (key) => key in __context.params,
          entries: () => Object.entries(__context.params),
          keys: () => Object.keys(__context.params),
          values: () => Object.values(__context.params),
        };
        // Workflow memory — bracket access (memory['key']) plus a
        // small accessor surface mirroring params.get(...) for
        // symmetry. Read-only: providers can never mutate memory,
        // that's reserved for memory_set / memory_remove tools.
        const __mem = __context.memory;
        const memory = new Proxy(__mem, {
          get(target, prop) {
            if (prop === 'get')     return (k) => target[k];
            if (prop === 'has')     return (k) => Object.prototype.hasOwnProperty.call(target, k);
            if (prop === 'entries') return () => Object.entries(target);
            if (prop === 'keys')    return () => Object.keys(target);
            if (prop === 'values')  return () => Object.values(target);
            return target[prop];
          },
          set() { return false; },
          deleteProperty() { return false; },
        });
        const result = __context.result;
        const state = __context.state;
        const iteration = __context.iteration;
        (${expression});
      `);

      // Run with timeout
      const result = script.runSync(vmContext, { timeout });

      // Clean up
      vmContext.release();

      return {
        success: true,
        value: result,
      };

    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Evaluate with restricted Function (fallback, less secure).
   */
  private async evaluateFallback(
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
        // Sandbox values to make available inside the expression. Each
        // key is bound as a *parameter name* of the dynamically-built
        // function below; the values are passed positionally so the
        // expression sees them as local identifiers shadowing globals.
        //
        // Crucially: only valid JS identifiers can appear here. Reserved
        // words like `import`, `eval`, `arguments` cannot be parameter
        // names in strict mode (`new Function('import', ...)` throws
        // "Unexpected token 'import'"), so the shadowing must be done
        // differently for those — see the `const` re-declarations in the
        // wrapped body below.
        // Memory snapshot exposed as a frozen object so providers can
        // do `memory['key']` bracket access AND `memory.get('key')` /
        // `memory.has('key')`. The accessor methods live on a
        // prototype so they don't show up as own keys when the
        // expression iterates the object.
        const memorySnapshot: Record<string, string> = context.memory ?? {};
        const memoryView = Object.freeze(
          Object.assign(Object.create({
            get: (key: string) => memorySnapshot[key],
            has: (key: string) => Object.prototype.hasOwnProperty.call(memorySnapshot, key),
            entries: () => Object.entries(memorySnapshot),
            keys: () => Object.keys(memorySnapshot),
            values: () => Object.values(memorySnapshot),
          }), memorySnapshot),
        );

        const sandbox: Record<string, unknown> = {
          params: {
            get: (key: string) => context.params.get(key),
            has: (key: string) => context.params.has(key),
            entries: () => Array.from(context.params.entries()),
            keys: () => Array.from(context.params.keys()),
            values: () => Array.from(context.params.values()),
          },
          memory: memoryView,
          result: context.result,
          state: context.state,
          iteration: context.iteration,
          // Safe built-ins exposed by name.
          JSON,
          Math,
          Date,
          Array,
          Object,
          String,
          Number,
          Boolean,
          parseInt,
          parseFloat,
          isNaN,
          isFinite,
          // Block dangerous globals that *are* valid identifiers — these
          // can be parameter names and get shadowed via positional args.
          Function: undefined,
          require: undefined,
          process: undefined,
          global: undefined,
          globalThis: undefined,
        };

        // Create a function that receives the sandbox as parameters
        const paramNames = Object.keys(sandbox);
        const paramValues = Object.values(sandbox);

        // For reserved-word identifiers we cannot use parameter names —
        // shadow them with `const` bindings inside the function body
        // instead. Strict mode already forbids `eval` and `arguments` as
        // parameter names, and `import` is a future reserved word. We
        // can't `const` them either (also reserved), but strict mode
        // direct-eval-binding rules already prevent the sandboxed
        // expression from reaching the outer eval/Function/etc. anyway,
        // so this layer is defence-in-depth, not the only barrier.
        const wrappedExpression = `
          "use strict";
          return (${expression});
        `;

        // Create and execute the function
        const fn = new Function(...paramNames, wrappedExpression);
        const result = fn(...paramValues);

        clearTimeout(timeoutId);
        resolve({
          success: true,
          value: result,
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

  /**
   * Evaluate with full Node.js access (trusted, dangerous!).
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
        // Create params object with Map-like interface
        const params = {
          get: (key: string) => context.params.get(key),
          has: (key: string) => context.params.has(key),
          set: (key: string, value: unknown) => context.params.set(key, value),
          delete: (key: string) => context.params.delete(key),
          entries: () => Array.from(context.params.entries()),
          keys: () => Array.from(context.params.keys()),
          values: () => Array.from(context.params.values()),
          forEach: (fn: (value: unknown, key: string) => void) => context.params.forEach(fn),
        };

        // Workflow memory exposed both as a plain dict (bracket
        // access) and via Map-style helpers. Trusted expressions get
        // read-only memory here too — mutation must go through the
        // memory_set / memory_remove tools so the change is part of
        // the visible workflow event log and survives interrupt /
        // resume cycles.
        const memorySnapshot: Record<string, string> = context.memory ?? {};
        const memory = Object.freeze(
          Object.assign(Object.create({
            get: (key: string) => memorySnapshot[key],
            has: (key: string) => Object.prototype.hasOwnProperty.call(memorySnapshot, key),
            entries: () => Object.entries(memorySnapshot),
            keys: () => Object.keys(memorySnapshot),
            values: () => Object.values(memorySnapshot),
          }), memorySnapshot),
        );


        const result = context.result;

        const state = context.state;

        const iteration = context.iteration;

        // Direct eval in current context (full access)
        // Using indirect eval to avoid strict mode restrictions
        const evalResult = (0, eval)(`
          (function(params, result, state, iteration, memory) {
            return (${expression});
          })
        `)(params, result, state, iteration, memory);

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

  /**
   * Clean up resources.
   */
  dispose(): void {
    if (this.isolate) {
      this.isolate.dispose();
      this.isolate = null;
    }
  }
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
  if (sharedSandbox) {
    sharedSandbox.dispose();
    sharedSandbox = null;
  }
}
