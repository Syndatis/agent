# @syndatis-agent/cli

Terminal client for running and observing workflows in the Syndatis Agent system.

## Installation

This package is part of the Syndatis Agent monorepo. Install all dependencies:

```bash
pnpm install
```

## Usage

### Building the CLI

```bash
cd packages/cli
pnpm build
```

### Running the CLI

After building, you can run the CLI using:

```bash
node packages/cli/dist/index.js
```

Or create an alias:

```bash
alias syndatis-cli='node /home/dev/syndatis-agent/packages/cli/dist/index.js'
```

### Available Commands

#### List Workflows

List all available workflows:

```bash
syndatis-cli list
```

#### Run a Workflow

Run a specific workflow:

```bash
syndatis-cli run <workflow-name>
```

Options:
- `-p, --project-folder <path>`: Specify project folder path
- `-o, --observe`: Enable observe mode to watch workflow execution
- `-v, --verbose`: Enable verbose output
- `-q, --quiet`: Suppress non-error output

### Example

Run the Python programming workflow:

```bash
syndatis-cli run python-programming-workflow --project-folder ./my-python-project
```

## Workflows

Workflows are JSON files that define a state machine for automating development tasks. Workflows are stored in the `workflows/` directory at the root of the monorepo.

### Python Programming Workflow

The Python programming workflow (`python-programming-workflow.json`) implements a design-driven development process:

1. **Design**: Create a detailed design document
2. **Skeleton**: Set up the project structure
3. **Iterative Improvement**: Improve code, test, and reflect
4. **Summary**: Create a final summary

This workflow uses the harness tools for architecture detection, building, testing, and file operations.

## Architecture

The CLI consists of:

- `commands/`: CLI command implementations
  - `run.ts`: Run workflow command
  - `list.ts`: List workflows command
- `lib/`: Core functionality
  - `workflow-runner.ts`: Workflow execution engine
- `types/`: Type definitions

## Development

To contribute to the CLI:

1. Make changes to the source files
2. Build the package: `pnpm build`
3. Test your changes

## Future Enhancements

- Support for configuring LLM executor
- Real-time workflow visualization
- Interactive mode for human-in-the-loop workflows
- Workflow parameter prompts
- Workflow history and replay
- Custom workflow support
