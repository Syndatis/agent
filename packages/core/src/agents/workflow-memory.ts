import { Tool } from '../classes/LLMExecutor.js';
import { flag } from '../plugins/builtin/tool-args.js';
import { substituteParams } from '../types/provider.js';

/**
 * Per-workflow-run key-value store. Survives state transitions and
 * `history: "clear"`; reset on each `execute()` call.
 *
 * Reads happen via the template syntax `$memory()` (full dump) and
 * `$memory("key")` (single value); writes via the LLM tools
 * `memory_set` / `memory_remove` / `memory_clear`, gated by the state's
 * `memory:write` / `memory:remove` abilities.
 */
export class WorkflowMemory {
  private store: Map<string, string> = new Map();

  set(key: string, value: string): void {
    this.store.set(key, value);
  }

  get(key: string): string | undefined {
    return this.store.get(key);
  }

  has(key: string): boolean {
    return this.store.has(key);
  }

  remove(key: string): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  size(): number {
    return this.store.size;
  }

  /** Snapshot used for serialization and `$memory()` rendering. */
  entries(): Array<[string, string]> {
    return Array.from(this.store.entries()).sort(([a], [b]) => a.localeCompare(b));
  }

  toObject(): Record<string, string> {
    return Object.fromEntries(this.entries());
  }

  loadObject(obj: Record<string, string>): void {
    this.store.clear();
    for (const [k, v] of Object.entries(obj)) {
      this.store.set(k, String(v));
    }
  }
}

/**
 * Pattern for `$memory()` and `$memory("key")` (single or double quotes).
 * Captures the optional key in group 1.
 */
const MEMORY_PATTERN = /\$memory\(\s*(?:(["'])([^"']*)\1\s*)?\)/g;

/**
 * Read-only view of WorkflowMemory used by `substituteMemoryRefs`. The
 * full `WorkflowMemory` class satisfies it; provider contexts thread
 * memory through under this structural type to avoid pulling the class
 * into core/src/types.
 */
export interface WorkflowMemoryView {
  get(key: string): string | undefined;
  entries(): Array<[string, string]>;
}

/**
 * Render the memory map as plain text for the `$memory()` no-arg form.
 * Each entry on its own line as `key: value`, keys sorted alphabetically.
 */
function renderFullMemory(memory: WorkflowMemoryView): string {
  const entries = memory.entries();
  if (entries.length === 0) return '(memory is empty)';
  return entries.map(([k, v]) => `${k}: ${v}`).join('\n');
}

/** Placeholder rendered for `$memory("key")` when the key is unset. */
export const MEMORY_MISSING_PLACEHOLDER = '*not available*';

/** Placeholder rendered when recursive substitution hits a cycle. */
export const MEMORY_CYCLE_PLACEHOLDER = '*cycle*';

/** Hard ceiling for recursion depth in {@link substituteMemoryRefsRecursive}. */
export const MEMORY_MAX_SUBSTITUTION_DEPTH = 16;

/**
 * Substitute `$memory()` and `$memory("key")` references in a template.
 * Run this AFTER `${...}` substitution so memory contents are inserted
 * verbatim without being re-evaluated as parameter expressions. Missing
 * keys render as `*not available*` so prompts surface the gap clearly
 * instead of silently inserting an empty string (which used to leave
 * sentences like "Build command: " trailing unhelpfully).
 *
 * NOTE: single-pass. A stored value that itself contains
 * `$memory(...)` refs has those refs preserved verbatim. Use
 * {@link substituteMemoryRefsRecursive} when you want the
 * substitution to expand nested references (typically at *write*
 * time via `memory_set` with `substitute: true`).
 */
/**
 * Keys a template reads via `$memory("key")` that are not set.
 *
 * Only the keyed form is reported: the no-arg `$memory()` dump renders
 * "(memory is empty)" for an empty store, which is a legitimate state rather
 * than a missing input.
 *
 * A state whose prompt interpolates a key nobody wrote is almost always a
 * workflow authoring bug — the classic case being one state writing
 * `doc_text_draft` while the next reads `draft_plan`. Rendering a placeholder
 * lets the run continue into a state whose central input is absent, which is
 * how a planner ends up looping on the only tool it has left instead of
 * failing where the mistake actually is.
 */
export function findMissingMemoryRefs(template: string, memory: WorkflowMemoryView): string[] {
  const missing = new Set<string>();
  for (const match of template.matchAll(MEMORY_PATTERN)) {
    const key = match[2];
    if (key === undefined) continue;
    if (memory.get(key) === undefined) missing.add(key);
  }
  return [...missing];
}

export function substituteMemoryRefs(template: string, memory: WorkflowMemoryView): string {
  return template.replace(MEMORY_PATTERN, (_match, _quote, key) => {
    if (key === undefined) return renderFullMemory(memory);
    const value = memory.get(key);
    return value !== undefined ? value : MEMORY_MISSING_PLACEHOLDER;
  });
}

/**
 * Recursively substitute `$memory(...)` and plain `${name}` /
 * `${name || 'fallback'}` references in a template. Used by `memory_set`
 * when the LLM passes `substitute: true`. The text is the model's, so no
 * `${...}` expression in it is ever evaluated (`substituteParams` leaves
 * them as written). The value is fully expanded at *write* time so the stored entry
 * is a snapshot of memory + params *as of that moment*, not a
 * deferred template that breaks the next time something it references
 * changes.
 *
 * Cycle detection
 * ----------------
 * Each recursive call carries a `resolving` set of memory keys
 * currently being expanded. When we re-enter the same key (e.g.
 * `A` → contains `$memory("B")` → `B` contains `$memory("A")`),
 * the recursive call emits `*cycle*` instead of recursing further.
 * This is the failure mode the user explicitly asked about.
 *
 * Depth fallback
 * --------------
 * Even without an actual cycle, a chain of substitutions could in
 * principle blow the stack (`A → B → C → D → ...`). We bound it at
 * {@link MEMORY_MAX_SUBSTITUTION_DEPTH} so a runaway template can't
 * lock up the workflow.
 *
 * Order
 * -----
 * `${...}` (param) substitution runs *first* at each level, so a
 * stored value like `${userName}: $memory("greeting")` resolves
 * `${userName}` against the live params before the memory ref
 * recursion kicks in.
 */
export function substituteMemoryRefsRecursive(
  template: string,
  memory: WorkflowMemoryView,
  params: Map<string, unknown> = new Map(),
): string {
  const resolve = (text: string, resolving: Set<string>, depth: number): string => {
    if (depth >= MEMORY_MAX_SUBSTITUTION_DEPTH) return text;
    const afterParams = params.size > 0 ? substituteParams(text, params) : text;
    return afterParams.replace(MEMORY_PATTERN, (_match, _quote, key) => {
      if (key === undefined) {
        // Full-memory dump: each entry expanded individually so any
        // `$memory(...)` nested inside another key's value still
        // resolves and cycle-detection applies per key.
        const rendered = memory.entries().length === 0
          ? '(memory is empty)'
          : memory
              .entries()
              .map(([k, v]) => `${k}: ${resolve(v, resolving, depth + 1)}`)
              .join('\n');
        return rendered;
      }
      if (resolving.has(key)) {
        return MEMORY_CYCLE_PLACEHOLDER;
      }
      const value = memory.get(key);
      if (value === undefined) return MEMORY_MISSING_PLACEHOLDER;
      resolving.add(key);
      try {
        return resolve(value, resolving, depth + 1);
      } finally {
        resolving.delete(key);
      }
    });
  };
  return resolve(template, new Set<string>(), 0);
}

/** Ability identifier strings recognised by the memory subsystem. */
export const MEMORY_ABILITY_WRITE = 'memory:write';
export const MEMORY_ABILITY_REMOVE = 'memory:remove';

/**
 * Build the LLM-facing memory tools matching the abilities a state
 * declares. Reads do not need a tool — the prompt syntax is enough — so
 * `memory:write` grants `memory_set` and `memory:remove` grants both
 * `memory_remove` and `memory_clear`.
 *
 * `onChange`, when supplied, is invoked after every mutation. Used by
 * the StateMachineAgent to emit a `memory_snapshot` event so the
 * desktop UI's inspector pane refreshes live.
 */
export function createMemoryTools(
  memory: WorkflowMemory,
  abilities: string[],
  onChange?: () => void,
  /**
   * Snapshot accessor for the agent's live state-parameters. Used by
   * the optional `substitute` path on `memory_set` so a value like
   * `Build error: ${errorMessage}` can be resolved against the
   * current params *at write time* rather than carried verbatim as a
   * deferred template.
   *
   * Passed as a getter (not a plain Map) so the tool reads the
   * **latest** params snapshot on every call — the agent mutates the
   * underlying Map in place between turns, and a captured reference
   * would just point at the same Map anyway, but the getter form
   * keeps the contract explicit.
   */
  getStateParams?: () => Map<string, unknown>,
): Tool[] {
  const set = new Set(abilities);
  const tools: Tool[] = [];
  const notify = () => {
    try {
      onChange?.();
    } catch {
      /* never let a UI-facing callback break a tool call */
    }
  };

  if (set.has(MEMORY_ABILITY_WRITE)) {
    tools.push({
      name: 'memory_set',
      description:
        'Save a value to workflow memory under a key. Memory persists for the entire workflow run and survives history clears. ' +
        'Use this to record discoveries (build commands, file paths, error messages, derived values) that later states will need. ' +
        '\n\n' +
        'Set `substitute: true` to snapshot — i.e. resolve any `$memory("...")`, `${name}` and `${name || \'fallback\'}` placeholders in the value *now* against current memory + state params before storing (anything else inside `${...}` is kept as written; nothing is evaluated). ' +
        'Without that flag the value is stored byte-for-byte and only the *outer* `$memory("key")` lookup in a prompt is resolved (nested refs in the stored text stay literal). ' +
        'Recursion has cycle detection: a chain that points back to a key already being resolved emits `*cycle*` instead of looping.',
      parameters: [
        { name: 'key', type: 'string', description: 'Memory key (short, descriptive identifier)', required: true },
        { name: 'value', type: 'string', description: 'Value to store under the key', required: true },
        {
          name: 'substitute',
          type: 'boolean',
          description:
            'Resolve placeholders in `value` at write time. Defaults to false (store verbatim).',
          required: false,
        },
      ],
      executor: async (args: Record<string, unknown>) => {
        const key = String(args.key ?? '').trim();
        // A structured value (a list the model sent as an array) is stored as
        // JSON, so a provider's `JSON.parse(memory['key'])` reads it back.
        let value = typeof args.value === 'string' ? args.value : args.value === undefined || args.value === null ? '' : JSON.stringify(args.value);
        if (!key) return JSON.stringify({ ok: false, error: 'key is required' });

        let substituted = false;
        if (flag(args.substitute) === true) {
          const params = getStateParams ? getStateParams() : new Map<string, unknown>();
          value = substituteMemoryRefsRecursive(value, memory, params);
          substituted = true;
        }

        memory.set(key, value);
        notify();
        return JSON.stringify({
          ok: true,
          key,
          size: memory.size(),
          substituted,
          storedLength: value.length,
        });
      },
    });
  }

  if (set.has(MEMORY_ABILITY_REMOVE)) {
    tools.push({
      name: 'memory_remove',
      description: 'Remove a single key from workflow memory.',
      parameters: [
        { name: 'key', type: 'string', description: 'Memory key to remove', required: true },
      ],
      executor: async (args: Record<string, unknown>) => {
        const key = String(args.key ?? '').trim();
        if (!key) return JSON.stringify({ ok: false, error: 'key is required' });
        const removed = memory.remove(key);
        notify();
        return JSON.stringify({ ok: true, removed, size: memory.size() });
      },
    });
    tools.push({
      name: 'memory_clear',
      description: 'Wipe all keys from workflow memory. Use sparingly.',
      parameters: [],
      executor: async () => {
        const before = memory.size();
        memory.clear();
        notify();
        return JSON.stringify({ ok: true, cleared: before });
      },
    });
  }

  return tools;
}
