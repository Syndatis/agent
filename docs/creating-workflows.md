# Creating Workflows

This guide explains how to create new agentic workflows using the Syndatis Agent state machine JSON schema and the available harness tools.

## Workflow Structure

Workflows are defined in a JSON file that follows the `state-machine.schema.json`. A workflow consists of a sequence of **States** and **Transitions**.

### Core Properties

- `name`: Unique name for the workflow.
- `version`: Semver version of the workflow.
- `initialState`: The state where execution starts.
- `states`: An array of state definitions.
- `maxIterations`: Global limit on the number of steps (default: 50).
- `allowTrustedExpressions`: Set to `true` to allow full Node.js access in expressions (use with caution).

---

## State Types

There are six types of states available in the system:

### 1. SimpleTask
The most common state where an LLM performs a task using a set of allowed tools (abilities).
- `prompt`: Instructions for the LLM. Supports `${paramName}` substitution.
- `abilities`: List of tool categories (e.g., `file:read`, `shell:exec`).
- `transitions`: List of possible next states, visible to the LLM as tools.

### 2. Decision
Used for branching logic.
- `mode: "auto"`: Uses a `decisionProvider` to evaluate conditions automatically.
- `mode: "manual"`: The LLM chooses the next state based on the `decisionPrompt`.

### 3. Foreach
Iterates over a collection of items.
- `collectionProvider`: Provider that returns an array of items.
- `iteratorParam`: Name of the parameter representing the current item.
- `repeatTransition`: State to jump to for each item.
- `finishTransition`: State to jump to when iteration is complete.

### 4. HumanInTheLoop
Pauses execution for human input.
- `prompt`: Message shown to the user.
- `options`: Buttons or choices for the user, each mapping to a transition.

### 5. Operation
A specialized state where the LLM **must** call a specific transition tool with required parameters to proceed.
- `requiredTransition`: The name of the tool the LLM must call.
- `requiredParams`: Schema for the parameters the LLM must provide.

### 6. End
Terminal state that concludes the workflow.
- `successMessage`: Final message shown to the user.
- `outputParams`: List of parameters to return in the final result.

---

## Providers

Providers are used in `Decision` and `Foreach` states to fetch or calculate data.

- **rest**: Makes an HTTP request.
- **executable**: Runs a shell command.
  - `command`: Command to run.
  - `outputParser`: `json`, `lines`, or `text`.
  - `successTemplate` / `errorTemplate`: Optional JSON templates to wrap results.
- **expression**: Evaluates a JavaScript expression against the current state parameters.

---

## Harness Tools

The `@syndatis-agent/harness` package provides a set of pre-built tools that can be plugged into any workflow.

### `report_architecture`
Analyzes a directory to detect the project's language, build system, and key configuration files.
- **Parameters**: `directory` (optional)
- **Supported**: JavaScript/TypeScript, Python, C/C++, Java.

### `build`
Auto-builds a project by detecting the build system (npm, pnpm, bun, turbo, cmake, maven, etc.).
- **Parameters**: `command` (override), `directory`, `args`, `timeout`.

### `lint`
Auto-lints a project or file (supports eslint, ruff, checkstyle).
- **Parameters**: `target`, `command` (override), `format` (e.g., "json"), `directory`.

### `run_and_report`
Executes any shell command and returns a structured JSON result with `exitCode`, `stdout`, and `stderr`.
- **Parameters**: `command`, `args`, `directory`, `timeout`, `captureOutput`.

### `find_files`
Finds files using glob patterns with optional exclusion and regex content filtering.
- **Parameters**: `pattern`, `directory`, `excludePattern`, `contentExpression`, `maxResults`.

### `curl`
Performs HTTP requests (GET, POST, etc.) similar to the command-line tool.
- **Parameters**: `url`, `method`, `headers`, `body`, `timeout`.

---

## Best Practices

1. **Parameter Substitution**: Use `${paramName}` in prompts and commands to inject dynamic values from the state parameters.
2. **Robust Decisions**: In `Decision` states, prefer commands that output direct JSON (e.g., `echo '{"ready": true}'`) to avoid parsing issues with multiline error messages.
3. **Small Steps**: Break complex tasks into multiple states instead of one giant prompt to improve reliability and observability.
4. **History Management**: Use `historyMode: "spawn"` for subtasks that should have a clean context, and `retain` for iterative improvements within the same context.
