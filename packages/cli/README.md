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
| `session` | Run a chat or a workflow **on the server** and render it in the terminal. A chat opens an interactive prompt with slash commands (below). |
| `session attach <id>` | Open an existing session: its transcript (outline), then the prompt. `show`, `status`, `list [-w]`, `delete`, `rename`, `title`, `cwd`, `goal`, `compact`, `connection`, `model`, `effort`, `interrupt`, `resume`, `event` act on one session from a script. |
| `iterate <workflow>` | Run an iterative workflow (e.g. `coding-council`) as a chat-style REPL. |
| `list` / `ls` | List the workflows available to `run`. |
| `chat [prompt]` | Chat with Claude Code, OpenCode or a core agent in this process; one-shot with `--oneshot`. |
| `edit [workflow]` | Edit a workflow through an LLM chat (TUI), or start a new draft. |
| `dashboard` | Running, paused and waiting tasks across projects; `pause`, `resume [-n note]`, `status` (a model's report), `chat` (the dashboard's coordinator). |
| `todo <session>` | A session's TODO list, or its task's or project's (`--scope`); notes folded unless `--notes`; `--watch` follows it. |
| `deliverables [session\|recent]` | Files runs published, with their links. |
| `artifacts` | Folders runs keep up to date: `list`, `files <id>`, `delete <id>`. |
| `disk` | Disk space: status, `check`, `config`, `cleanup [device]`. |
| `connections` | List, add, edit, test, duplicate, show or delete LLM connections (local files); `activate` / `deactivate`; through the server: `default`, `default-native`, `status` and `login` (Claude Code / Codex sign-in). |
| `personas` | List, add, edit, duplicate, show or delete personas. |
| `mcp` | MCP servers through the server: `list`, `show`, `add`, `edit`, `duplicate`, `delete`, `test`. |
| `projects` | Projects and tasks: `list`, `add [--directory]`, `task add`, `archive`, `unarchive`, `dir` (default directory), `delete`. |
| `server` | The server: `status`, `restart`, `queue` (who holds the GPU). |

Every command that talks to the server takes `--server <url>` (default
`$SYNDATIS_SERVER_URL`, else `http://127.0.0.1:4040`) and `--api-key <key>`
(default `$SYNDATIS_API_KEY`).

### The interactive session

`session` (a chat), `session attach <id>` and `dashboard chat` open a prompt.
Type to send a message; `/help` lists the commands:

- `/status`, `/todo [task|project] [--notes] [--all]`, `/deliverables`, `/artifacts`, `/output`
- `/goal [text | pause | resume | off | done | abort]`
- `/compact`, `/connection [id|name [note]]`, `/model [id|default [effort]]`, `/effort [effort|default]`
- `/attach <file…>` (images and audio for the next message), `/cwd [dir]`, `/title [text]`
- `/interrupt`, `/resume` (a workflow), `/expand <n>` (a folded subagent run), `/full <seq>` (a cut tool result)
- `/reasoning`, `/verbose`, `/quit`

While a turn runs, Ctrl-C interrupts it and a second Ctrl-C stops waiting. When
the session starts a turn on its own (a goal reminder, another client) the
prompt steps aside and comes back with what you had typed. Leaving never stops
the session. Lines piped to stdin are read as typed, so
`echo "/todo --notes" | syndatis-cli session attach <id> --no-history` works in
a script.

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
syndatis-cli session --persona <id> [--message <text>] [--attach <file>...] [--project <id|name>] [--task <id|name>]
syndatis-cli session --workflow <id> [--param name=value ...] [--headless]
syndatis-cli session attach <id> [--no-history] [--full]
```

`--project` / `--task` say which body of work the session is filed under;
`--project-folder` is the directory it works in, which is a different thing.
`--headless` never prompts: a chat sends `--message` and leaves when the turn
settles.

## Layout

- `src/index.ts`: the program (commander), one `addCommand` per command
- `src/commands/`: one file per command
- `src/lib/`: the workflow runner, the server client, the session REPL
  (`session-repl.ts`) and the actions its slash commands share with the
  `session` subcommands (`session-actions.ts`), text views (`todo-view.ts`,
  `views.ts`), the Claude Code and OpenCode runners behind `chat`, and
  terminal rendering
- `test/unit/`: `pnpm test:unit`
