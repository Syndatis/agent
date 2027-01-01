# CLAUDE.md

A guide for contributors and coding agents (Claude Code, Codex and others)
working in this repository. `AGENTS.md` is a symlink to this file. A maintainer
may keep a `CLAUDE.local.md` beside it (gitignored) with more detail; Claude
Code and this project's own agents load it after this file.

## What this is

Syndatis Agent is a self-hosted system for running LLM agents: chats, multi-step
workflows (state machines), persona subagents, and Claude Code, Codex,
Antigravity and Mistral Agents sessions driven through their own CLIs and SDKs.
One Node server holds every session and exposes it over REST and Server-Sent
Events. A desktop/web app, an Android app, a VS Code extension and a terminal
CLI are clients of that server.

The code is TypeScript (ESM) in a pnpm workspace, built with Turbo. The desktop
shell, the Android app and the tray manager use Tauri 2 (Rust).

## Packages

| Package | Directory | What it holds |
| --- | --- | --- |
| `@syndatis-agent/core` | `packages/core` | Executors, agents, workflows, personas, native tool plugins, MCP client, knowledge base, TODO store, rules, shipped personas and workflows |
| `@syndatis-agent/server` | `packages/server` | Express server: REST + SSE API, sessions, coding-agent runners (Claude Code, Codex, Antigravity, Mistral Agents), the knowledge MCP bridge, static hosting of the web bundle |
| `@syndatis-agent/api-client` | `packages/api-client` | Environment-neutral HTTP/SSE primitives and shared wire types for every client |
| `@syndatis-agent/session-view` | `packages/session-view` | The shared transcript projection: folds a session's event stream into UI-neutral entries |
| `@syndatis-agent/permissions` | `packages/permissions` | Native tool permission packs, rule matching, risk thresholds, decision-review clients |
| `@syndatis-agent/desktop` | `packages/desktop` | Tauri 2 + React 19 client: native desktop (Rust shell + Node sidecar), web app, Android APK |
| `@syndatis-agent/server-manager` | `packages/server-manager` | Tauri 2 tray app that runs the shared server on `127.0.0.1:4040` and manages API keys |
| `syndatis-vscode` | `packages/vscode-extension` | VS Code / Theia extension: chats, workflows, connections, personas, MCP servers, projects |
| `@syndatis-agent/cli` | `packages/cli` | Terminal client (`syndatis-cli`) for sessions, workflows and configuration |
| `@syndatis-agent/harness` | `packages/harness` | Development tools (build, lint, find files, HTTP, run and report) used inside workflow definitions |
| `@syndatis-agent/testbench` | `packages/testbench` | Live verification suites against a local model endpoint |

A maintainer's checkout may also hold `packages/syndatis`, a private extension
package. It is gitignored and never published. Open packages must not import it
or refer to its source tree (`pnpm check:boundaries` enforces this); it reaches
the server only through the `@syndatis-agent/server/handlers` export.

## Commands

Requirements: Node.js 22 to 26 (`engines`), pnpm 11 (`packageManager` pins the
version; use corepack), and for the Tauri apps a Rust toolchain plus the
platform's WebKit/GTK development packages.

```bash
pnpm install              # also provisions shipped personas/workflows into ~/.synagent
pnpm build                # every package (turbo)
pnpm lint                 # ESLint, root eslint.config.cjs
pnpm check-types          # tsc --noEmit over each package's source and test configs
pnpm test:unit            # unit tests, every package (what CI runs)
pnpm test:integration     # integration tests (see "Tests" for which reach a model)
pnpm test                 # each package's `test` script
pnpm check:boundaries     # import boundaries, license rules, disclosure scan
pnpm check:publish        # inspect the packed npm artifacts
pnpm audit:prod           # production dependency audit
```

CI (`.github/workflows/ci.yml`) runs install, `audit:prod`, `check:boundaries`,
`check-types`, `lint`, `build`, `test:unit`, `test:integration` and
`check:publish`. Run the same before you send a change.

### Per package

```bash
# Server (port 4040, bound to 127.0.0.1 unless HOST is set). It refuses to
# start without SESSION_SECRET (32+ characters): export it, or put it in
# packages/server/.env, which the server reads wherever it is started from.
pnpm server:dev                 # tsx, hot reload
pnpm server                     # node dist

# Web UI against a dev server: server + Vite on :3333 with a fixed dev token
pnpm dev:web

# Desktop (Tauri): the Rust shell joins a running server or spawns a sidecar
pnpm desktop:dev
pnpm desktop:web:build          # bundle the web app into packages/server/public/

# Android. Needs JDK 17, the Android SDK with an NDK, and a rustup toolchain
# (a distribution's rustc has no Android targets); all of it can live under $HOME.
export ANDROID_HOME=$HOME/Android/Sdk
export NDK_HOME=$ANDROID_HOME/ndk/<version>
export JAVA_HOME=/path/to/jdk17
export PATH=$HOME/.cargo/bin:$JAVA_HOME/bin:$PATH
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
pnpm desktop:android:init       # first time: tauri android init + manifest/network config
pnpm desktop:android:build      # APK under src-tauri/gen/android/app/build/outputs/apk/
# One ABI, from packages/desktop (no `--` before --target, pnpm would forward it):
#   pnpm android:build:debug --target aarch64
# Releases are made by hand: docs/mobile-release.md.

# Tray manager (always build through the Tauri CLI, not plain cargo)
pnpm manager:dev
pnpm manager:build
cargo test --manifest-path packages/server-manager/src-tauri/Cargo.toml

# VS Code extension
pnpm vscode:build               # esbuild into dist/
pnpm vscode:package             # emit a .vsix

# CLI
pnpm cli:build && node packages/cli/dist/index.js --help

# Shipped personas and workflows
node packages/core/scripts/install.js                    # missing or broken copies only
node packages/core/scripts/install.js --force-overwrite  # replace installed copies
node packages/core/scripts/install.js --check            # report differences, write nothing
```

The one-line installers are `website/install.sh` (Linux, POSIX `sh`),
`website/install-macos.sh` (macOS, POSIX `sh`, a launchd user agent) and
`website/install.ps1` (Windows, PowerShell 5.1 and later), served from GitHub
Pages with the rest of `website/`. A fix to one of the two `sh` installers
usually belongs in the other too. Test a change end to end in a throwaway
`HOME`, with `SYNDATIS_PORT`, `SYNDATIS_SERVICE_NAME` and `SYNDATIS_BIN_DIR`
set so it cannot touch an existing installation.

A single test file: `cd packages/<pkg> && pnpm vitest run test/unit/<file>.test.ts`.
On a phone-sized layout in a desktop browser, append `?surface=mobile` to the URL.

## Tests

- **Framework:** Vitest. Unit tests live in `packages/<pkg>/test/unit`,
  integration tests in `test/integration`.
- **Sequential packages:** `core`, `server` and `desktop` run their test files
  one at a time (`fileParallelism: false`, `maxWorkers: 1`); the others run
  files in parallel. Desktop tests default to the Node environment; a component
  test opts into jsdom with a `@vitest-environment jsdom` docblock.
- **What reaches a live model:**
  - `core` integration tests call the connection named by `TEST_CONNECTION_ID`
    in `~/.synagent/.env`. Set `SYNDATIS_SKIP_LIVE_TESTS=1` to skip them. A bare
    `vitest run` in `core` includes them; use `pnpm test:unit` (or
    `vitest run test/unit`) when you want no network.
  - `testbench` runs its live suites only with `SYNDATIS_LIVE_TESTS=1` or
    `pnpm --filter @syndatis-agent/testbench test:live`, against an
    OpenAI-compatible model at `http://127.0.0.1:1234/v1`.
  - Some suites are opt-in: the Docker sandbox tests in `core`
    (`SYNDATIS_RUN_DOCKER_TESTS=1`), the d1 tests in `server`
    (`SYNDATIS_RUN_D1_TESTS=1`), and the `server` tests that run a real
    Antigravity, Mistral Agents or persona-bridge session
    (`SYNDATIS_LIVE_AGY=1`, `SYNDATIS_LIVE_VIBE=1`,
    `SYNDATIS_LIVE_PERSONA=<connection id>`), which spend real model calls.
- **Isolation:** the Vitest configs point every per-user store at a temporary
  path (`SYNDATIS_RULES_FILE`, `SYNDATIS_TODO_DB`, `SYNDATIS_ARTIFACTS_DIR`,
  `SYNDATIS_HISTORY_DIR`, `SYNDATIS_DISK_CONFIG_FILE`, `SYNDATIS_KB_DB_PATH`,
  `SYNDATIS_APPEARANCE_FILE`, `SYNDATIS_MESH_FILE`,
  `SYNDATIS_HARDWARE_USAGE_FILE`, `SYNDATIS_WORKSPACE_FILE`, `SYNDATIS_JOBS_FILE`,
  `SYNDATIS_RESEARCH_MAP_FILE`, …)
  and point `SYNDATIS_KB_COMMAND` at nothing, so tests do not write the user's
  stores and never start the knowledge engine. Vibe tests get a temporary
  `VIBE_HOME` with `VIBE_TOKEN_STORE=file` and `VIBE_TEST_DISABLE_KEYRING=1`, so
  they never touch `~/.vibe` or the OS keyring. A new store needs the same
  treatment.
- **Types:** Vitest checks assertions only. Each package's `check-types` covers
  its sources and tests.

## Architecture

### Executors

`LLMExecutor` (`core/src/classes/LLMExecutor.ts`) is the interface to a model:
prompts, streaming, tools, history, interrupts, token counting.
`BaseLLMExecutor` holds what every provider shares:

- **Per-request retries** (`sendWithRetry`): transient failures wait and retry
  on the connection's policy; a context overflow is compacted and sent again;
  a stream that has started is not retried. There is no whole-turn retry.
- **Fallback connection** (`nextReply`, `withFailover`, `lib/connection-outages.ts`):
  a text connection may name another (`fallbackConnectionId`). The first failure
  that says the connection cannot serve (`isConnectionUnavailable`: no answer,
  5xx, 429, no credit, a refused key, an unknown model) moves that request to the
  fallback, with no retries first; so does a deactivated connection. Only the
  request moves: the history, tools and guards stay with the chat's own executor.
  Later requests go straight to the fallback while a small test request goes to
  the main connection in the background (after 30 s, doubling to 10 min; none once
  nothing has used the connection for 30 min), and the first answer brings it back.
  When the fallback fails too, the main one is asked with its full retry policy.
  A provider implements `sendRequest` (one request, nothing recorded) for this.
  Ask `ConnectionService.canRun`, not `isConnectionActive`, whether something can
  run on a connection.
- **Stall watchdog** (`readStream`): the watchdog aborts and retries a stream
  that goes quiet. The first token gets a longer allowance on a local endpoint
  than on a hosted one (`lib/endpoint-locality.ts`). On a local endpoint it
  also grows with the tokens the server must read: the whole prompt after a
  break (the first request, five idle minutes, a changed prompt, a retry),
  only the new messages mid-turn (`preparePrefillWindow`). A connection's
  `stallTimeout` (ms) sets the quiet-stream window directly; the first-token
  allowance scales from it (×5 local, ×2 hosted).
- **Tool rounds** (`runToolRound`): the executor runs the model's tool calls,
  answers the whole batch, and asks for a follow-up. A tool can end the turn
  (`Tool.endsTurn`, or a result with `endsTurn: true`); workflow transition
  tools do, so the next state gets its own prompt and tools.
- **Loop guards:** an exact-repeat guard, a same-tool streak nudge and a
  no-progress watchdog. The watchdog ends a turn when calls keep returning
  results the turn has already seen with nothing new in between, when the same
  long result comes back 12 times whatever runs in between, or after 25 failed
  calls in a row. Tool rounds have no default cap; a caller can set one.
  Guard actions, and a notice every 100 tool rounds, reach the transcript.
- **Interrupts** reach running tools through an abort signal
  (`lib/tool-abort.ts`): `shell_exec` kills the command's process group, MCP
  calls are cancelled.
- **Compaction** keeps the opening request, summarizes the middle and keeps the
  last few turns. It archives the summarized part to
  `<working dir>/.synagent/history/` so the agent can read it back.

Providers: `OpenAILLMExecutor` (Chat Completions; `openai` and
`openai-compatible`), `OpenAIResponsesLLMExecutor` (`wireApi: "responses"`),
`AnthropicLLMExecutor`, `GeminiLLMExecutor`, `MistralLLMExecutor`. LM Studio,
Ollama, OpenRouter and Chutes are `openai-compatible` connections at a base
URL (the forms offer their addresses as presets); a file that still names
`lmstudio`, `ollama`, `openrouter` or `chutes` is read as one
(`withCurrentProvider` in `types/connection.ts`) and saved that way.
`ConnectionService.createExecutor` builds one from a
connection. Provider quirks such as extra headers go into
`services/ConnectionAdapters.ts`, not into executor subclasses. Connections
record which input modalities (image, audio) their model accepts, found by
probing. The executor strips content a model cannot take and says so.

### Workflows (state machines)

A workflow is a `StateGraphConfig` (schema: `core/src/state-machine.schema.json`).
`StateMachineAgent` runs it; `StateBasedAgentFactory` builds each state.

- State types: `SimpleTask`, `Operation`, `Decision`, `Foreach`,
  `HumanInTheLoop`, `Subagent`, `ParallelSubagents`, `End`.
- States declare `abilities` (`file:read`, `shell:exec`, …); the matching tools
  come from native plugins and MCP servers.
- History modes: `clear` or `retain` (`spawn` is accepted and behaves as
  `retain`; use `clear` or a `Subagent` state for a clean context).
- Providers feed data into states: REST, executable, expression, harness.
  Expressions run in a sandboxed interpreter unless a workflow sets
  `allowTrustedExpressions`.
- A `parallel: true` Foreach runs its elements as a pool, as wide as the
  narrowest `maxParallel` of the connections involved and the state.
- Shipped workflows live in `packages/core/workflows/` and install into
  `~/.synagent/workflows/`.
- `run_adhoc_workflow` lets an agent define a workflow inline. The tool checks
  it statically (shape, reachability, termination, fields), has the
  `adhoc-workflow-runner` persona review it, and then runs it. It refuses a
  definition that would run host commands outside the permission gate unless
  the caller may run them through `shell_exec`.

See `docs/creating-workflows.md`.

### Personas and subagents

Personas live in `packages/core/personas` as `<id>.json` plus a `<id>.txt`
prompt. The id must match the file name (`PersonaService.getPersona` resolves
`personas/<id>.json`), and prompts install to `~/.synagent/prompts/`.
`test/unit/shippedPersonas.test.ts` checks both. A chat or persona delegates
with `run_subagent`, or `run_subagents` for up to three assignments at once.
Those share one working directory, so each runs read-only (only tools marked
`readOnly`, plus the knowledge, TODO and web tools, and no workflow that could
write).

### Tools: native plugins, MCP, harness

- **Native plugins** (`core/src/plugins/builtin/`): file system, shell, code
  structure, web access, knowledge base, TODO, rules, deliverables, artifacts,
  subagents, ad-hoc workflows, hardware queue, disk cleanup, project notes,
  session messaging, scheduled jobs.
  Each tool says whether it is `readOnly`. The working directory is a mutable
  frame (`lib/working-directory.ts`): `fs_cwd` moves an agent, and a session
  moves freely among folders it started in or was granted
  (`docs/native-permissions.md`).
- **MCP servers** are configured in `~/.synagent/mcp.json` (there is none in the
  repository): `stdio`, `http` (Streamable HTTP) or `sse`, with an `abilities`
  map from ability names to tool names or patterns (`*`, `?`). `MCPClientWrapper` connects, discovers
  and calls them; a server that fails to connect is recorded, not thrown.
  A chat can attach a configured server later with `mcp_attach`.
- **Harness tools** (`packages/harness`) are not for the model to call. They are
  programmatic helpers used inside workflow definitions, through a `harness`
  provider (a Foreach `collectionProvider` or an auto Decision's
  `decisionProvider`) once `registerHarnessProvider()` has run. Do not add them
  to an executor.

### Sessions and the event stream

The server keeps one `Session` per chat, workflow run, coding session,
self-improvement run or workflow editor (`server/src/sessions/`), managed by
`SessionManager`. Clients create and drive them through `/api/agent-sessions`
and read `/api/agent-sessions/:id/stream` (SSE).

- The server stores every event as it happens (`session_events` in the chat
  database); memory keeps a recent tail. It stores workflow runs' events under
  their execution id.
- A client opening a session gets the stored events replayed, then live ones.
  Clients ask for an **outline** (finished subagent runs collapsed, long tool
  results cut and loaded on demand) and a **window** (the last few turns, with
  `/earlier` for more). `replay_complete` carries the session's status. The
  markers `replay_window` and `replay_complete` go out without an `id:` line,
  so a client must not take the id EventSource reports for them as their seq
  (session-view's `STREAM_MARKERS` skip the seq check).
- `error` events and events marked `ephemeral` are sent live and never stored.
- A busy chat takes a new message as `queue` (delivered when it rests) or
  `steer` (folded into the running turn).
- The server saves and unloads idle sessions after 30 minutes and rebuilds them
  on next use.
- Chats can carry a **goal** that reminds the model until it reports the goal
  met or unreachable; on Claude Code and Codex the goal is the CLI's own, on
  Mistral Agents the server keeps it, and Antigravity has none.

Sessions can write to one another: `session_send_message` (ability
`session:message`) delivers a message to another session by id through the same
queue/steer machinery, marked in the receiver's transcript as coming from the
sender's id. A project can be `restricted`, which keeps its sessions writing
inside it; see `docs/cross-session-messaging.md`. A **reflection chat**
(`POST /api/agent-sessions/:id/reflect`, `services/reflection.ts`) is a native
chat opened on another session: its `reflect_*` tools read that session's state
and log, nudge it, and wait for it to come to rest (`reflect_wait`).

A project's chat and the dashboard's coordinator are **main chats**
(`services/main-chat.ts`): the server gives them the file, shell, git, web and
delegation tools and a prompt to work directly. **Scheduled jobs**
(`services/JobScheduler.ts`, `docs/jobs.md`) are timers and command-checking
hooks that write to a session or start a main chat. The **research map**
(`services/research/`, `docs/research-map.md`) groups the knowledge base's topics
and the sessions into areas and, on zooming in, subgroups, keeps a model-written
note on each, and opens a chat on any selection of them, native or on a coding agent.

### Coding-agent sessions: Claude Code, Codex, Antigravity, Mistral Agents

A chat on a `claude-code`, `codex`, `antigravity` or `mistral-agents` connection
drives that agent instead of an executor (`sessions/CodingSession.ts`, `services/coding/`). Claude Code runs
through the Agent SDK (`@anthropic-ai/claude-agent-sdk`, which bundles its own
CLI build); Codex runs through `codex app-server` over JSON-RPC. All four reach
the knowledge base, TODO, deliverables, artifacts, the hardware queue and each
other through the server's knowledge MCP bridge, and a run that may write also
gets `session_send_message`. `run_coding_agent` lets a chat
delegate to any of the four (Antigravity and Mistral Agents when the user
names them); read-only Claude Code runs get `Read`, `Glob` and `Grep` only.
A coding session starts another with `coding_agent_start`; a chain is at most
2 deep, and a caller may have 3 running per provider (Antigravity: one
delegated run at a time on the whole server). Through the same bridge those
sessions can run one of our personas (Orchestrator, Coder++) on a native
connection (`list_personas`, `persona_start`, `persona_wait`, `persona_stop`;
`services/coding/persona-runs.ts`). Such a run is part of the calling session,
and its native tool calls pass the permission gate below.

Antigravity runs the stock `agy acp` over the Agent Client Protocol
(`services/coding/antigravity-acp-run.ts`); Mistral Agents drives Mistral Vibe's
ACP server, the `vibe-acp` script of `mistral-vibe`, over the same protocol
(`services/coding/vibe-acp-run.ts`). A Mistral Agents connection takes no API
key: sign in with a browser from the connections list (or the sign-in command in
the CLI and VS Code), which `services/agent/login.ts` drives through ACP
delegated auth; `SYNDATIS_VIBE_BIN` overrides the binary and Vibe's state lives
under `VIBE_HOME` (default `~/.vibe`). Neither is an executor or a coordinator
launch, and `list_coding_models` lists their models. Google's Antigravity terms bar using its
credentials in third-party software, using the harness as a model proxy, and pooling
an account across users, so the server never reads `agy`'s sign-in files and passes
no `--dangerously-skip-permissions` (`docs/workspace-coordination.md`).

### Knowledge base, skills and guidelines

A shared store of claims filed by type and topic, kept in Grizabella (a memory
engine) through its MCP server, `grizabella-mcp`. Entries are `global`,
`project` or `task` scoped; a reader sees global entries plus its own project
and task. Agents use `kb_query`, `kb_get`, `kb_add` and related tools; the base
checks writes (type list, duplicates, no local paths or hosts in global entries).
The base also stores **skills** (reusable procedures with optional files),
**guidelines** (standing instructions added to delegations) and an
**activity log**. `SYNDATIS_KB_DISABLED=1` turns it off. See
`docs/knowledge-base.md` and `docs/skills.md`.

### TODO, rules and project guidance

- **TODO** (`core/src/services/todo/`, server `services/TodoService.ts`): one
  SQLite store (`~/.synagent/todos.sqlite`) and three tools (`todo_list`,
  `todo_add`, `todo_update`) shared by chats, personas, workflow states and the
  coding CLIs. A delegate works in its caller's list and may change any
  element of it; its own new elements go under its assignment. Lists exist per
  session, task and project.
- **Rules** (`core/src/services/rules.ts`, `~/.synagent/rules.json`): the
  user's standing instructions, global or per project, added to every system
  prompt ahead of the project's guidance files.
- **Shipped rules** (`core/src/services/builtin-guidance.ts`): fixed blocks every
  session gets right after the user's rules: where files survive
  (`storage-guidance.ts`), and to queue on a full connection rather than create
  another one (`connection-guidance.ts`). Add a new one there.
- **Project guidance:** agents working in a checkout get its `AGENTS.md`,
  `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md`, from the checkout root
  down to the working directory (`plugins/builtin/project-notes`), except files
  their own CLI already loads.
- **Projects and tasks** (`core/src/services/workspace/`,
  `~/.synagent/workspace.json`): a project is a body of work the user names, a
  task a subject inside it; sessions, knowledge, rules, TODO lists and
  artifacts are filed under them. A directory is not a project.

### Deliverables and artifacts

- **Deliverables** are files a run hands over once, published into
  `.synagent/deliverables/` under the working directory with
  `deliverable_publish`.
- **Artifacts** are folders runs keep up to date (a dashboard, a results table),
  stored under `~/.synagent/artifacts/` by scope and written with
  `artifact_create` / `artifact_write`.

The server serves both through links that carry an HMAC token under
`SESSION_SECRET`, so a link opens without signing in. It serves agent-written
HTML under `Content-Security-Policy: sandbox` (an opaque origin with no access
to the API); scripts run in the reader's browser, never on the server.

### Permissions

Native tool calls pass a permission gate before they run
(`packages/permissions`, server `services/NativePermissions.ts`, settings in
`~/.synagent/permissions.json`). A pack holds allow, deny and ask rules matched
against the tool name and arguments; a deny always wins, and an ask rule waits
for the user in either mode. In "rules + decision model"
mode a decision model also grades an allowed call that no allow rule matched,
and one scored above a threshold waits for the user to allow it once or deny
it (the desktop and mobile apps show pending approvals; other clients answer
them as session input). Rules check tool calls, not operating-system
effects. Claude Code and Codex keep their own permission systems, and
Antigravity runs in `agy`'s own approval mode. A writable Mistral Agents chat
puts each call `vibe-acp` raises to these packs and the review as the matching
native call (`bash` as `shell_exec`, edits as `fs_edit`/`fs_write`, a sub-agent
as `run_subagent`), so only a call they hold waits for the user; a read-only
run's in-directory reads pass, its edits and commands are refused and the rest
asks the user, and the run's own knowledge-bridge tools are allowed. The packs
and the review also cover the native tools the server runs (the knowledge bridge's
write tools, a persona started with `persona_start`). See
`docs/native-permissions.md`.

### Shared server, adoption and auth

Two kinds of server must not fight:

- **Private sidecar:** the desktop shell spawns one on a random port when it
  finds no server to join.
- **Shared server:** the tray manager runs one on `127.0.0.1:4040` for the
  VS Code extension, the CLI and web clients. The CLI starts one itself when
  nothing answers (`--no-start` turns that off).

Only the tray writes `~/.synagent/server.runtime.json` (URL, pid, start time,
launch token, manager pid; mode 0600). The file is a claim, not proof: every
reader confirms it with `GET /api/health` (pid and start time must match)
before using the token. `/api/health` is unauthenticated on purpose and must
expose nothing sensitive. A server that a manager did not start shows as
adopted, and the manager never stops it.

Requests authenticate with the session cookie from `POST /api/sessions`, an
`x-api-key` header (the launch's `SIDECAR_AUTH_TOKEN`, or an active key from
`~/.synagent/api_keys.sqlite`, which the tray manages), or a short-lived stream
ticket for EventSource. The server refuses (403) a state-changing request
authenticated by the cookie alone when it comes from another site or port. It
binds to `127.0.0.1` unless `HOST` says otherwise. Saved secrets never leave
the server in a read: a connection's API key comes back as a
`********stored-key:<id>` placeholder, and an MCP server's `env` and `headers`
values as `********stored-value:…` placeholders; every route that takes a
configuration back reads a placeholder as the value on file.

### Mesh: connected instances

`server/src/services/mesh/` connects this server to others (`docs/mesh.md`).
`link.ts` is one connection (an HTTP upgrade, then TLS keyed by an API key),
`router.ts` the signed adverts, shortest paths and relayed requests, `jobs.ts`
commands others run here, `knowledge.ts` what is shared and filed, `hardware.ts`
the inventory and usage averages, and `MeshService.ts` ties them together and
implements core's `MeshProvider` (`core/src/services/mesh.ts`), which the
`mesh_*` tools ask. Sessions get those tools only while a connection is
configured. A remote command passes `NativePermissions.authorize` as a
`shell_exec` call under the session id `mesh:<node id>`, which no session stands
behind. Whatever leaves goes through `delocalize` and `shareRefusal`
(`plugins/builtin/knowledge-base/delocalize.ts`): a new kind of shared data
needs the same.

### Clients

- **Desktop / web / Android** (`packages/desktop`): `src/App.tsx` routes the
  launcher, the unified session view, the dashboard and the editors;
  `src/lib/surface.ts` picks the phone shell (`src/mobile/`) on Android or a
  narrow touch screen. `src/lib/api.ts` layers auth and URL resolution over
  `@syndatis-agent/api-client`; the transcript comes from
  `@syndatis-agent/session-view`. On Android every request goes through Rust
  (`tauri-plugin-http`), not the webview's `fetch`.
- **Appearance** (same package): the title and color profiles come from
  `/api/appearance` (`core/src/services/appearance.ts`); compact density is kept
  per device. `core/src/lib/palette.ts` derives every color token from a
  profile's few seed colors and enforces contrast, so a component takes its
  colors from the tokens in `src/index.css`, never a literal. A model's proposed
  palette passes `readSeeds` (hex values under known keys) before anything uses
  it. A labeled button in a toolbar, header or row uses `ActionButton`, which
  shows only its icon in compact where there is a pointer that can hover; on the
  phone, compact tightens the spacing and every button keeps its words. There the
  bars around the page (the browser's, or Android's through the `android-shell`
  plugin) take the header's color.
- **Panels on the phone:** a desktop dialog opened from Settings > Manage takes
  `variant="screen"`, which `components/PanelFrame.tsx` lays out without the
  dialog around it.
- **VS Code extension:** a project → task → session tree, chat and workflow
  views, editors for connections, personas and MCP servers, a knowledge
  browser.
- **CLI:** `session`, `run`, `iterate`, `chat`, `dashboard`, `todo`,
  `connections`, `personas`, `mcp`, `projects`, `server` and more; see
  `packages/cli/README.md`.
- **Tray manager:** health-coloured tray icon, start/stop/restart, API keys.

A transcript fix belongs in `session-view`, so every client gets it. The TODO
sync, the completion-notification reducer and the server-time helpers live
there too; the REST client (`SyndatisClient`) and SSE loop
(`openSseStream`) live in `api-client`. A UI fix to
transcript rows usually needs both the desktop components and the VS Code
webview.

## Configuration on disk

Everything per user lives in `~/.synagent/`: `connections/<id>.json`,
`personas/`, `prompts/`, `workflows/`, `mcp.json`, `.env` (default connection
ids, provider keys), `permissions.json`, `rules.json`, `workspace.json`,
`appearance.json`, `mesh.json`, `jobs.json`, `research-map.json`, `todos.sqlite`, `api_keys.sqlite`, `chat_history.db`, `artifacts/`,
`knowledge/`, `logs/`. `FileService` (`core/src/services/FileService.ts`) owns
the paths. Inside a working directory, `.synagent/` holds that directory's
working data (history archives, deliverables, notes, reports, scratch).

## Conventions

- **ESM everywhere** (`"type": "module"`); relative imports in the Node
  packages carry `.js`.
- **Cross-package imports** go through declared workspace dependencies and each
  package's public exports. The root `tsconfig.json` path aliases
  (`@syndatis-agent/core/*` → `packages/core/src/*`, and server, desktop,
  harness, cli) are for type checking; do not add aliases for other packages.
- **Boundaries:** `pnpm check:boundaries` fails on an import of the private
  package, on a git-tracked file inside it, on a license mismatch (every
  package MIT; only desktop, server-manager and testbench may be private), and
  on confidential names in any text file the repository carries. The name
  patterns come from the gitignored `scripts/boundary-patterns.local.json` or
  `$SYNDATIS_BOUNDARY_PATTERNS`; without either, the script warns that the
  disclosure scan checked nothing.
- **Scratch files:** keep scratch builds, logs and probe output under
  `.synagent/scratch/<task>/` and evidence under `.synagent/artifacts/<task>/`
  in the checkout. Both are gitignored. Do not commit local paths, session ids,
  host names or machine-specific notes.
- **What survives the disk cleanup:** the folder decides. Under `.synagent/`,
  the cleanup never touches `artifacts/`, `deliverables/`, `reports/`,
  `history/` and `notes.md`. It may remove `scratch/`, `logs/` and git-ignored
  build folders once idle (a build tree after a week), so never keep the only
  copy of anything there. A file named `.synagent-keep` protects the folder
  it sits in. Agents get this as a `<file-storage>` block in their system prompt
  (`packages/core/src/services/storage-guidance.ts`).
- **Atomic writes** (a temporary file, then a rename) for state that a torn
  write would break, as the workspace registry and the tray's runtime file do.
- **Errors:** the server's last handler answers a 5xx without its message, so
  give a caller's mistake an HTTP status. In core, throw
  `invalidInput` (400), `notFoundError` (404) or `conflictError` (409) from
  `services/client-error.ts`, and wrap with `withErrorContext` to keep the
  status; the server reads `status` only.
- **Comments** explain why, in one or two lines; no narration of the edit.
- **Docs:** when a change makes a statement in `docs/` or a package README
  wrong, fix it in the same change.

## Further reading

- `README.md`: overview, quick start, clients and configuration
- `docs/creating-workflows.md`: the workflow format
- `docs/knowledge-base.md`, `docs/skills.md`: the knowledge base and skills
- `docs/native-permissions.md`: permission packs and decision review
- `docs/workspace-coordination.md`: the dashboard coordinator, coding agents
  and reflection chats
- `docs/cross-session-messaging.md`: sessions writing to one another
- `docs/hardware-queue.md`: hardware grants for detached workloads
- `docs/jobs.md`, `docs/research-map.md`: scheduled jobs; the map of research areas
- `docs/mesh.md`: connecting instances: knowledge, hardware, remote commands
- `docs/server.md`, `docs/server-self-improvement.md`: deployment, restarts and
  updates from the upstream repository
- `docs/native-coding-profile.md`, `docs/speech-architecture.md`,
  `docs/mobile-release.md`
- Package READMEs: `packages/cli`, `packages/harness`,
  `packages/server-manager`, `packages/vscode-extension`
