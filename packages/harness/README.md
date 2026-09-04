# @syndatis-agent/harness

A set of parametrizable tools for development workflows that can be plugged into the state machine system.

## Overview

The harness package provides common development tools that can be used with the `@syndatis-agent/core` state machine workflows. Each tool is designed to work autonomously with automatic detection of project structure, build systems, and languages.

## Tools

### `report_architecture`

Analyzes a directory to detect project language, build system, and key configuration files.

**Parameters:**
- `directory` (optional, string): Path to directory to analyze. Defaults to current directory.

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
- JavaScript/TypeScript: `npm`, `pnpm`, `bun`
- Python: `turbo`, `uv`
- C/C++: `cmake`, `ninja`, `make`, `vcproj`
- Java: `ant`, `maven`, `gradle`

### `build`

Executes build commands with auto-detection of build system.

**Parameters:**
- `command` (optional, string): Explicit build command to run instead of auto-detection
- `directory` (optional, string): Directory containing the project to build. Defaults to current directory.
- `args` (optional, array): Additional arguments to pass to the build command.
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

Lints a project, directory, or file with auto-detection of language and build system.

**Parameters:**
- `target` (optional, string): File or directory to lint. Defaults to current directory.
- `command` (optional, string): Explicit lint command to run instead of auto-detection.
- `format` (optional, string): Output format to request from linter (e.g., "json", "text", "checkstyle").
- `directory` (optional, string): Working directory for running lint command.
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
- `directory` (optional, string): Directory to search. Defaults to current directory.
- `excludePattern` (optional, string): Glob pattern to exclude from results (e.g., `node_modules/**`, `**/*.test.ts`).
- `contentExpression` (optional, string): Regular expression to match file contents.
- `maxResults` (optional, number): Maximum number of results to return. Defaults to 100.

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

### `run_and_report`

Executes any shell command and reports detailed results.

**Parameters:**
- `command` (required, string): Command to execute (e.g., `npm test`, `python script.py`, `ls -la`).
- `args` (optional, array): Array of arguments to pass to the command.
- `directory` (optional, string): Working directory for the command. Defaults to current directory.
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

Performs HTTP requests similar to the curl command.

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

## Usage

### Basic Usage

```typescript
import { getAllTools } from '@syndatis-agent/harness';
import { LLMExecutor } from '@syndatis-agent/core';

// Get all harness tools
const harnessTools = getAllTools();

// Add to LLM executor
const executor = new LLMExecutor();
executor.addTools(harnessTools);

// Use with state machine workflow
const factory = new StateBasedAgentFactory();
const agent = factory.createAgent(workflowConfig, {
  executor,
  tools: harnessTools,
});
```

### Using Individual Tools

```typescript
import { 
  createReportArchitectureTool,
  createBuildTool,
  createLintTool 
} from '@syndatis-agent/harness/tools';

// Get individual tools
const reportTool = createReportArchitectureTool();
const buildTool = createBuildTool();
const lintTool = createLintTool();

executor.addTools([reportTool, buildTool, lintTool]);
```

### Using with State Machine Configuration

```json
{
  "name": "MyWorkflow",
  "version": "1.0.0",
  "initialState": "analyze",
  "states": [
    {
      "type": "SimpleTask",
      "name": "analyze",
      "description": "Analyze project architecture",
      "prompt": "Analyze the current project and report its architecture",
      "abilities": ["file:read"],
      "transitions": [
        { "name": "build", "target": "build_project", "llmVisible": true }
      ]
    },
    {
      "type": "SimpleTask",
      "name": "build_project",
      "description": "Build the project",
      "prompt": "Build the project using the detected build system",
      "abilities": ["shell:exec"],
      "transitions": [
        { "name": "lint", "target": "lint_project", "llmVisible": true }
      ]
    },
    {
      "type": "SimpleTask",
      "name": "lint_project",
      "description": "Lint the project",
      "prompt": "Check the project for linting errors",
      "abilities": ["shell:exec"],
      "transitions": [
        { "name": "finish", "target": "end", "llmVisible": true }
      ]
    }
  ]
}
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
# Run all tests
pnpm test

# Run tests in watch mode
pnpm test:watch

# Run tests with UI
pnpm test:ui
```

## License

MIT

## Contributing

This package is part of the Syndatis Agent monorepo. Contributions should follow the monorepo's contribution guidelines.
