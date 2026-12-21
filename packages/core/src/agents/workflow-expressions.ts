/**
 * Workflow expressions outside conditions and providers: `${...}` in prompts
 * and messages, transition / HumanInTheLoop parameter mappings, Subagent
 * input mappings and Operation parameter validation.
 *
 * Every one is evaluated through the expression sandbox
 * (`ProviderExecutorFactory` → `ExpressionSandbox`) under the workflow's
 * `allowTrustedExpressions` flag, the same path conditions and expression
 * providers take. Nothing here builds a function from source text itself.
 */
import { ProviderExecutorFactory } from '../providers/ProviderExecutor.js';
import {
  coerceSubstitutionValue,
  isPlainPlaceholder,
  PARAM_SUBSTITUTION_PATTERN,
  resolvePlainPlaceholder,
  type ProviderMemoryReader,
} from '../types/provider.js';

export interface ExpressionOptions {
  /** The workflow's `allowTrustedExpressions`. */
  trusted: boolean;
  /** Workflow memory, readable inside the expression as `memory`. */
  memory?: ProviderMemoryReader;
}

/** Words that cannot name a function parameter in strict code. */
const RESERVED_WORDS = new Set([
  'arguments', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'eval', 'export', 'extends', 'false', 'finally', 'for', 'function',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package',
  'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true',
  'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
]);

/** Names the sandbox defines itself; a state parameter does not shadow them. */
const SANDBOX_NAMES = new Set(['params', 'memory']);

/** Parameters whose names can be bound as variables in an expression. */
export function bindableNames(keys: Iterable<string>): string[] {
  return [...keys].filter((key) =>
    /^[A-Za-z_$][\w$]*$/.test(key) && !RESERVED_WORDS.has(key) && !SANDBOX_NAMES.has(key));
}

/** The params key an extra binding travels under into the sandbox. */
const bindingKey = (name: string) => `\u0000binding:${name}`;

type Outcome = { ok: true; value: unknown } | { ok: false; error: string };

/**
 * Evaluate `expression` in the sandbox. `names` are params bound as plain
 * variables; `extra` are values bound under their own names (carried in as
 * hidden params, since the sandbox takes params and `result` only). With
 * `missingIsUndefined`, a name that is not defined reads as `undefined`
 * rather than failing the expression.
 */
async function evaluate(
  expression: string,
  params: Map<string, unknown>,
  options: ExpressionOptions & {
    result?: unknown;
    names?: string[];
    extra?: Record<string, unknown>;
    missingIsUndefined?: boolean;
  },
): Promise<Outcome> {
  const context = new Map(params);
  const bound: Array<[string, string]> = (options.names ?? []).map((name) => [name, name]);
  for (const [name, value] of Object.entries(options.extra ?? {})) {
    context.set(bindingKey(name), value);
    bound.push([name, bindingKey(name)]);
  }
  let source = `(\n${expression}\n)`;
  if (bound.length > 0) {
    const args = bound.map(([, key]) => `params.get(${JSON.stringify(key)})`).join(', ');
    source = `((${bound.map(([name]) => name).join(', ')}) => ${source})(${args})`;
  }
  if (options.missingIsUndefined) {
    source = `(() => { try { return ${source}; } catch (e) { if (e instanceof ReferenceError) return undefined; throw e; } })()`;
  }
  const result = await ProviderExecutorFactory.execute(
    { type: 'expression', expression: source, trusted: options.trusted },
    { params: context, allowTrusted: options.trusted, result: options.result, memory: options.memory },
  );
  return result.success ? { ok: true, value: result.data } : { ok: false, error: result.error ?? 'evaluation failed' };
}

async function resolveWith(
  expression: string,
  params: Map<string, unknown>,
  options: ExpressionOptions,
  names: string[],
): Promise<string | undefined> {
  if (isPlainPlaceholder(expression)) return resolvePlainPlaceholder(expression, params);
  const outcome = await evaluate(expression, params, { ...options, names, missingIsUndefined: true });
  if (!outcome.ok) return undefined;
  return outcome.value === undefined || outcome.value === null ? '' : coerceSubstitutionValue(outcome.value);
}

/**
 * The value of one `${...}` body, as {@link substituteExpressions} writes it
 * in, or `undefined` when it does not resolve (a plain name that is not set,
 * an expression that fails), so the caller can leave it as written.
 */
export function resolveExpression(
  expression: string,
  params: Map<string, unknown>,
  options: ExpressionOptions,
): Promise<string | undefined> {
  return resolveWith(expression, params, options, bindableNames(params.keys()));
}

/**
 * Substitute every `${...}` in `template`. Plain placeholders resolve as in
 * `substituteParams`; an expression is evaluated in the sandbox with each
 * parameter whose name is an identifier bound as a variable (a parameter
 * named `scan-files__result` or `default` is simply not bound, so it cannot
 * break the others). A name that is not set reads as `undefined`, so
 * `${errorMessage ? '…' : ''}` renders as '' without one. An expression that
 * fails is left as written. `render` turns each value into the text written
 * in (a URL encodes it), given where its placeholder starts.
 */
export async function substituteExpressions(
  template: string,
  params: Map<string, unknown>,
  options: ExpressionOptions,
  render: (value: string, offset: number) => string = (value) => value,
): Promise<string> {
  const matches = [...template.matchAll(PARAM_SUBSTITUTION_PATTERN)];
  if (matches.length === 0) return template;
  const names = bindableNames(params.keys());
  const parts: string[] = [];
  let offset = 0;
  for (const match of matches) {
    const [whole, expression] = match;
    parts.push(template.slice(offset, match.index));
    offset = match.index + whole.length;
    const value = await resolveWith(expression, params, options, names);
    parts.push(value === undefined ? whole : render(value, match.index));
  }
  parts.push(template.slice(offset));
  return parts.join('');
}

/**
 * A mapping written as one plain placeholder (${name}) resolves straight
 * from params. Otherwise:
 * Evaluate a parameter mapping. In scope: `params`, `result` (the last auto
 * decision's value) and `value` (the latest model reply). Tried as an
 * expression first (`result.runId`, `params.get('n') + 1`), then as a
 * template literal (`Build error: ${result.stderr}`), and if neither
 * evaluates the text is kept as written, so prose survives as prose.
 */
export async function evaluateParameterMapping(
  expression: string,
  params: Map<string, unknown>,
  result: unknown,
  value: unknown,
  options: ExpressionOptions,
): Promise<unknown> {
  // A mapping written as one plain placeholder (${name} or
  // ${name || 'fallback'}) resolves the same way a prompt placeholder does.
  // Without this it would go to the sandbox as an expression, where no parameter
  // is bound as a bare variable, fail, and be passed on as the literal text.
  const whole = expression.trim();
  if (whole.startsWith('${') && whole.endsWith('}')) {
    const body = whole.slice(2, -1);
    if (!body.includes('}') && isPlainPlaceholder(body)) {
      const resolved = resolvePlainPlaceholder(body, params);
      if (resolved !== undefined) return resolved;
    }
  }

  const scope = { ...options, result, extra: { value } };
  const bare = await evaluate(expression, params, scope);
  if (bare.ok) return bare.value;
  const template = await evaluate(`\`${expression.replace(/`/g, '\\`')}\``, params, scope);
  if (template.ok) return template.value;
  return expression;
}

/**
 * Evaluate a condition-like expression to a value: `value` and `result` are
 * both the value under test, `params` the live parameters. Throws when the
 * expression cannot be evaluated.
 */
export async function evaluateValueExpression(
  expression: string,
  value: unknown,
  params: Map<string, unknown>,
  options: ExpressionOptions,
): Promise<unknown> {
  const outcome = await evaluate(expression, params, { ...options, result: value, extra: { value } });
  if (!outcome.ok) throw new Error(`Expression evaluation failed: ${outcome.error}`);
  return outcome.value;
}
