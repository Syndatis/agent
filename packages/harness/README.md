# @syndatis-agent/harness

Parametrizable development tools that workflows call as service nodes.

## Overview

The harness package provides common development tools for `@syndatis-agent/core` workflows. Each tool detects the project structure, build system and language on its own.

Harness tools are **not** LLM tools: do not add them to an executor's tool list. A workflow names one in a `harness` provider (see [Usage](#usage)), and the model never calls it. The model's own tools come from MCP servers and native plugins, chosen by the state's `abilities`.

Every `directory` and file argument is resolved against the working directory of the run that calls the tool. A tool called without `directory` works in that directory, on the run's project rather than on the server's own checkout.

## Tools

### `report_architecture`

Detects a directory's project language, build system and key configuration files.

**Parameters:**
- `directory` (optional, string): Path to the directory to analyze, absolute or relative to the run's working directory. Defaults to the working directory.

**Returns:**
```json
{
  "isProject": true,
  "language": "typescript",
  "buildSystem": "npm",
  "configFiles": ["package.json", "tsconfig.json"],
  "details": {
    "projectName": "my-project",
    "scripts": ["build", "test", "lint"]
  }
}
```

**Supported Languages:**
- JavaScript
- TypeScript
- Python
- C/C++
- Java

**Supported Build Systems:**
- JavaScript/TypeScript: `npm`, `pnpm`, `bun`, `turbo`
- Python: `uv`
- C/C++: `cmake`, `ninja`, `make`, `vcproj`
- Java: `ant`, `maven`, `gradle`

### `build`

Runs the build command for the detected build system, or an explicit one.

**Parameters:**
- `command` (optional, string): Explicit build command to run instead of auto-detection, through `/bin/sh`.
- `directory` (optional, string): Directory containing the project to build, absolute or relative to the run's working directory. Defaults to the working directory.
- `args` (optional, array): Additional arguments to pass to the build command, each as one literal argument.
- `timeout` (optional, number): Build timeout in milliseconds. Defaults to 120000 (2 minutes).

**Returns:**
```json
{
  "success": true,
  "exitCode": 0,
  "stdout": "Build output...",
  "stderr": ""
}
```

### `lint`

Lints a project, directory or file, picking the lint command from the detected language and build system.

**Parameters:**
- `target` (optional, string): File or directory to lint, passed to the lint command as one literal argument. Without it, the lint command runs with no target argument.
- `command` (optional, string): Explicit lint command to run instead of auto-detection, through `/bin/sh`.
- `format` (optional, string): Output format to request from the linter (e.g., "json", "text", "checkstyle"): letters, digits, `-` and `_` only. Not all linters support it. JSON output from ESLint and ruff is parsed into `errors` and `warnings`.
- `directory` (optional, string): Working directory for the lint command, absolute or relative to the run's working directory. Defaults to the working directory.
- `timeout` (optional, number): Lint timeout in milliseconds. Defaults to 60000 (1 minute).

**Returns:**
```json
{
  "success": false,
  "exitCode": 1,
  "errors": [
    {
      "file": "src/example.ts",
      "line": 10,
      "column": 5,
      "message": "Missing semicolon",
      "code": "semi"
    }
  ],
  "warnings": [],
  "rawOutput": "..."
}
```

### `find_files`

Finds files matching a pattern with optional exclusion and content filtering.

**Parameters:**
- `pattern` (required, string): Glob pattern to match files (e.g., `*.ts`, `src/**/*.js`, `**/*.json`).
- `directory` (optional, string): Directory to search, absolute or relative to the run's working directory. Defaults to the working directory.
- `excludePattern` (optional, string): Glob pattern to exclude from results (e.g., `node_modules/**`, `**/*.test.ts`).
- `contentExpression` (optional, string): Regular expression to match file contents. Only files with a match are returned, each with at most 100 matches. The expression runs with a time budget: one that takes too long fails the search.
- `maxResults` (optional, number): Maximum number of files to return. Defaults to 100.

**Returns:**
```json
{
  "files": [
    {
      "path": "src/index.ts",
      "absolutePath": "/path/to/project/src/index.ts",
      "size": 1024,
      "lastModified": "2024-01-15T10:30:00.000Z",
      "contentMatches": ["TODO", "FIXME"]
    }
  ],
  "count": 1,
  "searchDirectory": "/path/to/project"
}
```

When more files match than `maxResults`, the result also carries `"truncated": true`. An invalid expression, or one that runs out of time, returns an empty `files` list with an `error` message.

### `run_and_report`

Runs a shell command and reports its exit code, stdout and stderr.

**Parameters:**
- `command` (required, string): Command to execute through `/bin/sh` (e.g., `npm test`, `python script.py`, `ls -la`).
- `args` (optional, array): Arguments to pass to the command, each as one literal argument (no shell expansion).
- `directory` (optional, string): Working directory for the command, absolute or relative to the run's working directory. Defaults to the working directory.
- `timeout` (optional, number): Timeout in milliseconds. Defaults to 30000 (30 seconds).
- `captureOutput` (optional, boolean): Whether to capture stdout and stderr. Defaults to true.

**Returns:**
```json
{
  "success": true,
  "exitCode": 0,
  "stdout": "Test output...",
  "stderr": "",
  "command": "npm",
  "args": ["test"]
}
```

### `curl`

Sends an HTTP request, like the curl command.

**Parameters:**
- `url` (required, string): URL to send request to.
- `method` (optional, string): HTTP method (GET, POST, PUT, DELETE, PATCH). Defaults to GET.
- `headers` (optional, object): Object containing request headers.
- `body` (optional, string): Request body as string. Can be JSON string for POST/PUT requests.
- `timeout` (optional, number): Request timeout in milliseconds. Defaults to 10000 (10 seconds).

**Returns:**
```json
{
  "success": true,
  "statusCode": 200,
  "headers": {
    "content-type": "application/json",
    "content-length": "123"
  },
  "body": "{\"response\": \"data\"}",
  "url": "https://api.example.com/data",
  "method": "GET"
}
```

### `record_ids`

Keeps named, de-duplicated sets of string ids in a JSON file (`{ "<key>": ["id", ...] }`), so the model only reports ids and the bookkeeping stays deterministic. Writes are atomic (a temporary file and a rename), and calls on one file run one at a time.

**Parameters:**
- `file` (required, string): Path of the JSON store, absolute or relative to the run's working directory. `op=add` creates it.
- `op` (optional, string): `add` (default) merges `ids` into the set at `key`; `get` reads one set with its verification marks; `llm_verify` records the model's claim that a set is finished; `complete` records the human's confirmation (re-runs skip the set); `reject` records a negative human verification; `flatten` returns the de-duplicated union of every set.
- `key` (optional, string): The set to work on. Required for every op except `flatten`.
- `ids` (optional, string or array): The batch to merge for `op=add`: a JSON array, or a whitespace- or comma-separated list.
- `pattern` (optional, string): A regex; reported ids that do not match are dropped and counted as invalid.
- `excludeFile` (optional, string): For `op=flatten`, a JSON object file whose keys are left out of the union (reported as `excluded`).

### `record_entry`

Merges one key → value entry into a JSON object file (`{ "<key>": <value>, ... }`), atomically, so the model never rewrites the whole file. Calls on one file run one at a time.

**Parameters:**
- `file` (required, string): Path of the JSON object store, absolute or relative to the run's working directory. `op=set` creates it.
- `op` (optional, string): `set` (default) writes `file[key] = value`; `get` reads `file[key]`; `count` returns the number of keys.
- `key` (optional, string): The entry to work on. Required for `set` and `get`.
- `value` (optional): For `op=set`, the value: a JSON object or array, a JSON string, or a plain string. JSON-looking strings are parsed and stored as structure; other strings are stored as given.

## Usage

### In a workflow

Register the provider once at startup (the server and the CLI do this):

```typescript
import { registerHarnessProvider } from '@syndatis-agent/harness';

registerHarnessProvider();
```

A workflow then names a harness tool wherever it takes a provider, such as a Foreach state's `collectionProvider` or a Decision state's `decisionProvider`:

```json
{
  "name": "list_sources",
  "type": "Foreach",
  "collectionProvider": {
    "type": "harness",
    "tool": "find_files",
    "args": { "pattern": "src/**/*.ts", "directory": "${projectFolder}" }
  },
  "iteratorParam": "source",
  "repeatTransition": "review_source",
  "finishTransition": "done"
}
```

`${...}` expressions in `args` (a parameter such as `${paramName}`, or dotted access such as `${current_month.file}`) are evaluated in the workflow's expression sandbox against the state parameters, and `$memory("key")` reads workflow memory, in strings, arrays and nested objects alike. Substitution does not quote: a `${param}` inside `command` (`run_and_report`, `build`, `lint`) becomes shell syntax. Pass values that may hold untrusted text in `args` (or lint's `target`), which reach the command as separate literal arguments.

Each call goes through the permission gate of the session that runs the workflow, as a native tool call would, and runs in the provider context's working directory. `getHarnessCatalogue()` lists the tools and their parameters for the workflow editor's documentation.

### Individual tools

The tool objects can be created on their own, for example to call one from code:

```typescript
import {
  createReportArchitectureTool,
  createBuildTool,
  createLintTool
} from '@syndatis-agent/harness/tools';

const reportTool = createReportArchitectureTool();
const output = await reportTool.executor({ directory: '/path/to/project' }); // a JSON string
```

## Helper Functions

The package also exports helper functions that can be used independently:

### Architecture Detection

```typescript
import { 
  detectArchitecture,
  getBuildCommand,
  getLintCommand 
} from '@syndatis-agent/harness/lib/architecture-detector';

// Detect project architecture
const report = detectArchitecture('/path/to/project');

// Get recommended build command
const buildCmd = getBuildCommand('npm'); // "npm run build"

// Get recommended lint command
const lintCmd = getLintCommand('typescript', 'npm'); // "npm run lint"
```

### File Utilities

```typescript
import {
  findFiles,
  readFileSafe
} from '@syndatis-agent/harness/lib/file-utils';

// Find files
const result = await findFiles({
  pattern: '**/*.ts',
  directory: '/path/to/project',
  excludePattern: '**/*.test.ts',
  contentExpression: 'TODO',
  maxResults: 50,
});

// Read file safely
const content = readFileSafe('/path/to/file.txt');

```

### Shell Utilities

```typescript
import {
  runCommand
} from '@syndatis-agent/harness/lib/shell-utils';

// Run a command
const result = await runCommand({
  command: 'npm',
  args: ['run', 'build'],
  directory: '/path/to/project',
  timeout: 120000,
});
```

## Installation

```bash
pnpm install
```

## Building

```bash
pnpm build
```

## Testing

```bash
# Run the unit tests once
pnpm test:unit

# Run all tests (vitest)
pnpm test

# Run tests in watch mode
pnpm test:watch

# Run tests with UI
pnpm test:ui
```

## License

MIT

## Contributing

This package is part of the Syndatis Agent monorepo; follow the monorepo's contribution guidelines.
