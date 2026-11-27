/**
 * A workflow's declared input parameters (`inputParameters`), as a launcher
 * collects them: which are still missing, and how typed text becomes the
 * value the workflow expects. Shared by the launchers and the forms that
 * answer a workflow's questions.
 */
import type { StateGraphConfig, WorkflowParameter } from '@syndatis-agent/core/types/state-machine';

export type { WorkflowParameter };

/**
 * What coercion reads of a parameter. A workflow's question names its
 * parameters with this much (`HumanInputOption.requiredParams`).
 */
export type ParamSpec = Pick<WorkflowParameter, 'name' | 'label' | 'required' | 'defaultValue'> & { type?: string };

/** What the workflow declares, or nothing for one that declares no parameters. */
export function declaredWorkflowParams(config: Pick<StateGraphConfig, 'inputParameters'> | undefined | null): WorkflowParameter[] {
  const declared = config?.inputParameters;
  return Array.isArray(declared) ? declared : [];
}

function hasDefault(param: ParamSpec): boolean {
  return param.defaultValue !== undefined && param.defaultValue !== null;
}

/** Whether a parameter must be typed in before the workflow can start. */
export function isParamRequired(param: ParamSpec): boolean {
  return param.required === true && !hasDefault(param);
}

/** The required parameters left blank that have no default. */
export function missingWorkflowParams<P extends ParamSpec>(declared: P[], typed: Record<string, string>): P[] {
  return declared.filter((param) => isParamRequired(param) && !(typed[param.name] ?? '').trim());
}

/**
 * Typed text as the values the workflow expects: numbers and booleans by
 * their type, objects and arrays parsed as JSON, a blank as the declared
 * default (or left out). Throws a sentence naming the parameter when a value
 * cannot be read as its type.
 */
export function coerceWorkflowParams(declared: ParamSpec[], typed: Record<string, string>): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const param of declared) {
    const raw = (typed[param.name] ?? '').trim();
    const label = param.label ?? param.name;
    if (!raw) {
      if (hasDefault(param)) values[param.name] = param.defaultValue;
      continue;
    }
    switch (param.type) {
      case 'number': {
        const num = Number(raw);
        if (!Number.isFinite(num)) throw new Error(`Workflow parameter '${label}' must be a number`);
        values[param.name] = num;
        break;
      }
      case 'boolean':
        values[param.name] = raw === 'true';
        break;
      case 'object':
      case 'array':
        try {
          values[param.name] = JSON.parse(raw);
        } catch (err) {
          throw new Error(`Workflow parameter '${label}' must be valid JSON (${param.type}): ${err instanceof Error ? err.message : String(err)}`);
        }
        break;
      default:
        values[param.name] = raw;
    }
  }
  return values;
}

/**
 * The values last saved as a workflow's own (`defaultParams`, which the
 * desktop launcher offers to keep after an iterative run's first launch), as
 * text for the launcher's boxes. A declared parameter's `defaultValue` is not
 * among them: a blank box already falls back to it.
 */
export function savedWorkflowParams(config: Pick<StateGraphConfig, 'defaultParams'> | undefined | null): Record<string, string> {
  const saved = config?.defaultParams;
  if (!saved || typeof saved !== 'object') return {};
  const typed: Record<string, string> = {};
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined || value === null) continue;
    typed[name] = typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : JSON.stringify(value, null, 2);
  }
  return typed;
}
