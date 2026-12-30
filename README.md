# Syndatis Agent

Syndatis Agent is a self-hosted system for running LLM agents. One local server
holds your chats, workflows and agent sessions; a web and desktop app, an
Android app, a VS Code extension and a terminal CLI all work against it. It runs
with hosted models (OpenAI, Anthropic, Gemini, Mistral, OpenRouter) and local
ones (llama.cpp, LM Studio, Ollama, any OpenAI-compatible endpoint), and it can
drive Claude Code, Codex, Antigravity and Mistral Agents through their own CLIs
and SDKs.

It is for developers who want agents that work in their own checkouts, on their
own models, with transcripts, knowledge and plans kept on their own machine.

Website and user guide: <https://syndatis.github.io/agent/> (source in [website/](website/index.html))

## Features

- **Chats with tools.** File reading and editing, shell commands, code
  navigation, web search and fetch, on any configured model. Image and audio
  attachments go to models that accept them.
- **Workflows.** Multi-step state machines defined in JSON: tasks, decisions,
  loops (sequential or parallel), human input, subagents and parallel subagent
  councils. Thirteen workflows ship with it (adversarial review, research
  council, implementation planner, coding council, security auditor and
  others). The desktop app has a graph editor; agents can also write and run a
  workflow inline. A chat can start one in the background, and its result comes
  back to that chat when it ends.
- **Fallback connections.** A model connection can name another that answers when
  it fails. The server tests the main one in the background and switches back once
  it answers.
- **Main chats.** A project's own chat and the dashboard's coordinator work
  directly, with files, a shell, git, the web and delegation, and need no persona.
- **Personas and subagents.** Coder, reviewer, researcher, planner,
  orchestrator and more, each a JSON file plus a prompt. A chat can delegate to
  one persona or run several read-only assignments at once.
- **Claude Code, Codex, Antigravity and Mistral Agents.** A chat can be a session of
  any of them, and a native chat can hand one an assignment. Each of them can start
  another as a delegate and run one of our personas on a native connection. All four
  share the knowledge base and TODO lists of native agents. Antigravity (the `agy`
  CLI) and Mistral Agents run under their vendors' terms, and agents are told to
  delegate to them only when you name them: see
  [docs/workspace-coordination.md](docs/workspace-coordination.md).
- **Sessions that talk to each other.** A session can write to another by id; the
  message is queued or steered into the running turn, and the receiver's transcript
  names the sender. A reflection chat opened on a session reads its log, waits for
  it to finish and, when you ask, nudges it.
- **Scheduled jobs.** A timer, or a hook that checks a command's result every few
  minutes, writes to a session or starts a chat ([docs/jobs.md](docs/jobs.md)).
- **Research map.** A picture of the areas you work on, sized by sessions and topics,
  with a written note on each. Zoom in for an area's subgroups, tick any mix and open
  a chat that has their context and folders, on the connection you choose ([docs/research-map.md](docs/research-map.md)).
- **Connected instances.** Link several Syndatis Agent servers into an encrypted
  mesh: ask each other's knowledge bases, compare hardware and load, and run
  commands on another machine through its approvals and hardware queue
  ([docs/mesh.md](docs/mesh.md)).
- **Projects, tasks and a dashboard.** File sessions under projects and tasks,
  see every running task in one place, pause and resume them, ask for a status
  report, and talk to a coordinator chat that can launch and steer sessions.
- **Knowledge that persists.** A shared knowledge base (claims, skills,
  delegation guidelines, an activity log) scoped globally, per project or per
  task, plus your own standing rules.
- **Plans every agent shares.** One TODO list per session, task and project,
  used by chats, personas, workflows and the coding CLIs.
- **Deliverables and artifacts.** Agents publish files and keep live folders
  (dashboards, result tables) that open from a link. The desktop app's
  deliverable lists have a download button.
- **Goals, queueing and steering.** Give a chat a goal it keeps working
  toward; send a message to a busy chat to run next or to fold into the
  current turn. A question can take one answer or several.
- **Tool permissions.** Rule packs that allow, deny or ask about native tool
  calls, with optional review of each call by a decision model and approval
  prompts in the apps.
- **MCP servers.** Local (`stdio`) and remote (Streamable HTTP, SSE) servers,
  mapped to abilities that workflows request.
- **Upkeep.** A disk-space watch with an agent-driven cleanup, a hardware
  queue so two sessions do not benchmark on one GPU at once, and optional
  updates: the server can watch its upstream repository and, when asked,
  pull, rebuild and restart itself. The cleanup removes
  only scratch and log folders and git-ignored build trees, never
  `.synagent/artifacts`, and a `.synagent-keep` file protects its folder. A
  detached workload keeps its slot until it stops, not until the run that
  started it does ([docs/hardware-queue.md](docs/hardware-queue.md)).

## Requirements

- Linux (the platform it is developed and tested on), macOS, or Windows 10/11
  (newer, less tested), git 2.29 or newer, Node.js 22 to 26 and pnpm 11 (`corepack
  enable` picks the pinned version).
- A C++ compiler, `make` and Python 3, which build the native modules (on
  macOS: the Xcode Command Line Tools, and with Node.js 24 or newer
  `export CXXFLAGS=-std=c++20` before `pnpm install`, which the installer
  does for you; on Windows: Python 3 and the Visual
  Studio C++ build tools). On Windows, agents
  run shell commands through Git for Windows' `sh.exe` (or `SYNDATIS_SH`).
- For the desktop app and the tray manager: a Rust toolchain and the Tauri 2
  system packages (WebKitGTK, GTK and friends on Linux).
- For the Android app: JDK 17, the Android SDK with an NDK, and rustup with the
  Android targets. See `CLAUDE.md` and [docs/mobile-release.md](docs/mobile-release.md).
- Optional: [Grizabella](docs/knowledge-base.md#installing-the-engine) for the
  knowledge base, the `codex` CLI for Codex sessions, a Claude subscription
  for Claude Code sessions, the `agy` CLI (signed in) for Antigravity sessions,
  the `vibe-acp` CLI (from `mistral-vibe`, signed in with a browser) for Mistral
  Agents sessions, Docker for the Python sandbox.

## Quick start

On Linux, as your own user (not root):

```bash
curl -fsSL https://syndatis.github.io/agent/install.sh | sh
```

On macOS, in Terminal, as your own user:

```bash
curl -fsSL https://syndatis.github.io/agent/install-macos.sh | sh
```

On Windows, in PowerShell (no administrator rights needed):

```powershell
irm https://syndatis.github.io/agent/install.ps1 | iex
```

The installer checks the requirements above and names the packages to install
when one is missing. Then it:

- clones the repository into `~/.local/share/syndatis-agent` (Windows:
  `%LOCALAPPDATA%\SyndatisAgent\app`), installs and builds it;
- runs the server on `http://127.0.0.1:4040`, now and at every login, as the
  systemd user service `syndatis-agent` (macOS: the launchd user agent
  `com.syndatis.syndatis-agent`; Windows: the scheduled task
  **Syndatis Agent server**);
- creates an API key, prints it, and saves it as `SYNDATIS_API_KEY` in
  `~/.synagent/.env`, where `syndatis-cli` finds it;
- puts `syndatis-cli` in `~/.local/bin` (Windows: `%LOCALAPPDATA%\SyndatisAgent\bin`,
  added to your PATH);
- builds the desktop app when a Rust toolchain and the WebView development
  packages are there (macOS: the Command Line Tools), and adds
  `syndatis-desktop` and a menu entry (macOS: **Syndatis Agent** in
  `~/Applications`); otherwise it says what to install.

Options: `--no-desktop`, `--desktop`, `--no-service`, `--port`, `--dir`,
`--bin-dir`, `--ref` and `--uninstall` (Windows: `-NoDesktop`, `-Desktop`,
`-NoService`, `-Port`, `-Dir`, `-BinDir`, `-Ref`, `-Uninstall`). Pass them as
`curl -fsSL …/install.sh | sh -s -- --no-desktop` (likewise `install-macos.sh`) or
`iex "& { $(irm …/install.ps1) } -NoDesktop"`. Running the installer again
updates the installation and keeps the API key; `--uninstall` keeps the
checkout and `~/.synagent`.

After installation:

1. Open `http://127.0.0.1:4040` and enter the API key the installer printed,
   or run `syndatis-desktop`, which signs in with it.
2. Connect a model (below), or run `syndatis-cli connections add`.
3. Start a chat with **New Chat**, or run `syndatis-cli session`.

Manage the server with `systemctl --user status|restart|stop syndatis-agent`
and read its log with `journalctl --user -u syndatis-agent -f`;
`loginctl enable-linger` keeps it running after you log out. On Windows, use
Task Scheduler; the log is in `%LOCALAPPDATA%\SyndatisAgent\logs`.

### Installing by hand

Install and build:

```bash
git clone https://github.com/Syndatis/agent.git syndatis-agent
cd syndatis-agent
corepack enable
pnpm install            # also installs the shipped personas and workflows into ~/.synagent
pnpm build
pnpm desktop:web:build  # bundles the web app into packages/server/public/
```

If every `pnpm` command fails at once with
`ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`, your corepack is too old for pnpm 11
(the one in Debian's and Ubuntu's `node-corepack` package can be). Run
`export DISABLE_V8_COMPILE_CACHE=1` in that shell, and add it to `~/.profile`
to keep it, or install a newer corepack (`npm install -g corepack@latest`) and
run `corepack enable` again.

Start the server. It needs a session secret of at least 32 characters, and the
launch token below doubles as your first API key:

```bash
export SESSION_SECRET="$(openssl rand -hex 32)"
export SIDECAR_AUTH_TOKEN="$(openssl rand -hex 24)"
pnpm server             # listens on http://127.0.0.1:4040
```

You can also put `SESSION_SECRET` in `packages/server/.env`, which the server
reads wherever you start it from. On a Linux desktop the tray manager
(`pnpm manager:build`, then run
`packages/server-manager/src-tauri/target/release/syndatis-server-manager`)
starts and supervises the server and issues API keys from its window.

Open `http://127.0.0.1:4040`. The first screen asks for the server URL and an
API key: enter `http://127.0.0.1:4040` and the token.

Connect a model: open the **Connection Editor** in the sidebar, choose
**+ New Connection**, and fill in the provider, the API key and the model. For
LM Studio, Ollama, OpenRouter, Chutes or a server of your own (llama.cpp's
`llama-server`, vLLM, a gateway), choose **OpenAI Compatible**: its **Server**
list fills in the usual address of the first four, and a local server needs no
key. Press **Test Connection**, save it, and star it as the default. Then start a chat with
**New Chat**.

A connection can name a **fallback connection**: another model connection that answers
when it fails (no response, out of credit, a refused key) or is deactivated. The
first failure switches to it, and the transcript says so. The main connection is
tested in the background, first after 30 seconds and then at growing intervals up to
10 minutes, and takes over again once it answers. Claude Code, Codex, Antigravity and
Mistral Agents connections can neither have a fallback nor be one.

The CLI can add a connection and start a chat too:

```bash
node packages/cli/dist/index.js connections add
node packages/cli/dist/index.js session
```

For development, `pnpm dev:web` runs the server with hot reload and the web app
on `http://localhost:3333` with a fixed development token (it still needs
`SESSION_SECRET`).

## Clients

| Client | Where | How to run it |
| --- | --- | --- |
| Web app | `packages/desktop` | Served by the server from `packages/server/public/` after `pnpm desktop:web:build`, or `pnpm dev:web` |
| Desktop app | `packages/desktop` | `pnpm desktop:dev`. It joins a running server, or starts a private one on a free port |
| Android app | `packages/desktop` | `pnpm desktop:android:init`, then `pnpm desktop:android:build`, or the APK from the [releases](https://github.com/Syndatis/agent/releases). Connects to a server you can reach over the network |
| VS Code extension | `packages/vscode-extension` | `pnpm vscode:package` builds a `.vsix`; see its [README](packages/vscode-extension/README.md) |
| CLI | `packages/cli` | `pnpm cli:build`, then `node packages/cli/dist/index.js --help`; see its [README](packages/cli/README.md) |
| Tray manager | `packages/server-manager` | `pnpm manager:build`; see its [README](packages/server-manager/README.md) |

The palette icon in the sidebar (on the phone, Settings > Manage > Appearance)
sets the app's title and colors: pick a built-in profile, choose the colors
yourself, or describe a look and let your default model propose some. They
belong to the server, so every web, desktop and phone client shows them. Compact mode,
with tighter spacing and icons instead of labeled buttons, is set per device (on
the phone it tightens the spacing only).

All clients speak the same REST + SSE API. The tray manager runs the shared
server on `127.0.0.1:4040`; the desktop app, the CLI and the extension find it
there (or through `~/.synagent/server.runtime.json`), so a session started in
one client is the same session in the others. The CLI starts a server itself
when none answers.

## Packages

| Package | Purpose |
| --- | --- |
| [`packages/core`](packages/core) | Executors for each provider, agents, the workflow engine, personas, native tool plugins, the MCP client, knowledge base, TODO store and rules |
| [`packages/server`](packages/server) | Express server: the REST + SSE API, sessions, coding-agent runners (Claude Code, Codex, Antigravity, Mistral Agents), hosting of the web app |
| [`packages/api-client`](packages/api-client) | HTTP and SSE primitives and wire types shared by every client |
| [`packages/session-view`](packages/session-view) | The transcript projection every client renders |
| [`packages/permissions`](packages/permissions) | Tool permission packs, rule matching and decision review |
| [`packages/desktop`](packages/desktop) | Tauri 2 + React client: desktop, web and Android |
| [`packages/server-manager`](packages/server-manager) | Tauri 2 tray app for the shared server and its API keys |
| [`packages/vscode-extension`](packages/vscode-extension) | VS Code / Theia extension |
| [`packages/cli`](packages/cli) | Terminal client |
| [`packages/harness`](packages/harness) | Build, lint, search and HTTP helpers used inside workflow definitions (not tools for the model) |
| [`packages/testbench`](packages/testbench) | Live verification suites against a local model |

`CLAUDE.md` describes the architecture and the development commands.

## Configuration

Everything per user lives in `~/.synagent/`:

| Path | What it holds |
| --- | --- |
| `connections/<id>.json` | Model connections: provider, base URL, key, model, limits, fallback. Managed from the apps or `syndatis-cli connections`. A file from an older version that names `lmstudio`, `ollama`, `openrouter` or `chutes` as its provider is read as OpenAI-compatible |
| `.env` | Default connection ids and provider keys |
| `mcp.json` | MCP servers and the abilities they provide |
| `personas/`, `prompts/`, `workflows/` | Installed personas, their prompts, and workflows |
| `permissions.json` | Tool permission settings |
| `rules.json` | Your global and per-project rules |
| `appearance.json` | The app's title, the color profile in use and your saved profiles |
| `workspace.json` | Projects and tasks |
| `jobs.json`, `research-map.json` | Scheduled jobs; the research map's areas and notes |
| `mesh.json` | Connections to other instances, this one's identity and what it shares |
| `api_keys.sqlite` | API keys the server accepts (managed by the tray manager) |
| `chat_history.db`, `todos.sqlite` | Sessions, their events, and TODO lists |
| `artifacts/`, `knowledge/`, `logs/` | Artifacts, knowledge base data, logs |

An MCP server entry is a local process or a remote endpoint. The server reads
`${VAR}` in a URL or header from its environment, so tokens need not sit in the
file:

```json
{
  "servers": [
    { "name": "fetch", "command": "uvx", "args": ["mcp-server-fetch"] },
    {
      "name": "github",
      "type": "http",
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_PAT}" },
      "abilities": { "code:search": ["search_code"] }
    },
    { "name": "legacy-tools", "type": "sse", "url": "http://192.0.2.5:8000/sse" }
  ]
}
```

The desktop and VS Code MCP editors offer all three transports, and their Test
button reports which protocol answered and how many tools the server has.

Most abilities the shipped workflows ask for come with the server: files,
shell, web search and fetch, knowledge, workflow memory, TODO. Two come only
from MCP servers you configure:

- `internet:browse` (coding-council, internet-researcher, research-council,
  security-auditor): a browser automation server. The Coder++ persona also
  names an MCP server called `Playwright`. For example:

  ```json
  { "name": "Playwright", "command": "npx", "args": ["@playwright/mcp@latest"],
    "abilities": { "internet:browse": ["browser_*"] } }
  ```

- `profiler:profile`, `profiler:read`, `profiler:tune` (kernel-optimizer,
  model_optimizer): a GPU profiler server. Optional.

An ability's tool list takes exact names, patterns with `*` and `?`, or `[]`
for every tool of the server. A state whose ability no tool provides still runs, and the run
shows a notice saying so. A run starts the servers its workflow's abilities
call for and closes them when it ends. A workflow that a persona or another
workflow runs does the same, for the servers its caller does not have open.

## Security

- **Local by default.** The server binds to `127.0.0.1`. Set `HOST` to expose
  it to a network (for the Android app, say), and put it behind HTTPS if that
  network is not yours alone.
- **API routes need a key**: the launch token (`SIDECAR_AUTH_TOKEN`) or a key
  from `api_keys.sqlite`, sent as `x-api-key` or exchanged for a session
  cookie. `GET /api/health` is open and reveals nothing secret; deliverable
  and artifact links carry their own signed token.
- **Cross-site requests are refused.** The server answers 403 when a
  state-changing request authenticated only by the cookie comes from another
  site or another port of the same host.
- **Saved secrets stay on the server.** A connection read returns its key as
  a `********stored-key:<id>` placeholder, and an MCP server read returns its
  saved `env` and `headers` values as `********stored-value:…` placeholders.
  Only an explicit connection export includes a key.
- **Tool permissions.** Permission packs can deny shell, delegation or file
  writes, and a decision model can hold risky calls for your approval. Rules
  match tool calls, not their effects on the system: they are a guard, not a
  sandbox. Claude Code and Codex keep their own permission systems. Antigravity
  runs in its own approval mode. A writable Mistral Agents chat puts each call
  its CLI raises to the packs and decision review as the matching native call
  (a shell command as `shell_exec`, an edit as `fs_edit`), so it waits for you
  only when they hold it. A read-only run lets reads inside the working
  directory pass, refuses edits and commands and asks you about the rest; the
  run's own knowledge-bridge tools are allowed. The packs and decision review cover the native tools the server
  runs, including the knowledge bridge's write tools and a persona started with
  `persona_start`.
- **Connected instances are trusted within limits you set.** By default each
  command from another instance waits for your approval, and only global
  knowledge is shared, with local details taken out. The limits hold for every
  instance in the mesh, also one connected through another
  ([docs/mesh.md](docs/mesh.md)).
- **Agent-written pages are sandboxed.** The server serves deliverables and
  artifacts with `Content-Security-Policy: sandbox`, so their scripts cannot
  reach the API. Their links carry a token: anyone holding a link can open it.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [Creating workflows](docs/creating-workflows.md)
- [Knowledge base](docs/knowledge-base.md) and [skills](docs/skills.md)
- [Native tool permissions](docs/native-permissions.md)
- [Workspace coordination](docs/workspace-coordination.md): the dashboard
  coordinator, coding agents and reflection chats
- [Sessions messaging each other](docs/cross-session-messaging.md)
- [Hardware workload lifetime](docs/hardware-queue.md)
- [Scheduled jobs](docs/jobs.md): timers and condition hooks
- [Research map](docs/research-map.md): the areas you work on, and chats across them
- [The mesh](docs/mesh.md): connecting several instances
- [Server deployment](docs/server.md) and [self-restart](docs/server-self-improvement.md)
- [Native coding profile](docs/native-coding-profile.md)
- [Speech architecture](docs/speech-architecture.md)
- [Mobile release](docs/mobile-release.md)
- `CLAUDE.md`: architecture and development guide for contributors and coding
  agents

## Development

```bash
pnpm lint
pnpm check-types
pnpm test:unit
pnpm test:integration   # some suites reach a live model; see CLAUDE.md
pnpm check:boundaries
```

## License

MIT, copyright 2026 Syndatis Ltd. Written by Piotr Wilkin. See [LICENSE](LICENSE).
