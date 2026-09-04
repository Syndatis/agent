/**
 * Provider System Types
 *
 * Providers are the core abstraction for data sources and operations in the state machine.
 * They can fetch data, execute operations, and return results.
 */

/**
 * Base provider interface - all providers must have a type discriminator
 */
export interface BaseProvider {
  type: 'rest' | 'executable' | 'expression' | 'harness';
}

/**
 * REST API Provider - makes HTTP requests to external services
 *
 * @example
 * {
 *   type: 'rest',
 *   url: 'https://api.example.com/users/${userId}',
 *   method: 'GET',
 *   headers: { 'Authorization': 'Bearer ${apiToken}' },
 *   responseMapping: '$.data.items'
 * }
 */
export interface RestApiProvider extends BaseProvider {
  type: 'rest';
  /** URL to call - supports ${paramName} substitution from state params */
  url: string;
  /** HTTP method */
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  /** HTTP headers - values support ${paramName} substitution */
  headers?: Record<string, string>;
  /** Request body - string values support ${paramName} substitution */
  body?: unknown;
  /**
   * Simple dot/index path for extracting data from the response (NOT full
   * JSONPath). A leading `$.`/`$` is stripped, then the path is split on
   * `.`/`[`/`]`; numeric parts index arrays, others read object keys.
   * Supports `$.data.items[0].id` style only — no wildcards (`*`), filters
   * (`[?(...)]`), or recursive descent (`..`).
   */
  responseMapping?: string;
  /** Request timeout in milliseconds */
  timeout?: number;
}

/**
 * Executable Provider - runs local commands/scripts
 *
 * @example
 * {
 *   type: 'executable',
 *   command: 'npm',
 *   args: ['run', 'lint', '--', '${filePath}'],
 *   outputParser: 'json'
 * }
 */
export interface ExecutableProvider extends BaseProvider {
  type: 'executable';
  /** Command to execute - supports ${paramName} substitution */
  command: string;
  /** Command arguments - each arg supports ${paramName} substitution */
  args?: string[];
  /** Working directory for command execution */
  workingDirectory?: string;
  /** Environment variables for the command */
  env?: Record<string, string>;
  /** How to parse the command output */
  outputParser?: 'json' | 'lines' | 'text';
  /** Template for successful execution result (substituted with ${stdout}, ${stderr}) */
  successTemplate?: string;
  /** Template for failed execution result (substituted with ${stdout}, ${stderr}, ${exitCode}) */
  errorTemplate?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
  /**
   * Maximum character length for stdout/stderr in the returned
   * result. When the real output exceeds this cap the full content
   * is persisted to `~/.synagent/logs/<id>.log` and the returned
   * stdout/stderr is replaced with a head + tail extract that names
   * the file in the middle. Defaults to ~60 000 chars (≈15 K tokens)
   * — enough for most build / test logs while keeping a fat cmake
   * trace from blowing out the LLM's context window when it lands in
   * the next state's prompt.
   */
  outputCharLimit?: number;
}

/**
 * Expression Provider - evaluates JavaScript expressions
 *
 * @example
 * {
 *   type: 'expression',
 *   expression: 'params.get("items").filter(i => i.status === "active")',
 *   trusted: false
 * }
 */
export interface ExpressionProvider extends BaseProvider {
  type: 'expression';
  /** JavaScript expression with access to `params` (Map<string, any>) and `state` objects */
  expression: string;
  /**
   * If true, runs in full Node.js context (dangerous).
   * If false (default), runs in sandboxed environment with limited access.
   */
  trusted?: boolean;
}

/**
 * Harness Provider - invokes a tool from @syndatis-agent/harness.
 *
 * Harness tools are workflow-side service nodes (build, lint, find_files,
 * curl, …) — NOT LLM-facing tools. The provider looks up the tool by name
 * at runtime via a registered executor (so core doesn't depend on
 * harness directly), runs ${paramName} substitution over the args object,
 * and returns whatever the tool emits.
 *
 * @example
 * {
 *   type: 'harness',
 *   tool: 'build',
 *   args: { directory: '${projectFolder}', timeout: 180000 }
 * }
 */
export interface HarnessProvider extends BaseProvider {
  type: 'harness';
  /** Name of the harness tool to invoke (matches Tool.name from the harness package). */
  tool: string;
  /** Arguments object passed to the tool. String values support ${paramName} substitution. */
  args?: Record<string, unknown>;
  /** How to parse the tool's stringified result (defaults to 'json' when the output looks like JSON). */
  outputParser?: 'json' | 'text';
}

/**
 * Union type of all provider types
 */
export type Provider = RestApiProvider | ExecutableProvider | ExpressionProvider | HarnessProvider;

/**
 * Result returned by provider execution
 */
export interface ProviderResult {
  /** Whether the provider execution succeeded */
  success: boolean;
  /** The data returned by the provider (if successful) */
  data?: unknown;
  /** Error message (if failed) */
  error?: string;
  /** Error code for programmatic handling */
  errorCode?: string;
  /** Whether the error is recoverable (retry might help) */
  recoverable?: boolean;
  /** Suggested retry delay in milliseconds */
  retryAfter?: number;
  /** Exit code for executable providers */
  exitCode?: number;
  /** Stdout for executable providers */
  stdout?: string;
  /** Stderr for executable providers */
  stderr?: string;
}

/**
 * Minimal interface a provider executor needs to resolve `$memory("key")`
 * references. The full `WorkflowMemory` class satisfies this; using a
 * structural type keeps `core/src/types/` decoupled from `core/src/agents/`.
 */
export interface ProviderMemoryReader {
  get(key: string): string | undefined;
  entries(): Array<[string, string]>;
}

/**
 * Context passed to provider execution
 */
export interface ProviderContext {
  /** Current state parameters */
  params: Map<string, unknown>;
  /** Whether trusted expressions are allowed in this workflow */
  allowTrusted: boolean;
  /** Working directory for executable providers */
  workingDirectory?: string;
  /** Signal for aborting the provider execution */
  abortSignal?: AbortSignal;
  /** Result from a previous provider (if any) */
  result?: unknown;
  /**
   * Workflow memory (key/value store written by `memory_set` tool calls).
   * String-typed provider fields (`provider.command`, harness `args`,
   * executable `workingDirectory`, etc.) accept `$memory("key")`
   * references in addition to `${param}` placeholders — provider
   * executors call `substituteMemoryRefs` when this is supplied.
   */
  memory?: ProviderMemoryReader;
}

/**
 * Validator configuration using the provider system
 *
 * Validators check whether a state's work is complete or successful.
 * They use providers to perform the validation check.
 *
 * @example
 * {
 *   provider: { type: 'executable', command: 'test', args: ['-f', 'spec.md'] },
 *   successCondition: 'result.exitCode === 0',
 *   errorMessage: 'Specification file not created'
 * }
 */
export interface ValidatorConfig {
  /** Provider that performs the validation check */
  provider: Provider;
  /**
   * Expression to evaluate against provider result to determine success.
   * Has access to `result` (ProviderResult) object.
   * If omitted, uses result.success.
   */
  successCondition?: string;
  /** Custom error message when validation fails */
  errorMessage?: string;
  /** Whether to retry on failure before transitioning to error state */
  retryOnFailure?: boolean;
  /** Maximum retries for this validator */
  maxRetries?: number;
}

/**
 * Parameter substitution pattern: ${paramName}
 * Used in provider configurations to inject state parameter values
 */
export const PARAM_SUBSTITUTION_PATTERN = /\$\{([^}]+)\}/g;

/**
 * Coerce a substituted value to a string for embedding in a prompt.
 *
 * The naive `String(value)` collapses any object to `[object Object]`,
 * which is exactly the result a workflow author dropping `${someObj}`
 * into a prompt was NOT asking for. This helper:
 *
 *   - Returns plain strings as-is.
 *   - JSON-stringifies plain objects and arrays (pretty-printed with
 *     2-space indent — Foreach iterator records are the canonical use
 *     case, and a readable nested JSON is more useful in a prompt
 *     than a single-line dump).
 *   - Falls back to `String(value)` for primitives (numbers, booleans,
 *     bigints) and for objects whose `JSON.stringify` throws (cycles,
 *     getters that explode, etc.) — preserves the original behaviour
 *     for those edge cases.
 *
 * Exported for tests; not part of the substitution API surface.
 */
export function coerceSubstitutionValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      // Cycle, throwing getter, etc. — fall through to String().
    }
  }
  return String(value);
}

/**
 * Substitutes ${...} patterns in a string with values from params map.
 * Supports simple param names, ${param || 'default'} fallbacks, and arbitrary
 * JS expressions (e.g. ${errorMessage ? 'IMPORTANT: ' + errorMessage + '\n\n' : ''}).
 *
 * Object / array values are JSON-stringified (pretty-printed). This is
 * the load-bearing behaviour for Foreach iterator params, which bind
 * the iterator name to an element of the parsed collection — typically
 * an object record. The previous `String(value)` path collapsed those
 * to `[object Object]` and silently broke any prompt that referenced
 * the record via `${item}`.
 */
export function substituteParams(template: string, params: Map<string, unknown>): string {
  return template.replace(PARAM_SUBSTITUTION_PATTERN, (_match, expression) => {
    // Fast path: simple identifier or || fallback chain
    const parts = expression.split('||').map((p: string) => p.trim());
    const isSimple = parts.every((p: string) =>
      /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(p) ||
      (p.startsWith("'") && p.endsWith("'")) ||
      (p.startsWith('"') && p.endsWith('"'))
    );

    if (isSimple) {
      for (const part of parts) {
        if ((part.startsWith("'") && part.endsWith("'")) || (part.startsWith('"') && part.endsWith('"'))) {
          return part.substring(1, part.length - 1);
        }
        const value = params.get(part);
        if (value !== undefined && value !== null && value !== '') {
          return coerceSubstitutionValue(value);
        }
      }
      return _match; // simple param not found, no default → preserve placeholder
    }

    // Complex expression: evaluate as JS with each param available as a named variable.
    // Inner try/catch handles ReferenceError for missing params (→ undefined)
    // so expressions like ${errorMessage ? '...' : ''} resolve to '' instead of
    // leaving the raw ${...} placeholder in the output.
    try {
      const keys = Array.from(params.keys());
      const values = keys.map(k => params.get(k));
      const fn = new Function(...keys,
        `try { return (${expression}); } catch(e) { if (e instanceof ReferenceError) return undefined; throw e; }`
      );
      const result = fn(...values);
      return result !== undefined && result !== null ? coerceSubstitutionValue(result) : '';
    } catch {
      return `\${${expression}}`; // keep original on evaluation error
    }
  });
}
