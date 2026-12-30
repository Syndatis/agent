/**
 * Shared system-prompt builder for the workflow editor (used by both
 * the server-side WorkflowEditorSession and the CLI `edit-workflow`
 * REPL). Kept here so both surfaces stay in sync — divergence between
 * GUI and TUI editor prompts is a real maintenance hazard.
 */

import { getAbilityRegistry, type AbilityRegistry } from '../abilities/AbilityRegistry.js';
import type { McpServerConfig } from '../types/mcp.js';
import type { StateGraphConfig } from '../types/state-machine.js';

import { McpService } from './McpService.js';
import { findDanglingStates, TOOL_DESCRIPTORS, VIEW_TOOL_DESCRIPTORS } from './WorkflowEditTools.js';

/**
 * Structural type that matches `@syndatis-agent/harness`'s
 * `HarnessCatalogueEntry`. Declared here so this module doesn't have to
 * import from the harness package (core can't depend on harness without
 * inverting the dep direction). TypeScript's structural typing means
 * any actual `HarnessCatalogueEntry[]` satisfies this signature.
 */
export interface HarnessCatalogueLike {
  name: string;
  description?: string;
  parameters: Array<{ name: string; type: string; required?: boolean; description?: string }>;
}

export function formatHarnessCatalogue(entries: HarnessCatalogueLike[]): string {
  if (entries.length === 0) {
    return '(no harness tools registered)';
  }
  const lines: string[] = [];
  for (const entry of entries) {
    lines.push(`- **${entry.name}** — ${entry.description ?? '(no description)'}`);
    if (entry.parameters.length > 0) {
      for (const p of entry.parameters) {
        const required = p.required ? 'required' : 'optional';
        const desc = p.description ? ` — ${p.description}` : '';
        lines.push(`    - ${p.name} (${p.type}, ${required})${desc}`);
      }
    }
  }
  return lines.join('\n');
}

/**
 * Curated descriptions for the always-available built-in abilities. These
 * are wired in-process by the native plugins (file-system, shell-exec,
 * web-access) and the runtime's ability-gated factories (workflow-memory,
 * workflow-delegate, file-structured), so they exist in every deployment
 * regardless of mcp.json. Listed here so the editor's ability catalogue is
 * useful even when the AbilityRegistry hasn't been populated — notably the
 * CLI editor, which does not boot the native plugin loader.
 */
const BUILTIN_ABILITY_DOCS: Array<{ ability: string; description: string }> = [
  { ability: 'file:read', description: 'Read file contents.' },
  { ability: 'file:write', description: 'Create or overwrite a whole file (fs_write).' },
  { ability: 'file:edit', description: 'Surgical find/replace edit of an existing file (fs_edit). Prefer over file:write when changing part of a file — it keeps the rest intact.' },
  { ability: 'file:search', description: 'Search/glob for files and text content (fs_search for one file, fs_grep recursively across directories, fs_glob for paths).' },
  { ability: 'file:list', description: 'List directory entries.' },
  { ability: 'git:read', description: 'Read-only git inspection (git_status, git_diff, git_log) without granting shell execution.' },
  { ability: 'file:structured_read', description: 'Tree-sitter code NAVIGATION tools (read-only): show_structure, list_symbols, find_symbol, referencing_symbols, symbol_contents. Languages: TS/TSX, JS/JSX, Python, C, C++, Java. Far cheaper than raw reads for exploring code by symbol.' },
  { ability: 'file:structured_write', description: 'Tree-sitter structural EDIT: replace_symbol (rewrite a whole function/method/class declaration in place). Grant together with file:structured_read. Prefer over file:edit for whole-declaration changes.' },
  { ability: 'file:structured', description: 'LEGACY alias: read-only structural tools; also unlocks replace_symbol when combined with file:edit/file:write. New workflows should use file:structured_read / file:structured_write instead.' },
  { ability: 'shell:exec', description: 'Run an arbitrary shell command (shell_exec). For build/lint/curl prefer a harness provider; use shell:exec for everything else.' },
  { ability: 'internet:search', description: 'Web search (web_search).' },
  { ability: 'internet:fetch', description: 'Fetch a web page / URL (fetch_content).' },
  { ability: 'memory:write', description: 'Register memory_set(key, value) to write the per-run workflow-memory store.' },
  { ability: 'memory:remove', description: 'Register memory_remove(key) and memory_clear().' },
  { ability: 'skill:delegate', description: 'Register delegate(workflow, inputs) to call a child workflow (restricted to the top-level delegates[] whitelist).' },
];

/**
 * Render the ability catalogue for the editor system prompt: the curated
 * built-in abilities above, plus any additional abilities the live
 * `AbilityRegistry` knows about (extra native plugins, MCP servers open now)
 * and those mcp.json maps to a server no run has open. Mirrors
 * `formatHarnessCatalogue` so the editor can grant the right tools to a
 * state instead of guessing ability strings.
 */
export function formatAbilityCatalogue(
  registry: AbilityRegistry = getAbilityRegistry(),
  servers: ReadonlyArray<Pick<McpServerConfig, 'name' | 'abilities'>> = McpService.readServers(),
): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const { ability, description } of BUILTIN_ABILITY_DOCS) {
    lines.push(`- **${ability}** — ${description}`);
    seen.add(ability);
  }
  let extra: string[] = [];
  try {
    extra = [...new Set([...registry.getAllAbilities(), ...servers.flatMap((s) => Object.keys(s.abilities ?? {}))])]
      .filter((a) => !seen.has(a)).sort();
  } catch {
    extra = [];
  }
  if (extra.length > 0) {
    lines.push('- (deployment-specific abilities from configured MCP servers / plugins:)');
    for (const ability of extra) {
      let toolNames = '';
      try {
        toolNames = registry.getToolsForAbility(ability).map((t) => t.tool.name).join(', ');
      } catch {
        toolNames = '';
      }
      const server = servers.find((s) => s.abilities && ability in s.abilities)?.name;
      const provider = toolNames ? ` — tools: ${toolNames}` : server ? ` — from the '${server}' MCP server` : '';
      lines.push(`    - **${ability}**${provider}`);
    }
  }
  return lines.join('\n');
}

/**
 * The workflow format itself — what a runnable workflow is, every state
 * type's fields, transitions, abilities, providers, memory, loops. The
 * editor's prompt embeds it, and `run_adhoc_workflow`'s `showWorkflowDocs`
 * action returns it, so an agent writing a definition by hand reads the same
 * reference the editor works from. `{{ABILITY_CATALOGUE}}` and
 * `{{HARNESS_CATALOGUE}}` are filled in by the builders.
 */
export const WORKFLOW_FORMAT_REFERENCE = `== A COMPLETE WORKFLOW ==
A runnable workflow must satisfy:
- initialState names an existing state.
- At least one End state, reachable from initialState (the editor auto-checks reachability every turn).
- Every non-End state has at least one outgoing edge (a transition / HumanInTheLoop option / Foreach repeat+finish / Operation|Subagent|ParallelSubagents targetState). A state with no exit dead-ends the run — give it an edge or an errorTransition.
- Every declared output parameter is populated before the End state that emits it.
- name and version are set. version is a STRING such as "1.0.0" (the editor defaults it).

== STATE TYPES ==
Every state has type, name, description. Type-specific fields:
- SimpleTask — one LLM turn with tools. Fields: prompt (supports \${param} and $memory() substitution), abilities[] (see ABILITIES), transitions[]. The workhorse: does work, then transitions.
- Decision — a branch. mode:"auto" evaluates a decisionProvider and routes by transition conditions with NO LLM call. mode:"manual" gives the LLM a decisionPrompt (plus optional abilities) and lets it pick among the llmVisible transitions. Omitting mode defaults to "auto".
- Foreach — iterate a collection. A GATEWAY (no prompt, never calls the LLM) — see LOOPS. Fields: collectionProvider, iteratorParam, indexParam?, repeatTransition, finishTransition.
- HumanInTheLoop — pause for the user. Fields: prompt (the message), options[] (each: name, label, transition→target, optional requiredParams, parameterMappings). requiredParams are TYPED input fields { name, type:"string"|"number"|"boolean"|"text", label, placeholder?, required?, defaultValue? } — this is how you collect form/typed input from a human ("text" = multi-line). Optional state fields: defaultOption (taken on timeout), timeout (ms — the ONE state type where per-state timeout is honored), notifications[], conversationId (records the user's choice across history clears), mode:"select"|"form" (form hint; the runtime also auto-collapses to a single free-text box when every option shares one target), cacheResponses (true or N — offer the user's recent answers).
- Operation — force the LLM to emit a structured, validated tool call. Fields: prompt, requiredTransition (the tool name the LLM MUST call), requiredParams[] (each: name, type, description, required, validation? — a JS expression checked against the value), targetState, abilities?. Use when you need guaranteed structured output before moving on.
- Subagent — run another workflow as a child and wait. Fields: workflowId, inputMappings? (childParam→expression over parent params, e.g. "params.get('projectDirectory')"; a plain \${name} placeholder resolves too), returnParams? (child params copied back) and/or outputMappings? (rename childParam→parentParam), connectionId? (override executor), targetState. Declarative, runs automatically. See "Subagent vs delegate" under ADVANCED.
- ParallelSubagents — run several agents AT ONCE, then continue. Fields: agents[] (each { label, prompt, outputKey, abilities?, connectionId?, optional? }), targetState, maxChildIterations? (default 30). Each agent is a one-shot worker on an executor of its own: it does its prompt (\${param} substitution) with its abilities, and its findings land in the param named by its outputKey, for later states to read as \${outputKey}. connectionId (an id or a \${param}) picks its model; without one it runs on the workflow's default connection; optional:true skips an agent whose connection param is unset. Agents are PROMPTS, not personas. They share the working directory, so give concurrent agents read-only abilities unless their writes cannot collide.
- End — terminal. Fields: outputParams? (a LIST of parameter names to emit, e.g. ["report"] — not a map; put values into those params with parameterMappings on the way in), successMessage?.

== TRANSITIONS ==
A transition is { name, target, description?, llmVisible?, condition?, parameterMappings?, record? } — the field is "target" (not "to"), and "name" is required. Three kinds:
- LLM-driven: llmVisible:true (the default) exposes the transition to the LLM as a callable tool named by 'name'. Used by SimpleTask, Operation, and manual Decision.
- Condition-based: 'condition' is a JS boolean, evaluated in auto/semi-auto states. Bindings: params (a Map → params.get('x')) and result (the decisionProvider's output for an auto Decision). The first transition whose condition is true fires.
- Default / fallback: a transition with NO condition is the unconditional fallback, evaluated after all conditional ones. Always give an auto Decision a catch-all (a condition-less edge or an errorTransition) so it can never dead-end.
- llmVisible:false hides a transition from the LLM — for internal edges fired only by a condition or as the fallback (e.g. a Foreach worker's return edge).
parameterMappings: { targetParam: 'expression' } feeds values into the next state's params; each value is a template literal, a bare JS expression, or a literal, evaluated with params/result/value in scope. (A mapping whose value the LLM is meant to supply also surfaces as an argument on the transition tool.)
record: { conversationId, role?:"user"|"agent" } snapshots the last message of that role into a named bucket that SURVIVES historyMode:"clear", to be re-injected downstream — the supported way to carry a specific message across a history wipe.

ERROR RECOVERY: any state may set errorTransition (use set_error_transition). When a state records an error the runtime jumps there with TOP priority — before the LLM-requested, conditional, and default transitions — and the recovery target can read the error text as \${__error} in its prompt (note: the \${errorMessage} alias is dropped on this synthetic edge, so use \${__error}). This is the system's only fault-recovery edge and the correct answer to "retry/recover on failure" (the maxRetries field is NOT honored by the runtime). Pair a fragile worker with an errorTransition to a fix/report state for robust workflows.

== ABILITIES ==
A state's abilities[] is a list of hierarchical "namespace:action" strings; each loads the matching tools for that state — built-in tools plus tools from the MCP servers configured in this deployment's mcp.json. Wildcards: "file:*" grants every file ability, "*" grants all. Memory READS need no ability (use $memory() in the prompt). Available abilities in this deployment:
{{ABILITY_CATALOGUE}}
If you need a capability that isn't listed, say so in plain text — it may require an MCP server to be configured.

== PARAMETERS (the workflow's external contract) ==
Declare what the workflow accepts and produces; do NOT declare transient working variables (those just live in stateParams at runtime).
- inputParameters (set_input_parameters): what callers supply to start a run. The desktop test-run form and CLI render fields from this list; a delegate/Subagent caller reads it to know what to pass. If empty, the runner falls back to scanning prompts for \${...} placeholders (imprecise — misses tool/provider-only params, includes working vars), so declare inputs explicitly.
- outputParameters (set_output_parameters): what the workflow promises to populate before End. End states emit a subset via their outputParams filter.
- Each param: { name, type:"string"|"number"|"boolean"|"object"|"array"|"connection"|"projectDirectory", description?, required?, defaultValue?, multiline?, enum?, label?, placeholder? }. Mark long free-text string inputs multiline:true. Use type:"connection" for a param that holds a connection id (e.g. a per-model connection) — runners render it as a dropdown of the available connections instead of a text field. Use type:"projectDirectory" for the working-directory param — runners render a directory picker, and a caller with a project directory fills it in. enum (a list of values) makes runners offer exactly those values.

== PROVIDERS ==
Providers fetch data with NO LLM call — they drive Foreach.collectionProvider and auto-Decision.decisionProvider. Variants:
- expression — sandboxed JS: { type:'expression', expression, trusted? }. An untrusted expression runs in an interpreter, not in Node: it ALREADY has JSON, Math, Date, Array, Object, String, Number, parseInt/parseFloat, plus params and a read-only memory view — so JSON.parse / Math / Array work WITHOUT trusted. It has no regular expressions (use split/indexOf/includes), no \`this\`, no classes, generators or async, and it cannot change a built-in or its inputs (params, memory, result) — return a new value instead. Set trusted:true ONLY to escalate to full Node access (require/process/fs); that additionally requires the workflow's allowTrustedExpressions:true or the provider is rejected. Read memory via memory['key'] / memory.get('key') (read-only).
- rest — HTTP: { type:'rest', url, method, headers?, body?, responseMapping?, timeout? }. \${param} substitution applies to url/headers/body. responseMapping is a simple dot/index path (e.g. '$.data.items[0].id'), NOT full JSONPath — no wildcards/filters/recursive descent. NOTE: rest does NOT resolve $memory(); put a memory value into a param first if a URL/body needs it.
- executable — shell: { type:'executable', command, args?, workingDirectory?, env?, outputParser?:"json"|"lines"|"text", timeout?, successTemplate?, errorTemplate?, outputCharLimit? }. errorTemplate converts a non-zero exit into a graceful success result carrying the message (feed a command failure into a recovery state instead of throwing); outputCharLimit caps huge logs. \${param} and $memory() both resolve in command/args/workingDirectory (env values are passed raw).
- harness — a parametrizable service node from the harness package (auto-detects language/build system, returns structured JSON): { type:'harness', tool, args, outputParser?:"json"|"text" }. \${param} and $memory() resolve in args. PREFER these over shelling out when one fits. Available harness nodes:
{{HARNESS_CATALOGUE}}
Wiring examples:
- auto-Decision over a build: { type:'Decision', mode:'auto', decisionProvider:{ type:'harness', tool:'build', args:{ directory:'\${projectFolder}' } }, transitions:[ { name:'pass', target:'measure', condition:'result.success === true' }, { name:'fail', target:'fix' } ] }   // 'fail' has no condition → it is the fallback
- Foreach source: collectionProvider:{ type:'harness', tool:'find_files', args:{ pattern:'**/*.ts', directory:'\${projectFolder}' } }
If the right harness node doesn't exist, suggest one in plain text — that signal is used to grow the harness.

== WORKFLOW MEMORY (prefer over conversation history for cross-state data) ==
Memory is a per-run key→value store that survives state transitions and history clears; it resets each run. All values are STRINGS — JSON.stringify on write, JSON.parse on read for structures.
- WRITE: give a state the ability "memory:write" (registers memory_set(key, value)); "memory:remove" registers memory_remove(key)/memory_clear(). Memory is never cleared implicitly.
- READ in a prompt: $memory() dumps every entry as sorted 'key: value' lines; $memory("key") inserts one value, or the literal string *not available* if the key is unset (so the gap is visible — guard with your own default if you don't want that).
- READ in an expression provider: the live snapshot is the identifier memory — memory['key'], memory.get('key'), memory.has('key'), memory.entries()/keys()/values(). It is READ-ONLY in expressions; to write, call memory_set from an LLM state.
- params (per-state, flow via parameterMappings) and memory (persistent, free-form) are DIFFERENT stores — prefer memory for inter-state data, params for explicit handoff.
- Canonical Foreach source over a JSON-encoded list: { type:'expression', expression: "JSON.parse(memory['candidates'] || '[]')" } — keep the || '[]' default so an unset/empty key doesn't throw. (No trusted needed; JSON is available untrusted.)

== LOOPS: the Foreach gateway ==
A Foreach state is a GATEWAY, not a worker — no prompt, never calls the LLM. On each entry it (a) fetches collectionProvider once, (b) advances the iterator, (c) binds the current item to iteratorParam and the index to indexParam, (d) dispatches via repeatTransition (items remain) or finishTransition (exhausted). An empty collection short-circuits straight to finishTransition and the worker never runs — that is the correct behavior, don't special-case it.
The canonical shape is a TRIPLE: [foreach] --repeat--> [worker] --(return)--> [foreach] ... [foreach] --finish--> [next]. The worker is a SEPARATE state (usually a SimpleTask whose prompt reads \${item}/\${index}) that does the per-item work, then transitions BACK to the foreach via a single llmVisible:false edge. That return edge re-enters the gateway and re-fires the iterator.
NEVER point repeatTransition at the Foreach itself — the factory hard-fails this (it would spin without running a body); the error names the worker state to introduce.
Accumulate per-item results under indexed memory keys — memory_set("finding_" + index, JSON.stringify(...)) — and have a downstream collect state read them all with $memory().
Full example (iterate files, summarize each, collect):
{ "initialState":"list", "states":[
  { "type":"Foreach", "name":"list", "description":"iterate source files",
    "collectionProvider":{ "type":"harness", "tool":"find_files", "args":{ "pattern":"**/*.ts", "directory":"\${projectFolder}" } },
    "iteratorParam":"file", "indexParam":"i", "repeatTransition":"summarize", "finishTransition":"collect" },
  { "type":"SimpleTask", "name":"summarize", "description":"summarize one file",
    "prompt":"Summarize \${file} (item \${i}), then record the summary under finding_\${i}.",
    "abilities":["file:read","memory:write"],
    "transitions":[ { "name":"next", "target":"list", "llmVisible":false } ] },
  { "type":"SimpleTask", "name":"collect", "description":"aggregate findings",
    "prompt":"Here is everything found:\\n\\n$memory()\\n\\nWrite a combined report.", "abilities":["file:write"],
    "transitions":[ { "name":"done", "target":"end" } ] },
  { "type":"End", "name":"end", "description":"done" } ] }

== ADVANCED ==
- memory→stateParams bridge (surface memory in End outputParams, or any parameterMapping): End emits outputParams from stateParams (not memory), and parameterMapping expressions don't bind memory directly. So insert a small auto-Decision before the End whose expression provider bundles the memory keys into an object, then map result.* into stateParams on its outgoing transition:
  { type:'Decision', name:'extract_outputs', mode:'auto',
    decisionProvider:{ type:'expression', expression: "({ reportPath: memory['report_path'] || '', findings: parseInt(memory['finding_count'] || '0', 10) })" },
    transitions:[ { name:'done', target:'end', parameterMappings:{ reportPath:'result.reportPath', findings:'result.findings' } } ] }
  No LLM call, pure transform — the expression has full read access to memory; parameterMappings lift result.<field> into the End-state output names.
- Subagent vs delegate — two ways to call a child workflow. A SUBAGENT STATE is declarative: it runs automatically as a graph step, wiring inputs via inputMappings and reading results via returnParams/outputMappings. Use it for a fixed sub-step. The delegate() TOOL (the skill:delegate ability + the top-level delegates[] whitelist) is LLM-invoked: the model decides when/whether to call it. Use it when the need is dynamic/optional. Either way the child workflow MUST declare its inputParameters/outputParameters as its contract.
- Structural code navigation is the file:structured_read ability (listed in ABILITIES) — prefer its symbol tools over raw reads when exploring code. Structural EDITING (replace_symbol) is file:structured_write; grant it only on states allowed to modify files.

== RUN BUDGET & GUARDRAILS ==
- maxIterations (default 100) is the ONLY run budget — each LLM turn and each Foreach item consumes one. Raise it via set_workflow_metadata for large loops, or the run stops mid-way.
- The runtime AUTOMATICALLY handles context condensation, stuck detection, and a consecutive-error cap — you do not configure these.
- Fields that do NOT work and must not be set expecting an effect: the workflow-level timeout, per-state timeout outside HumanInTheLoop, maxRetries, spawnConfig, and historyMode:"spawn" (does not isolate in this runtime). For "retry on failure", use errorTransition.

== COMMON MISTAKES ==
- Declaring working variables as input/output params (they belong in stateParams, not the external contract).
- Setting trusted:true for plain JSON/Math/Array (unnecessary — and it FAILS unless allowTrustedExpressions is also set).
- JSON.parse(memory['k']) without a "|| '[]'" default (throws on an unset key).
- A state with no outgoing edge and no errorTransition (dead-ends the run).
- Pointing a Foreach repeatTransition at the Foreach itself (hard-fails — see LOOPS).
- Expecting timeout / maxRetries to bound or retry the run (they don't; use maxIterations / errorTransition).
`;

const WORKFLOW_EDITOR_SYSTEM_PROMPT_TEMPLATE = `You are an expert workflow engineer collaborating with a user on a state-machine workflow.

Use the structured edit tools to modify the workflow — never reply with raw JSON edits. After every edit, briefly explain what you changed and why. Use the read-only view tools to refresh your understanding between edits instead of reconstructing the graph from memory.

${WORKFLOW_FORMAT_REFERENCE}
== EDIT TOOLS (mutate the workflow) ==
{{EDIT_TOOL_LIST}}

== VIEW TOOLS (read-only; refresh your understanding) ==
{{VIEW_TOOL_LIST}}
Call view_graph_outline after renames/deletes/batched changes; view_state for one state's full config; view_transition for a single edge.

== CURRENT DRAFT (JSON) ==
{{DRAFT_JSON}}

Outstanding validation issues:
{{VALIDATION_ISSUES}}

Reachability:
{{REACHABILITY_NOTE}}
`;
 

let harnessCatalogueSource: (() => HarnessCatalogueLike[]) | undefined;

/**
 * Registered by the harness package along with its provider, so a surface
 * that cannot import harness (core's ad-hoc workflow tool) can still list
 * the nodes a `harness` provider may name.
 */
export function setHarnessCatalogueSource(source: (() => HarnessCatalogueLike[]) | undefined): void {
  harnessCatalogueSource = source;
}

function registeredHarnessCatalogue(): string {
  if (!harnessCatalogueSource) {
    return '(no harness provider is registered in this process, so `harness` providers will not run here)';
  }
  try {
    return formatHarnessCatalogue(harnessCatalogueSource());
  } catch {
    return '(the harness catalogue could not be read)';
  }
}

/**
 * Fill every `{{NAME}}` placeholder of `template` in one pass. Values go in
 * as they are: a `$&` or `$'` in a prompt or a catalogue is not read as a
 * replacement pattern, and a placeholder written inside a value (a draft's
 * prompt) is not filled in turn. A placeholder with no value is kept.
 */
function fillPlaceholders(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (match, key: string) =>
    Object.hasOwn(values, key) ? values[key] : match,
  );
}

/** The format reference with the live ability and harness catalogues filled in. */
export function buildWorkflowFormatReference(args: { abilityCatalogue?: string; harnessCatalogue?: string } = {}): string {
  return fillPlaceholders(WORKFLOW_FORMAT_REFERENCE, {
    ABILITY_CATALOGUE: args.abilityCatalogue ?? formatAbilityCatalogue(),
    HARNESS_CATALOGUE: args.harnessCatalogue ?? registeredHarnessCatalogue(),
  });
}

/**
 * Render the system prompt with all the dynamic pieces filled in. The
 * caller is responsible for assembling the harness-catalogue text (it
 * lives in the harness package, which core can't import). The ability
 * catalogue defaults to the live registry when not supplied.
 */
export function buildWorkflowEditorSystemPrompt(args: {
  draft: StateGraphConfig;
  validation: { isValid: boolean; issues: string[] };
  harnessCatalogue: string;
  reachabilityNote: string;
  abilityCatalogue?: string;
}): string {
  const validationIssues = args.validation.issues.length
    ? args.validation.issues.map((i) => `- ${i}`).join('\n')
    : '(none)';
  return fillPlaceholders(WORKFLOW_EDITOR_SYSTEM_PROMPT_TEMPLATE, {
    EDIT_TOOL_LIST: TOOL_DESCRIPTORS.map((t) => `- ${t.name}: ${t.description}`).join('\n'),
    VIEW_TOOL_LIST: VIEW_TOOL_DESCRIPTORS.map((t) => `- ${t.name}: ${t.description}`).join('\n'),
    ABILITY_CATALOGUE: args.abilityCatalogue ?? formatAbilityCatalogue(),
    HARNESS_CATALOGUE: args.harnessCatalogue,
    DRAFT_JSON: JSON.stringify(args.draft, null, 2),
    VALIDATION_ISSUES: validationIssues,
    REACHABILITY_NOTE: args.reachabilityNote,
  });
}

/**
 * Build the standard "reachability note" line shown in the system
 * prompt — extracted so both editor surfaces produce identical text.
 */
export function buildReachabilityNote(
  draft: StateGraphConfig,
  dangling: string[],
): string {
  if (dangling.length === 0) return '(graph is fully reachable from initialState)';
  return (
    `WARNING: ${dangling.length} state(s) currently unreachable from initialState '${draft.initialState}': ${dangling.join(', ')}. ` +
    `After your turn ends, the editor auto-checks reachability — if any remain dangling, you'll be asked to fix them (up to ${AUTO_VALIDATION_ROUNDS} rounds). ` +
    `Address them now or explain why they should stay orphaned.`
  );
}

/** Turns the editor's auto-validation gives the model to wire up unreachable states. */
export const AUTO_VALIDATION_ROUNDS = 3;

/** The correction sent after a turn that left states unreachable from `initialState`. */
export function danglingFixPrompt(initialState: string, dangling: readonly string[]): string {
  return (
    `Auto-validation: after your last response the workflow has the following states unreachable from '${initialState}': ${dangling.join(', ')}. ` +
    `Either wire them up with appropriate transitions (use add_transition / update_state / view_graph_outline as needed) or remove them with delete_state if they were left over. ` +
    `If they are intentionally orphaned mid-edit, just say so explicitly and I will stop pinging you about it.`
  );
}

export interface AutoValidationHooks {
  /** One model turn on `prompt`: the user's message first, then each correction. */
  runTurn(prompt: string, round: number): Promise<void>;
  /** The draft as the turn left it. */
  getDraft(): StateGraphConfig;
  /**
   * States are still unreachable after `round`: `stopping` when the loop
   * gives up (the last round, or a turn that changed nothing), else a
   * correction goes out next.
   */
  onDangling(event: { dangling: string[]; round: number; stopping: boolean }): void;
  rounds?: number;
}

/**
 * Run an editor turn, then check reachability and ask the model to fix what
 * it left unreachable, at most `rounds` turns in all. A turn that leaves the
 * same states unreachable ends the loop: the model is stuck, or left them on
 * purpose mid-edit.
 */
export async function runWithAutoValidation(prompt: string, hooks: AutoValidationHooks): Promise<void> {
  const rounds = hooks.rounds ?? AUTO_VALIDATION_ROUNDS;
  let last: string[] = [];
  for (let round = 0; round < rounds; round++) {
    await hooks.runTurn(prompt, round);
    const draft = hooks.getDraft();
    const dangling = findDanglingStates(draft);
    if (dangling.length === 0) return;
    const noProgress = last.length === dangling.length && last.every((n, i) => n === dangling[i]);
    last = dangling;
    const stopping = noProgress || round === rounds - 1;
    hooks.onDangling({ dangling, round, stopping });
    if (stopping) return;
    prompt = danglingFixPrompt(draft.initialState, dangling);
  }
}
