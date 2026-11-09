# @syndatis-agent/cli

Terminal client for running and observing workflows, and for chatting with
agents, either in-process or against a running `@syndatis-agent/server`.

## Building and running

```bash
pnpm install            # at the monorepo root
cd packages/cli
pnpm build              # tsc → dist/
node dist/index.js --help
```

An alias saves typing (adjust the path to your checkout):

```bash
alias syndatis-cli='node /path/to/syndatis-agent/packages/cli/dist/index.js'
```

`syndatis-cli` with no arguments starts an interactive Claude Code REPL. Every
command documents its own flags: `syndatis-cli <command> --help` is the
reference; this file only gives an overview.

## Commands

| Command | What it does |
| --- | --- |
| `run <workflow>` | Run a workflow in this process. |
| `session` | Run a chat or a workflow **on the server** and render it in the terminal (`session list` lists recent sessions by project and task). |
| `iterate <workflow>` | Run an iterative workflow (e.g. `coding-council`) as a chat-style REPL. |
| `list` / `ls` | List the workflows available to `run`. |
| `chat [prompt]` | Chat with Claude Code, OpenCode or a core agent; one-shot with `--oneshot`. |
| `edit [workflow]` | Edit a workflow through an LLM chat (TUI), or start a new draft. |
| `connections` | List, add, edit, test, duplicate, show or delete LLM connections. |
| `personas` | List, add, edit, duplicate, show or delete personas. |
| `projects` | Manage the projects and tasks sessions and knowledge are filed under. |

### `run`

```bash
syndatis-cli run <workflow> [options]
```

- `-p, --project-folder <path>`: the project the workflow works on
- `-t, --task-description <description>`: the task, for workflows that take one
- `-c, --connection-id <id>`: the connection to use (prompted for otherwise)
- `--workflow-parameters <json>`: workflow parameters as a JSON object
- `-v, --verbose` (with `--hide-reasoning` to leave out streamed reasoning), `-q, --quiet`
- `--log-file [path]`: append the run's transcript as JSON Lines; without a
  path, to `~/.synagent/logs/<workflow>-<timestamp>/transcript.jsonl`

`<workflow>` is a registry id (`~/.synagent/workflows/<id>.json`, provisioned
from `packages/core/workflows/` by `packages/core/scripts/install.js`) or a
path, resolved against `./workflows` in the current directory.

### `session`

```bash
syndatis-cli session --persona <id> [--message <text>] [--project <id|name>] [--task <id|name>]
syndatis-cli session --workflow <id> [--param name=value ...] [--headless]
```

It talks to `--server <url>` (default `$SYNDATIS_SERVER_URL`, else
`http://127.0.0.1:4040`) with `--api-key <key>` (default `$SYNDATIS_API_KEY`).
`--project` / `--task` say which body of work the session is filed under;
`--project-folder` is the directory it works in, which is a different thing.

## Layout

- `src/index.ts`: the program (commander), one `addCommand` per command
- `src/commands/`: one file per command
- `src/lib/`: the workflow runner, the server client, the Claude Code and
  OpenCode runners behind `chat`, and terminal rendering
- `test/unit/`: `pnpm test:unit`
