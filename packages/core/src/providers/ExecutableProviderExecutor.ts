/**
 * Executable Provider Executor
 *
 * Runs a command with `${param}`, `${expression}` and `$memory("key")`
 * values filled in; an expression (`${build.dir}`) is evaluated in the
 * workflow's expression sandbox. Values come from transition arguments and
 * workflow memory, which a model writes, so none is ever parsed by a shell:
 * with `args`, they are argv entries; in a shell `command`, each becomes a
 * shell variable the script expands, so a value holding `;` or `$(...)`
 * stays text.
 */

import path from 'path';

import { resolveExpression, substituteExpressions, type ExpressionOptions } from '../agents/workflow-expressions.js';
import { substituteMemoryRefs } from '../agents/workflow-memory.js';
import { runCommand } from '../lib/run-command.js';
import { getToolAbortSignal } from '../lib/tool-abort.js';
import { captureIfTooLong } from '../services/LongOutputStore.js';
import type {
  ExecutableProvider,
  ProviderResult,
  ProviderContext,
} from '../types/provider.js';
import { PARAM_SUBSTITUTION_PATTERN } from '../types/provider.js';

import { BaseProviderExecutor, executableResult, failureResult } from './ProviderExecutor.js';

const expressionOptions = (context: ProviderContext): ExpressionOptions =>
  ({ trusted: context.allowTrusted, memory: context.memory });

/** A field with its `${...}` and `$memory(...)` values written in (argv entries, the working directory). */
async function resolveString(template: string, context: ProviderContext): Promise<string> {
  const withParams = await substituteExpressions(template, context.params, expressionOptions(context));
  return context.memory ? substituteMemoryRefs(withParams, context.memory) : withParams;
}

/** `$memory("key")` / `$memory()`, as workflow-memory reads them. */
const MEMORY_REF = /\$memory\(\s*(?:(["'])([^"']*)\1\s*)?\)/y;
const PLACEHOLDER = new RegExp(PARAM_SUBSTITUTION_PATTERN.source, 'y');

/**
 * A shell command with each value it names turned into a variable: the
 * script is returned with `${SYNDATIS_V<n>}` where the value was, and the
 * values go in `vars`. Inside single quotes the reference is spliced in as
 * `'"${SYNDATIS_V<n>}"'`, so it still reads as the literal value there.
 * A placeholder that does not resolve is left as written, as before.
 */
export async function shellTemplate(
  template: string,
  context: ProviderContext,
): Promise<{ script: string; vars: Record<string, string> }> {
  const vars: Record<string, string> = {};
  let script = '';
  let quote: "'" | '"' | null = null;
  const reference = (value: string) => {
    const name = `SYNDATIS_V${Object.keys(vars).length}`;
    vars[name] = value;
    return quote === "'" ? `'"\${${name}}"'` : `\${${name}}`;
  };
  for (let i = 0; i < template.length;) {
    const c = template[i];
    if (c === '\\' && quote !== "'") {
      script += template.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c === "'" && quote !== '"') quote = quote === "'" ? null : "'";
    else if (c === '"' && quote !== "'") quote = quote === '"' ? null : '"';
    else if (c === '$') {
      PLACEHOLDER.lastIndex = i;
      const placeholder = PLACEHOLDER.exec(template);
      if (placeholder) {
        const value = await resolveExpression(placeholder[1], context.params, expressionOptions(context));
        script += value === undefined ? placeholder[0] : reference(value);
        i += placeholder[0].length;
        continue;
      }
      MEMORY_REF.lastIndex = i;
      const memory = context.memory ? MEMORY_REF.exec(template) : null;
      if (memory) {
        script += reference(substituteMemoryRefs(memory[0], context.memory!));
        i += memory[0].length;
        continue;
      }
    }
    script += c;
    i++;
  }
  return { script, vars };
}

/** A command that names one executable, so it needs no shell. */
const BARE_EXECUTABLE = /^[\w./@+-]+$/;

/**
 * Default timeout for executable providers (60 seconds).
 */
const DEFAULT_TIMEOUT = 60000;

/** What each stream keeps of a long output (its head and tail), before the provider's own cap. */
const MAX_STREAM_CHARS = 10 * 1024 * 1024;

/**
 * Executor for executable providers.
 */
export class ExecutableProviderExecutor extends BaseProviderExecutor<ExecutableProvider> {
  /**
   * Execute a command.
   */
  async execute(provider: ExecutableProvider, context: ProviderContext): Promise<ProviderResult> {
    try {
      const base = context.workingDirectory || process.cwd();
      // A relative directory is the run's, not the server's.
      const cwd = provider.workingDirectory
        ? path.resolve(base, await resolveString(provider.workingDirectory, context))
        : base;

      const args = await Promise.all((provider.args ?? []).map((arg) => resolveString(arg, context)));
      const env: NodeJS.ProcessEnv = { ...process.env, ...provider.env };
      let run: { command: string; args: string[]; shell: boolean };
      const command = await resolveString(provider.command, context);
      if (BARE_EXECUTABLE.test(command)) {
        run = { command, args, shell: false };
      } else if (process.platform === 'win32') {
        if (provider.command !== command || args.length > 0) {
          return failureResult(
            'On Windows an executable provider that takes parameters must name a bare executable and pass them in `args`.',
            { errorCode: 'EXEC_ERROR', recoverable: false },
          );
        }
        run = { command, args: [], shell: true };
      } else {
        // A script: its values become variables, and `args` its "$@".
        const { script, vars } = await shellTemplate(provider.command, context);
        Object.assign(env, vars);
        run = { command: args.length > 0 ? `${script} "$@"` : script, args, shell: true };
      }

      const result = await runCommand({
        ...run,
        limitMemory: true,
        cwd,
        env,
        timeoutMs: provider.timeout ?? DEFAULT_TIMEOUT,
        signal: context.abortSignal ?? getToolAbortSignal(),
        maxOutputChars: MAX_STREAM_CHARS,
      });

      if (result.spawnError) {
        return failureResult(`Failed to execute command: ${result.spawnError}`, { errorCode: 'EXEC_ERROR', recoverable: false });
      }
      if (result.stoppedBy === 'timeout') {
        return failureResult('Command timed out', { errorCode: 'TIMEOUT', recoverable: true });
      }
      if (result.stoppedBy === 'interrupt') {
        return failureResult('Command was aborted', { errorCode: 'ABORTED', recoverable: false });
      }
      if (result.signal) {
        return failureResult(`Command was killed by ${result.signal}`, { errorCode: 'KILLED', recoverable: false });
      }

      const exitCode = result.exitCode ?? 0;
      const success = exitCode === 0;

      // Cap stdout / stderr before they flow into templates, the parsed
      // `data`, or (via the caller) workflow memory: a multi-megabyte
      // build log would otherwise fill the next prompt's context window.
      // The full output is saved under `~/.synagent/logs/` and the text
      // keeps head + tail with a marker line naming the file, so the
      // model can `fs_read` the rest. `outputCharLimit` on the provider
      // sets the cap (default 60K chars, ≈ 15K tokens).
      const cap = provider.outputCharLimit;
      const labelBase = path.basename((provider.command || 'exec').split(/\s+/)[0] || 'exec');
      let stdout = (await captureIfTooLong(result.stdout.text, { maxChars: cap, label: `${labelBase}-stdout` })).text;
      const stderr = (await captureIfTooLong(result.stderr.text, { maxChars: cap, label: `${labelBase}-stderr` })).text;

      const templateValues = () => new Map([
        ['stdout', stdout],
        ['stderr', stderr],
        ['exitCode', exitCode.toString()],
      ]);
      const options = expressionOptions(context);
      if (success && provider.successTemplate) {
        stdout = await substituteExpressions(provider.successTemplate, templateValues(), options);
      } else if (!success && provider.errorTemplate) {
        stdout = await substituteExpressions(provider.errorTemplate, templateValues(), options);
        // An error template makes the failure a result the state machine handles.
        return executableResult(true, exitCode, stdout, stderr, this.parseOrRaw(stdout, provider));
      }

      return executableResult(success, exitCode, stdout, stderr, this.parseOrRaw(stdout, provider));
    } catch (error) {
      return failureResult(
        error instanceof Error ? error.message : String(error),
        { errorCode: 'PROVIDER_ERROR' }
      );
    }
  }

  /** The output as the provider's parser reads it, or the raw text when it does not parse. */
  private parseOrRaw(output: string, provider: ExecutableProvider): unknown {
    try {
      return this.parseOutput(output, provider.outputParser || 'text');
    } catch {
      return output;
    }
  }

  /**
   * Parse command output based on the specified parser.
   */
  private parseOutput(output: string, parser: 'json' | 'lines' | 'text'): unknown {
    const trimmed = output.trim();

    switch (parser) {
      case 'json':
        return JSON.parse(trimmed);

      case 'lines':
        return trimmed
          .split('\n')
          .map(line => line.trim())
          .filter(line => line.length > 0);

      case 'text':
      default:
        return trimmed;
    }
  }
}
