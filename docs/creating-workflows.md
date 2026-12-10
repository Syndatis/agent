# Creating Workflows

This guide explains how to write workflows against the Syndatis Agent state machine JSON schema, and which harness tools they can use.

## Workflow Structure

A workflow is a JSON file that follows `state-machine.schema.json`. It consists of **States** and **Transitions**.

### Core Properties

- `name`: Unique name for the workflow.
- `version`: Semver version of the workflow.
- `initialState`: The state where execution starts.
- `states`: An array of state definitions.
- `maxIterations`: Global limit on the number of steps (default: 100). A state's
  turn has no cap on tool rounds: the executor's loop guards end a turn whose
  calls keep returning what the turn has already seen. The state then gets one
  more turn to transition or report, and a second such stop in the same state
  ends the run.
- `allowTrustedExpressions`: Set to `true` to run expressions as JavaScript in the server process, with full Node.js access (use with caution). Without it, every expression runs in a sandboxed interpreter with no access to the host: conditions, expression providers, and `${...}` expressions in prompts, messages, parameter mappings and provider fields (executable, REST and harness) alike.

---

## State Types

There are eight state types:

### 1. SimpleTask
The most common state: the LLM performs a task with a set of allowed tools (abilities).
- `prompt`: Instructions for the LLM. Supports `${paramName}` substitution and `${...}` expressions.
- `abilities`: List of tool categories (e.g., `file:read`, `shell:exec`, `session:message`; `file:cwd` lets a state move the run to another folder with `fs_cwd`, see `docs/native-permissions.md`).
  `session:message` gives the state `session_send_message`, which writes to another
  session by id (see [cross-session-messaging.md](cross-session-messaging.md)).
- `transitions`: List of possible next states, visible to the LLM as tools.

### 2. Decision
Branches the workflow.
- `mode: "auto"`: Uses a `decisionProvider` to evaluate conditions automatically.
- `mode: "manual"`: The LLM chooses the next state based on the `decisionPrompt`.

### 3. Foreach
Iterates over a collection of items.
- `collectionProvider`: Provider that returns an array of items.
- `iteratorParam`: Name of the parameter representing the current item.
- `repeatTransition`: State to jump to for each item.
- `finishTransition`: State to jump to when the iteration is done.

### 4. HumanInTheLoop
Pauses execution for human input.
- `prompt`: Message shown to the user.
- `options`: Buttons or choices for the user, each mapping to a transition.

### 5. Operation
The LLM **must** call a specific transition tool with the required parameters to proceed.
- `requiredTransition`: The name of the tool the LLM must call.
- `requiredParams`: Schema for the parameters the LLM must provide.

### 6. Subagent
Runs another workflow as a child and continues when it finishes.
- `workflowId`: The workflow to launch.
- `inputMappings`: Child parameter name → expression evaluated against the parent's parameters.
- `returnParams` / `outputMappings`: Which child parameters to copy back, and under which names.
- `targetState`: State to go to when the child succeeds.

### 7. ParallelSubagents
Runs several agents at once and continues when all of them finish.
- `agents`: The agents to run concurrently.
- `targetState`: State to go to once all agents complete.
- `maxChildIterations`: Per-child iteration cap (default 30).

### 8. End
The state that ends the workflow.
- `successMessage`: Final message shown to the user.
- `outputParams`: List of parameters to return in the final result.

---

## Providers

`Decision` and `Foreach` states get or compute data through providers.

- **rest**: Makes an HTTP request. `${...}` in the URL, headers and body is evaluated in the sandbox; each value inside the URL is URL-encoded, except one that starts it (a base address).
- **executable**: Runs a command.
  - `command`: Command to run. A `${...}` (dotted access such as `${file.path}` included) or `$memory("key")` value in it reaches the shell as a variable, never as shell syntax, so a value holding `;` or `$(...)` stays text.
  - `args`: Arguments, each passed as one literal argument.
  - `outputParser`: `json`, `lines`, or `text`.
  - `successTemplate` / `errorTemplate`: Optional JSON templates to wrap results.
- **expression**: Evaluates a JavaScript expression against the current state parameters, in the same sandbox as every other expression (see `allowTrustedExpressions` above).
- **harness**: Calls a harness tool by name (`tool`, `args`); see below.

---

## Harness Tools

The `@syndatis-agent/harness` package provides ready-made tools that any workflow can call through a `harness` provider. Paths are absolute or relative to the run's working directory, and `directory` defaults to it.

### `report_architecture`
Detects a directory's project language, build system and key configuration files.
- **Parameters**: `directory` (optional)
- **Supported**: JavaScript/TypeScript, Python, C/C++, Java.

### `build`
Builds a project with the build system it detects (npm, pnpm, bun, turbo, cmake, maven, etc.).
- **Parameters**: `command` (override), `directory`, `args`, `timeout`.

### `lint`
Lints a project or file (eslint, ruff, checkstyle).
- **Parameters**: `target`, `command` (override), `format` (e.g., "json"), `directory`.

### `run_and_report`
Runs a shell command and returns a JSON result with `exitCode`, `stdout`, and `stderr`.
- **Parameters**: `command`, `args`, `directory`, `timeout`, `captureOutput`.

### `find_files`
Finds files by glob pattern, with optional exclusion and regex content filtering (at most 100 matches per file).
- **Parameters**: `pattern`, `directory`, `excludePattern`, `contentExpression`, `maxResults`.

### `curl`
Sends HTTP requests (GET, POST, etc.), like the command-line tool.
- **Parameters**: `url`, `method`, `headers`, `body`, `timeout`.

### `record_ids` / `record_entry`
Merge ids into a set, or one key→value entry into an object, in a JSON file, atomically, so the model reports one item per turn instead of rewriting a growing file.

---

## Best Practices

1. **Parameter Substitution**: Use `${paramName}` in prompts and commands to insert values from the state parameters. In a harness tool's `command` (`run_and_report`, `build`, `lint`) the value is inserted unquoted and becomes shell syntax: pass values that may hold untrusted text in `args` (or lint's `target`), which reach the command as literal arguments.
2. **Memory**: `memory_set` with `substitute: true` resolves only plain placeholders (`$memory("key")`, `${name}`, `${name || 'fallback'}`) at write time; any other `${...}` is stored as written, never evaluated.
3. **Reliable Decisions**: In `Decision` states, prefer commands that print plain JSON (e.g., `echo '{"ready": true}'`), so a multi-line error message cannot break the parsing.
4. **Small Steps**: Split a complex task over several states instead of one long prompt; each step is then easier to follow and more likely to work.
5. **History Management**: Use `historyMode: "clear"` (or a `Subagent` state) for a subtask that needs a clean context, and `retain` for iterative work in the same context. `spawn` is still accepted for older definitions but behaves as `retain`.
