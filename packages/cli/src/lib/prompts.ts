/**
 * Questions the CLI asks at the terminal, shared by `run`, `iterate` and
 * `session`: a workflow's input parameters, and a run's request for human
 * input. Answers are parsed by the type the workflow declares, so every
 * command sends the same value for the same answer.
 */
import type { WorkflowParameter } from '@syndatis-agent/core/types/state-machine';
import chalk from 'chalk';
import inquirer from 'inquirer';

/** The parts of a workflow parameter the prompts read. */
export type ParamSpec = Pick<WorkflowParameter, 'name'> &
  Partial<Pick<WorkflowParameter, 'description' | 'required' | 'defaultValue' | 'multiline' | 'enum' | 'label'>> & {
    type?: string;
  };

/** A connection a `connection` parameter may name. */
export interface ConnectionChoice {
  id: string;
  name?: string;
}

/** Turn a typed answer into the obvious JSON scalar, leaving prose alone. For values with no declared type. */
export function coerce(raw: string): unknown {
  const t = raw.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t !== '' && /^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return raw;
}

/**
 * `raw` as a value of the declared `type`: a number, a boolean, parsed JSON
 * for an object or array, the text itself for anything else. With no type,
 * `coerce`. Throws, naming the type, when `raw` is not one.
 */
export function parseParamValue(type: string | undefined, raw: string): unknown {
  const text = raw.trim();
  switch (type) {
    case undefined:
      return coerce(raw);
    case 'number': {
      const value = Number(text);
      if (text === '' || !Number.isFinite(value)) throw new Error(`expected a number, got '${raw}'`);
      return value;
    }
    case 'boolean': {
      const word = text.toLowerCase();
      if (['true', 'yes', 'y', '1', 'on'].includes(word)) return true;
      if (['false', 'no', 'n', '0', 'off'].includes(word)) return false;
      throw new Error(`expected true or false, got '${raw}'`);
    }
    case 'object':
    case 'array': {
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch (error) {
        throw new Error(`expected a JSON ${type}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const isArray = Array.isArray(value);
      const fits = type === 'array' ? isArray : value !== null && typeof value === 'object' && !isArray;
      if (!fits) throw new Error(`expected a JSON ${type}, got '${raw}'`);
      return value;
    }
    default:
      return raw;
  }
}

/** True, or the reason `raw` is not a value of `type` (inquirer's `validate` contract). */
function validates(param: ParamSpec, raw: string): true | string {
  if (raw.trim() === '') return param.required ? 'This parameter is required' : true;
  try {
    parseParamValue(param.type ?? 'string', raw);
    return true;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function defaultText(value: unknown, json = false): string | undefined {
  if (value === undefined || value === null) return undefined;
  return json ? JSON.stringify(value, null, 2) : String(value);
}

/**
 * Ask for one workflow parameter, with the widget its type calls for: a
 * picker for `enum` and `connection`, a yes/no for `boolean`, an editor for
 * JSON and multi-line text. An empty answer to an optional one is undefined.
 */
export async function promptForParam(
  param: ParamSpec,
  listConnections?: () => Promise<ConnectionChoice[]>,
): Promise<unknown> {
  const message = `${param.label ?? param.name}${param.required ? ' *' : ''}${param.description ? ` (${param.description})` : ''}`;
  const defaultValue = param.defaultValue;

  if (param.enum?.length) {
    const { value } = await inquirer.prompt<{ value: string | number }>({
      type: 'select',
      name: 'value',
      message,
      default: defaultValue,
      choices: param.enum.map((choice) => ({ name: String(choice), value: choice })),
    });
    return value;
  }

  switch (param.type) {
    case 'connection': {
      // A picker of the connections; a plain id when there are none to list.
      const connections = (await listConnections?.().catch(() => [])) ?? [];
      if (connections.length > 0) {
        const { value } = await inquirer.prompt<{ value: string }>({
          type: 'select',
          name: 'value',
          message,
          default: defaultText(defaultValue),
          choices: connections.map((c) => ({ name: `${c.name ?? c.id} (${c.id})`, value: c.id })),
        });
        return value;
      }
      const { value } = await inquirer.prompt<{ value: string }>({
        type: 'input',
        name: 'value',
        message: `${message} (no connections found — enter an id)`,
        default: defaultText(defaultValue),
        validate: (input: string) => validates(param, input),
      });
      return value === '' ? undefined : value;
    }
    case 'boolean': {
      const { value } = await inquirer.prompt<{ value: boolean }>({ type: 'confirm', name: 'value', message, default: defaultValue === true });
      return value;
    }
    case 'object':
    case 'array': {
      const { value } = await inquirer.prompt<{ value: string }>({
        type: 'editor',
        name: 'value',
        message: `${message} (JSON ${param.type})`,
        default: defaultText(defaultValue, true) ?? '',
        validate: (input: string) => validates(param, input),
      });
      return value.trim() === '' ? undefined : parseParamValue(param.type, value);
    }
    default: {
      const { value } = await inquirer.prompt<{ value: string }>({
        type: param.multiline || param.type === 'text' ? 'editor' : 'input',
        name: 'value',
        message,
        default: defaultText(defaultValue),
        validate: (input: string) => validates(param, input),
      });
      return value === '' ? undefined : parseParamValue(param.type ?? 'string', value);
    }
  }
}

/**
 * Values for a workflow's declared `inputParameters`: what `preset` already
 * holds, and an answer to a prompt for each of the rest.
 */
export async function collectDeclaredInputs(
  config: { inputParameters?: ParamSpec[] },
  preset: Record<string, unknown>,
  listConnections?: () => Promise<ConnectionChoice[]>,
): Promise<Record<string, unknown>> {
  const collected: Record<string, unknown> = {};
  for (const param of config.inputParameters ?? []) {
    if (!param || typeof param.name !== 'string') continue;
    collected[param.name] = preset[param.name] !== undefined ? preset[param.name] : await promptForParam(param, listConnections);
  }
  return collected;
}

/** A run's request for human input, as either side of the wire describes it. */
export interface HumanInputQuestion {
  prompt: string;
  options: Array<{
    name: string;
    label?: string;
    description?: string;
    requiredParams?: Array<{ name: string; type?: string; label?: string; required?: boolean }>;
  }>;
  defaultOption?: string;
  /** The question takes any number of its options, not one. */
  multiple?: boolean;
}

/** Ask which of a several-choice question's options to take (at least one): their names, in the order listed. */
export async function askHumanChoices(question: HumanInputQuestion): Promise<string[]> {
  if (question.options.length === 0) {
    throw new Error(`the run asked for input without offering an option: ${question.prompt}`);
  }
  const { chosen } = await inquirer.prompt<{ chosen: string[] }>({
    type: 'checkbox',
    name: 'chosen',
    message: question.prompt || 'The run needs your input:',
    required: true,
    choices: question.options.map((candidate) => ({
      name: `${candidate.label || candidate.name}${candidate.description ? ` — ${candidate.description}` : ''}`,
      value: candidate.name,
      short: candidate.label || candidate.name,
    })),
  });
  return question.options.map((o) => o.name).filter((name) => chosen.includes(name));
}

/**
 * Ask which option to take and the values it requires. A single option is
 * taken without asking. Values are parsed by their declared type.
 */
export async function askHumanInput(question: HumanInputQuestion): Promise<{ option: string; params?: Record<string, unknown> }> {
  const { options } = question;
  if (options.length === 0) {
    throw new Error(`the run asked for input without offering an option: ${question.prompt}`);
  }
  let selected = options[0];
  if (options.length > 1) {
    const defaultIndex = question.defaultOption ? options.findIndex((o) => o.name === question.defaultOption) : 0;
    const { option } = await inquirer.prompt<{ option: string }>({
      type: 'select',
      name: 'option',
      message: question.prompt || 'The run needs your input:',
      default: options[defaultIndex >= 0 ? defaultIndex : 0]?.name,
      choices: options.map((candidate) => ({
        name: `${candidate.label || candidate.name}${candidate.description ? ` — ${candidate.description}` : ''}`,
        value: candidate.name,
        short: candidate.label || candidate.name,
      })),
    });
    selected = options.find((candidate) => candidate.name === option) ?? selected;
  } else {
    process.stdout.write(`${question.prompt}\n`);
  }

  const params: Record<string, unknown> = {};
  const required = selected.requiredParams ?? [];
  if (required.length > 0) process.stdout.write(chalk.yellow('\nPlease provide the following:\n'));
  for (const param of required) {
    const value = await promptForParam({ ...param, label: param.label ?? param.name });
    if (value !== undefined) params[param.name] = value;
  }
  return { option: selected.name, ...(Object.keys(params).length > 0 ? { params } : {}) };
}
