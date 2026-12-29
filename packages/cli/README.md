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

`syndatis-cli` with no arguments prints the help. Every command documents its
own flags: `syndatis-cli <command> --help` is the reference; this file only
gives an overview.

## Commands

| Command | What it does |
| --- | --- |
| `run <workflow>` | Run a workflow in this process. |
| `session` | Run a chat or a workflow **on the server** and render it in the terminal. A chat opens an interactive prompt with slash commands (below). |
| `session attach <id>` | Open an existing session: its transcript (outline), then the prompt. `show`, `status`, `list [-w]`, `delete`, `rename`, `title`, `cwd`, `goal`, `compact`, `connection`, `model`, `effort`, `interrupt`, `resume`, `event` act on one session from a script. |
| `iterate <workflow>` | Run an iterative workflow (e.g. `coding-council`) as a chat-style REPL. |
| `list` / `ls` | List the workflows available to `run`. |
| `chat [prompt]` | Chat with Claude Code, OpenCode or a core agent in this process; one-shot with `--oneshot`. Claude Code may run only `Read`, `Glob` and `Grep` unless `--allowed-tools` names more (`Bash`, `Edit`, …). |
| `edit [workflow]` | Edit a workflow through an LLM chat (TUI), or start a new draft. |
| `dashboard` | Running, paused and waiting tasks across projects; `pause`, `resume [-n note]`, `status` (a model's report), `chat` (the dashboard's coordinator). |
| `todo <session>` | A session's TODO list, or its task's or project's (`--scope`); notes folded unless `--notes`; `--watch` follows it. |
| `deliverables [session\|recent]` | Files runs published, with their links. |
| `artifacts` | Folders runs keep up to date: `list`, `files <id>`, `delete <id>`. |
| `disk` | Disk space: status, `check`, `config`, `cleanup [device]`. |
| `connections` | List, add, edit, test, duplicate, show, delete, `activate` / `deactivate`, `export` / `import`; `default`, `default-native`; `status` (any coding-agent connection) and `login` (Claude Code / Codex sign-in). |
| `personas` | List, add, edit, duplicate, show, delete, `export` / `import`. |
| `mcp` | MCP servers through the server: `list`, `show`, `add`, `edit`, `duplicate`, `delete`, `test`. |
| `projects` | Projects and tasks: `list`, `add [--directory]`, `task add`, `archive`, `unarchive`, `dir` (default directory), `delete`. |
| `server` | The server: `status`, `restart`, `queue` (who holds the GPU). |

### Which server

`connections` and `personas` go through the server too, as the desktop does:
nothing in the CLI writes `~/.synagent/connections` or `~/.synagent/personas`
any more (`run`, `iterate`, `chat` and `edit` still run in this process).

Every server command finds its server the same way (`src/lib/server-discovery.ts`):

1. `--server <url>` or `$SYNDATIS_SERVER_URL`, used as given (never started);
2. `~/.synagent/server.runtime.json`, which only the server manager writes,
   trusted once its URL answers `/api/health` with the pid it names. When
   nothing answers there but the manager that wrote the file is still running,
   the manager is restarting its server, and the CLI waits for it rather than
   starting a second one;
3. `http://127.0.0.1:4040`;
4. nothing answers: the CLI starts one and waits for it (up to 90 s), saying
   so on stderr. It launches the server manager when that is built and set to
   start its server on launch (`startOnLaunch`), with a display for its tray;
   otherwise `node packages/server/dist/src/server/main.js`, run from
   `packages/server` (so it reads `packages/server/.env`, as the tray's server
   does), detached, with `SYNDATIS_RESTART_METHOD=reexec`, logging to
   `~/.synagent/logs/cli-server.log`. Without a build it says to run
   `pnpm build`. `--no-start` (or `SYNDATIS_CLI_NO_START=1`) turns this off.

The key, first that applies: `--api-key` (`--server-api-key` on
`connections add`, whose `--api-key` is the connection's own) or
`$SYNDATIS_API_KEY`; the server manager's token from its runtime file; the
token of a server the CLI started; `SYNDATIS_API_KEY` in `~/.synagent/.env`.
A server the CLI starts gets a fresh `SIDECAR_AUTH_TOKEN` and `SESSION_SECRET`;
the CLI keeps the token in `~/.synagent/cli-server.json` (0600) and sends it
only to a server that answers health with the same boot id, or that names
that boot as the one it replaced (`previousBootId`). The CLI never stops a
server; `server restart` asks the server to restart itself and moves the
claim to the new boot once it accepts the token.

### The interactive session

`session` (a chat), `session attach <id>` and `dashboard chat` open a prompt.
Type to send a message; `/help` lists the commands:

- `/status`, `/todo [task|project] [--notes] [--all]`, `/deliverables`, `/artifacts`, `/output`
- `/goal [text | pause | resume | off | done | abort]`
- `/compact`, `/connection [id|name [note]]`, `/model [id|default [effort]]`, `/effort [effort|default]`
- `/attach <file…>` (images and audio for the next message), `/cwd [dir]`, `/title [text]`
- `/interrupt`, `/resume` (a workflow), `/expand <n>` (a folded subagent run), `/full <seq>` (a cut tool result)
- `/reasoning`, `/verbose`, `/quit`

Answer the session's questions by number; one that takes several options takes
a list (`1,3` or `1 3`).

While a turn runs, Ctrl-C interrupts it and a second Ctrl-C stops waiting. When
the session starts a turn on its own (a goal reminder, another client) the
prompt steps aside and comes back with what you had typed. Leaving never stops
the session. The CLI reads lines piped to stdin as typed, so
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

`<workflow>` is a registry id (`~/.synagent/workflows/<id>.json`, installed
from `packages/core/workflows/` by `packages/core/scripts/install.js`) or a
path, resolved against `./workflows` in the current directory. A run starts
only the MCP servers whose abilities the workflow uses. A workflow read from a
file keeps its memory under its `id`, or its file name, as the server does.

### `session`

```bash
syndatis-cli session --persona <id> [--message <text>] [--attach <file>...] [--project <id|name>] [--task <id|name>]
syndatis-cli session --workflow <id> [--param name=value ...] [--headless]
syndatis-cli session attach <id> [--no-history] [--full]
```

`--project` / `--task` say which body of work the session is filed under;
`--project-folder` is the directory it works in, which is a different thing.
`--headless` never prompts: a chat sends `--message` and leaves when the turn
settles. A persona chat sends only the persona's id (`-c` still picks the
connection), and the server fills in the persona's prompt, tools, MCP servers
and workflows. The session stream reconnects on its own, waiting up to 15 s
between attempts.

### Editing connections and personas

`connections add` and `personas add` send no id: the server makes one from the
name. For LM Studio, Ollama, OpenRouter, Chutes or a server of your own,
`connections add` takes the provider `openai-compatible` and then asks which
server: a preset fills in its address, or you type the base URL. `connections edit` and `personas edit` show the current values as
defaults; clear one with Backspace to remove the field on the server (a base
URL or model; a description or connection). `connections add --fallback <id>` and
the last question of `connections edit` choose the connection that answers
while this one cannot. The CLI never shows the saved API
key: an empty answer keeps it.

## Layout

- `src/index.ts`: the program (commander), one `addCommand` per command
- `src/commands/`: one file per command
- `src/lib/`: the workflow runner, the server client, the session REPL
  (`session-repl.ts`) and the actions its slash commands share with the
  `session` subcommands (`session-actions.ts`), text views (`todo-view.ts`,
  `views.ts`), the Claude Code and OpenCode runners behind `chat`, and
  terminal rendering
- `test/unit/`: `pnpm test:unit`
