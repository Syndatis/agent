# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a TypeScript monorepo containing an LLM Agentic System with 11 packages:

1. **@syndatis-agent/core** - Core agent framework (agents, executors, tools, LLM integrations)
2. **@syndatis-agent/desktop** - Tauri 2 + React client. Single codebase ships as native desktop (Rust shell + Node sidecar), webapp (bundle served by `@syndatis-agent/server`), and Android APK. The Tauri shell is still a de-risk spike — `tauri.conf.json` keeps `productName`/`identifier` `syndatis-desktop-spike` and `bundle.active: false` with an empty icon list — so the frontend ships but desktop packaging does not.
3. **@syndatis-agent/server** - Express.js REST API server
4. **@syndatis-agent/api-client** - Environment-neutral HTTP/SSE primitives and shared wire types used by all clients
5. **@syndatis-agent/session-view** - Shared transcript/session projection model used by desktop, CLI and VS Code surfaces
6. **@syndatis-agent/syndatis** - Private, unlicensed Syndatis integrations and customer-specific workflows
7. **@syndatis-agent/testbench** - Testing and benchmarking tools
8. **@syndatis-agent/cli** - Terminal client for running and observing workflows
9. **@syndatis-agent/harness** - Parametrizable development tools (build, lint, file ops, HTTP) for use in workflows
10. **syndatis-vscode** (`packages/vscode-extension`) - VS Code / Theia extension. Runs chats, workflows and iterated workflows and manages connections/personas/MCP servers against a running `@syndatis-agent/server`, over the same REST + SSE API the desktop app uses.
11. **@syndatis-agent/server-manager** - Tauri 2 tray app that owns the *shared* server on `127.0.0.1:4040`, and manages the API keys in `~/.synagent/api_keys.sqlite`. See "Shared server and adoption" below.

### Important: Harness vs MCP Tools

The **harness** tools (`@syndatis-agent/harness`) are **NOT** for the LLM to call directly. They are programmatic utilities used within workflow definitions for automation (e.g., in entry/exit actions, transition conditions, or custom state handlers). The LLM executes tools via **MCP (Model Context Protocol) servers** that provide abilities. Workflow states declare required `abilities` (e.g., `"file:read"`, `"internet:fetch"`), and the system automatically loads matching tools from configured MCP servers. See the user-local `~/.synagent/mcp.json` for server configurations and ability mappings (there is no `mcp.json` in the repository).

## Common Commands

### Package Manager

- Uses **pnpm** (version 11.9.0)

### Root-level Commands (Turbo)

```bash
# Build all packages
pnpm build

# Lint all packages
pnpm lint

# Clean all build artifacts
pnpm clean

# Run all tests (turbo `test` task — this also runs packages/testbench's live
# verification harness, which builds and exercises a real model endpoint; CI
# uses test:unit / test:integration instead)
pnpm test

# Enforce package boundaries and inspect publishable artifacts
pnpm check:boundaries
pnpm check:publish
```

### Individual Package Commands

#### Core Package

```bash
cd packages/core

# Build
pnpm build  # or npm run build

# Lint
pnpm lint

# Test (single test file)
pnpm test filename.test.ts

# Test with UI
pnpm test:ui

# Watch mode
pnpm test:watch

# Provision the shipped personas/workflows into ~/.synagent.
# Runs automatically on `pnpm install` (core's `install` script).
node scripts/install.js

# Replace already-installed copies with the shipped ones. Without this,
# anything already in ~/.synagent is left untouched, since it may have
# local edits (pinned connection ids, tweaked prompts) — except a copy that
# is unusable as it stands (empty or blank, or JSON that does not parse),
# which a plain install repairs and reports as "Repaired".
node scripts/install.js --force-overwrite

# List installed copies that are missing, broken, differ from the shipped
# ones, or are extra local definitions. Writes nothing; exits 1 if it lists anything.
node scripts/install.js --check
```

Personas live in `packages/core/personas` as `<id>.json` plus a sibling
`<id>.txt` prompt. The id MUST match the filename — `PersonaService.getPersona`
resolves `personas/<id>.json`, so a mismatch makes the persona unloadable while
still listing normally. Prompts install to `~/.synagent/prompts/`, not next to
the JSON, because that is where `promptFile` is resolved from. Both invariants
are enforced by `test/unit/shippedPersonas.test.ts`.

#### Desktop (Tauri)

```bash
cd packages/desktop

# Native desktop dev (Rust shell spawns the Node sidecar)
pnpm tauri dev

# Bundle the web target into packages/server/public/
pnpm build:web

# Android (first-time only). Needs a JDK 17, the Android SDK with an NDK,
# and a rustup toolchain (the apt rustc has no Android targets). None of it
# needs root: a JDK tarball, cmdline-tools + sdkmanager, and rustup with
# --no-modify-path all install under $HOME.
export ANDROID_HOME=$HOME/Android/Sdk
export NDK_HOME=$HOME/Android/Sdk/ndk/26.3.11579264
export JAVA_HOME=$HOME/opt/jdk17                      # wherever the JDK lives
export PATH=$HOME/.cargo/bin:$JAVA_HOME/bin:$PATH     # rustup's cargo before the system one
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
pnpm android:init       # tauri android init + post-processes manifest/network config
pnpm android:build      # produces a debug APK under src-tauri/gen/android/app/build/outputs/apk/
pnpm android:build:debug --target aarch64      # one ABI: much faster for a device build
# No `--` before --target: pnpm 11 forwards it, and the target then reaches cargo
# ("could not find specification for target aarch64"). For a phone, also export
# CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_DEV_STRIP=debuginfo: ~48 MB, not ~370.
# Delete src-tauri/gen/android/app/build/outputs/apk before a release build: Gradle
# rewrites an existing APK in place and leaves the old library's bytes in it (90 MB).
# A release (version bump, tag, APK, GitHub pre-release) is done by hand, step by
# step as in docs/mobile-release.md: CI has no release job.

# The mobile shell in a desktop browser: append ?surface=mobile to the URL
# (or ?surface=desktop on a phone). `src/lib/surface.ts` decides otherwise.

# Unit tests (vitest; jsdom env for component tests)
pnpm test:unit
```

#### Server manager (tray)

```bash
# Tray app in dev, with the window hot-reloading (Vite on 127.0.0.1:1421)
pnpm manager:dev

# Release binary at packages/server-manager/src-tauri/target/release/syndatis-server-manager
pnpm manager:build

# Rust unit tests (supervisor state machine, health parsing, key generation, tray labels)
cd packages/server-manager/src-tauri && cargo test
```

The server it launches must already be built (`pnpm build` at the repo root) — it
runs `packages/server/dist/src/server/main.js`, and the tray says so when that
file is missing.

**Always build it through the Tauri CLI.** `cargo build --release` writes a
binary to the same path that falls back to `devUrl` instead of the embedded
window, producing a "can't connect to 127.0.0.1" window with nothing logged.
`build.rs` warns when the CLI is not driving the build (it keys off
`TAURI_CLI_VERBOSITY`).

The app is launched from a desktop entry, so it must never depend on its
working directory: `paths::resolve_workspace_root` walks up from
`current_exe()` before falling back to the CWD.

#### VS Code / Theia extension

```bash
cd packages/vscode-extension

# Bundle extension host + webviews into dist/ (esbuild)
pnpm build
pnpm watch

pnpm check-types   # tsc --noEmit
pnpm package       # emit a .vsix

# Install into the local Theia as an unpacked plugin directory, then restart.
# Unpacked avoids the DuplicateExtensionError you hit reinstalling the same
# .vsix version, so you can redeploy without bumping the version.
pnpm deploy:theia && systemctl --user restart theia-server
```

Webviews on a networked Theia need `THEIA_WEBVIEW_EXTERNAL_ENDPOINT={{hostname}}`
on the backend — the default `{{uuid}}.webview.{{hostname}}` pattern cannot
resolve behind a bare IP or a Host-rewriting proxy. See the package README.

#### Server

```bash
cd packages/server

# Development
pnpm dev  # uses tsx for hot reload

# Build
pnpm build

# Start production
pnpm start
```

#### Testbench

```bash
cd packages/testbench

# Build
pnpm build

# Run non-tool verification
pnpm nontool

# Run tool verification
pnpm tool
```

#### CLI

```bash
cd packages/cli

# Build
pnpm build

# Run after building
node dist/index.js
# or: alias syndatis-cli='node /path/to/syndatis-agent/packages/cli/dist/index.js'

# List available workflows
syndatis-cli list

# Run a workflow (prompts for connection if not specified)
syndatis-cli run <workflow-name> [--project-folder <path>] [--verbose] [--quiet]
```

Workflows come from the registry (`~/.synagent/workflows/<id>.json`, shipped from `packages/core/workflows/`); a path is resolved against `./workflows`. Connections are stored under `~/.synagent/connections/` (managed via the desktop app's Connection Editor, or directly on disk).

Every server-backed command, `connections` and `personas` included (they no longer write `~/.synagent` themselves), finds its server through `src/lib/server-discovery.ts`: `--server` / `$SYNDATIS_SERVER_URL` as given; `server.runtime.json` once health answers with the pid it names; `127.0.0.1:4040`. If nothing answers it starts one (`--no-start` / `SYNDATIS_CLI_NO_START=1` turn that off): the tray manager when it is built and set to start its server on launch, otherwise `node packages/server/dist/src/server/main.js`, detached, logging to `~/.synagent/logs/cli-server.log`, with a fresh `SIDECAR_AUTH_TOKEN` and `SESSION_SECRET` as the tray gives its own. That token is kept in `~/.synagent/cli-server.json` (0600; never `server.runtime.json`, which only the tray writes) and sent only while health answers with the same boot id. The CLI never stops a server.

### Testing Configuration

- **Framework**: Vitest
- **Environment**: Node.js
- **Execution**: Not repo-wide. `core`, `server`, `syndatis` and `desktop` force sequential runs with `fileParallelism: false` + `maxWorkers: 1` (there is no `singleThread` option on vitest 4); the other packages run their test files in parallel.
- **Type checking**: Separate package-level `check-types` scripts cover source and test configs; Vitest runs assertions only

## Architecture

### Core Classes

#### LLMExecutor Interface

- **Location**: `packages/core/src/classes/LLMExecutor.ts`
- **Purpose**: Unified interface for interacting with LLM providers
- **Key Features**:
  - Tool management (add, list, execute tools)
  - Message history management
  - Streaming support
  - Interrupt handling
  - Token counting and context management
  - File operations

#### LLMAgent Abstract Class

- **Location**: `packages/core/src/classes/LLMAgent.ts`
- **Purpose**: Base agent class with higher-level capabilities
- **Features**:
  - Rate limiting
  - State management
  - Looping execution (`performUntilTrue`)

#### StateMachineAgent

- **Location**: `packages/core/src/agents/StateMachineAgent.ts`
- **Purpose**: Complex multi-step agent workflows
- **Concepts**:
  - States with tools, prompts, and actions
  - Transitions (condition-based, LLM-driven, or error-driven)
  - State parameters for inter-state communication
  - Configurable autonomy levels

### Key Systems

#### Tool System

- Tools are defined with name, description, parameters, and executor function
- Managed by LLMExecutor
- Can be filtered via `ToolFilterResponse`
- A tool can end the model's turn: `Tool.endsTurn: true`, or a result of
  `{ content, endsTurn: true }`. The executor still answers the whole tool
  batch, then returns (`Response.turnEndedBy`) instead of asking the model
  for a follow-up. Workflow transition tools do this, so the next state gets
  its own prompt, history mode and tool set. Before this, an eager model
  could run a whole workflow inside its first state's turn.
- An Operation state's submission tool (`submit_*`, a council worker's `report`)
  ends the turn on success like any transition tool; a failed submission (a
  missing required param) leaves the turn open so the model can fix it. Before,
  the model was asked for a follow-up in a finished state — 33 min of extra
  turns in two weeks, and models kept working there.
- **An interrupt reaches a running tool.** `executeTool` runs each call under
  an abort signal (`lib/tool-abort.ts`, read with `getToolAbortSignal()`) that
  `interrupt()` aborts, chained to the enclosing call's signal, so stopping a
  chat reaches its subagents' calls too. `shell_exec` kills the command's whole
  process group on it (`reapProcessGroup`: SIGTERM, SIGKILL after 2 s) and
  answers `interrupted: true` once the group is gone (a killed child closes
  its pipes before it finishes exiting, so answering at `close` returned with
  it still alive on a loaded CI runner); an MCP tool call is cancelled (the SDK sends
  the server `notifications/cancelled`) and fails as "was interrupted", with
  no reconnect-and-resend. Before, an interrupt aborted only the model
  request: a subagent's `for … llama-bench` loop ran on after its chat read
  idle (session `sess_1000000000000_00000000`).
- Loop guards live in `BaseLLMExecutor.executeTool`: an exact-repeat guard
  (same tool, same arguments, same result) and a same-tool streak nudge
  (one non-read tool called 10+ times in a row, each answered with a short
  acknowledgement — the signature of a model retrying a call that never
  executes). A state visit is also capped at `DEFAULT_STATE_TOOL_ROUND_LIMIT`
  automatic tool rounds.
- **A repeat the guard has refused and let through once ends the turn**
  (`REPEAT_RELEASES`): six runs, two refusals, let through, six runs, two
  refusals, then the turn ends (`Response.loopGuardStopped`). The call's count
  starts over, so nothing is barred for good. A persona subagent whose turn
  was ended so gets one "finalize now" prompt, and a second stop fails the run
  with its partial output. Before, the guard let the call through for ever,
  and the runner nudged the model back into the loop: the ad-hoc workflow
  validator re-sent one `fs_read` 1,463 times in 55 minutes
  (`sess_1000000000000_00000000`). Persona subagents still have no round cap
  (a reviewer may need hundreds of calls); the validator alone gets 40 rounds
  and 3 turns, after which the run proceeds on the static checks.
- **Timings do not hide a repeat.** A tool names the top-level fields of its
  JSON result that change between identical runs (`Tool.volatileResultFields`;
  `shell_exec`: `elapsed_ms`), and the guard compares results without them.
  The result, the transcript and what the model sees keep them. Nothing else
  is stripped. A different `shell_exec` command counts as possible progress,
  like an edit, so a check re-run after a shell edit starts its count over.
  Before, fourteen identical `git log; cat README.md` calls in a row never
  reached a nudge: each `elapsed_ms` differed (SACB baseline, 2026-11-21).
- `fs_read` fills in a missing bound: `start_line` alone reads 400 lines,
  `end_line` alone reads from line 1, and a range that stops early names
  `next_start_line`. It refused `start_line` alone, which is what that
  validator kept sending.
- **A full disk is named**: `SQLITE_FULL` / `ENOSPC` reaching the last error
  handler (`server/errorHandler.ts`) answer 507 `STORAGE_FULL` with a message
  saying so, not "An internal server error occurred." (2026-11-09, 2.7 GB free
  on the root disk; journald drops lines while the disk is full).
- **The user sees when the executor steps in.** A long result saved to a file
  (`tool_response_truncated`), a compaction, a loop guard's warning or refusal
  and the round limit (`executor_notice`, `BaseLLMExecutor.notice`) all reach
  the transcript as notices, from chats, workflows and persona subagents
  alike (`lib/run-notices.ts` words them). Before, the guards changed what
  the agent saw and nothing showed it.
- **Errors are reported once, live.** `isEphemeralEvent` keeps `error` events
  and notices marked `ephemeral` (a server restart cut a turn short) out of
  every stored transcript, coding sessions included. The projection no longer
  raises a session's stored error as the banner when its log is replayed. A
  run a restart cut off closes as `interrupted`, without a stored failure line.
  Before, a Codex failure and every "interrupted" closure replayed on each
  reopen, and a failure showed twice (banner and flow).
- Streaming stall watchdog (`OpenAILLMExecutor.doExecPromptStreaming`): a
  stream that goes quiet is aborted and retried as `[STREAM_STALL]`. The
  first token gets a longer allowance than later ones, and that allowance
  depends on where the endpoint is (`lib/endpoint-locality.ts`): a local or
  LAN model may prefill for ten minutes, a hosted gateway gets two — one that
  has sent nothing for that long is down. **The SDK swallows our abort**: the
  OpenAI stream iterator treats an abort on the signal we passed as the
  caller's own and ends without throwing, so the executor checks `stalled` /
  `upstream.aborted` after the loop and raises. Before it did, a stalled
  gateway read as an empty completion (retried three times at ten minutes
  each) and a user interrupt ended as a blank idle turn. The retries of an
  empty completion and of a stall go out as `PromptExecutionError`, which
  `ChatSession` mirrors as `prompt_execution_error` so the transcript shows
  them; `progress` events are not rendered anywhere. An error a gateway
  sends **inside** the stream reaches us with no HTTP status (the SDK raises
  an SSE `error` as `APIError(undefined, error)`), so it is retried only when
  it names a server error (`lib/provider-errors.ts`: `type`/`code`
  `server_error`, or the word in its message). Before, OpenCode's "[server_error]
  tool call stream state is inconsistent" ended a whole stage on one frame
  (2026-11-05).

#### Parallelism: where concurrent work comes from

An audit of two weeks of sessions (2026-09-09 → 23) found 96% of active time
inside delegations and almost all of it waiting on sequential model round
trips, not on tools. Three mechanisms run work side by side; each has a trap.

- **`parallel: true` Foreach** (`StateBasedAgentFactory.createForeachState`):
  runs the worker subgraph once per element as a child agent from a snapshot
  of the params, sharing workflow memory. Width = min(the connection's
  `maxParallel`, the state's `maxParallel`); it is a **pool** — the next
  element starts when any finishes (barrier batches idled on the slowest).
  It needs a connection to size from: the state's `connectionId`, else the
  workflow's `defaultConnection`. **Every spawn path must pass one** —
  persona-launched workflows got none until 2026-09-23 and ran every
  "parallel" loop serially without a word (`workflow-spawn.ts`,
  `workflow-tools.ts`, the `delegate` path). Elements are named
  `<graph>__foreach_<gateway>#<i>`; a state on its own connection inside one
  labels its executor `<element>:<role>` (`roleLabelForConnection`), and the
  transcript projection files those events under the element.
  adversarial-review's angles run this way.
- **ParallelSubagents** state (research-council's `explore`): workers
  `<state>__<label>`, always concurrent.
- **`run_subagents`** (subagents plugin): several persona assignments at once,
  up to 3 and the narrowest involved connection's `maxParallel` (unset = 1).
  They share one working directory, so each runs **read-only**
  (`RunPersonaSubagentOptions.readOnly`): no `fs_write`/`fs_edit`/
  `shell_exec`/`replace_symbol`/notes writes/delegation, and no workflow whose
  abilities could write (`workflowCanWrite`). Knowledge-base writes stay.
  Concurrent runs of one persona each get their own transcript box (events
  carry run ids); boxes hold their order while runs overlap.

#### Dashboard: every task across the projects

`services/TaskDashboard.ts` (server), `/api/dashboard`, and
`components/TaskDashboard.tsx` + `DashboardTimeline.tsx` (desktop), opened by
the sidebar's **Dashboard** command. It replaced "Project overview": a
project's overview is its row under Projects.

- **A task is a top-level session and everything it spawned** (parent links
  walked up through the store). A coordinator chat is not a task; what it
  launches are tasks of their own.
- **Pause** interrupts the task first, so it does not react to its delegates
  stopping by relaunching them, then everything still running under it, and
  stores where each delegate stood (`task_pauses`). **Resume** sends the task
  that record plus an optional note: the nudge that used to be written by hand
  after each restart. A message the user writes to a paused task clears it.
- **A stopping server records its running tasks the same way**
  (`SessionManager.shutdown` → `recordRestart`, reason `restart`), so after a
  restart they wait under Paused with a Resume button.
- **Get status** has the default connection's model (`requestOneShot`) report
  from a digest of the task's recent conversation and steps and of what runs
  under it. The task is not touched. One request per task at a time.
- **Timeline**: `session_activity` holds, per session, the 5-minute buckets it
  had events in, written with each event batch. Events stored before it existed
  are filled in once, in the background (`backfillActivity`). **Git pushes**
  come from git's own record: a push logs "update by push" in the
  remote-tracking ref's reflog (`git-pushes.ts`). A push is credited to the task
  active in that repository within 30 min of it. **Upkeep runs**
  (`MAINTENANCE_WORKFLOWS`: knowledge consolidation) come marked
  `maintenance` and stay out of the timeline, and of push credit, unless the
  "Maintenance (N)" toggle is on: the first weekly pass started 25 runs in a
  night and buried everything else.
- Built from live sessions plus transcript-free store reads
  (`listSessionHeads`): ~0.1 s, where the workspace overview takes ~3.5 s. The
  coordinator's per-turn context uses it too.
- **The dashboard chat** is a coordinator filed under General, working in
  `~/.synagent/dashboard` rather than any project's directory; its id is kept
  in `app_state`. Coordinator tools gained `workspace_tasks`,
  `workspace_pause` and `workspace_resume`.

#### Moving a chat to another connection

`PATCH /api/agent-sessions/:id/connection {connectionId, model?, note?}`
(`SessionManager.switchChatConnection`); "Change Connection" in the desktop
session bar and "Change connection" in the mobile Info tab
(`components/ConnectionSwitcher.tsx`). The new connection goes into
agent_config and the loaded chat is dropped, so its next use rebuilds it from
its saved history on the new connection; clients reconnect their stream on
their own. **A running chat is moved too**: its turn is stopped and saved
(`ChatSession.settled`, 60 s, else 409 and nothing changes), and it is sent a
note naming both connections and the user's `note`, and carries on. Coding
delegates it started keep running on their own providers. Before, a chat was
refused mid-turn, which is exactly when a model that has run out of credit
leaves it (StepFun, 2026-10-12; OpenCode Go, 2026-10-25).

#### Chat goals

`sessions/chat-goal.ts` (rules, tools, prompt, reminder),
`services/goal-driver.ts` (reminders), `PUT /api/agent-sessions/:id/goal`,
`components/GoalControl.tsx` (the pill in a chat's header).

- A **top-level** chat can carry a goal: `on`, `paused`, `aborted`,
  `realized`, or none (`off` clears it). Stored in `chat_history.goal`, shown
  in the snapshot metadata, changes go into the transcript as `goal_updated`.
  On a native chat the rest of this list applies; on Claude Code or Codex see
  the last item.
- **While it is on** the chat has `goal_met` / `goal_unreachable` (removed
  otherwise, `executor.removeTool`), and its system prompt states the goal.
  `goal_unreachable` is for a hard blocker only, and needs the blocker and
  the alternatives considered. A decision is never a blocker: the prompt,
  the reminder and the tool all tell the model to decide (consulting
  subagents or planning if useful) and carry on rather than ask.
- **Reminders**: when the chat comes to rest it is reminded 15 s later, not
  while it is busy, stopped (`stoppedAt`, lifted by its next turn), paused on
  the dashboard, or waiting on something it started. A sweep every minute
  picks up goals after a restart.
- **Loop guards**: 3 reminders in a row answered without a tool call, or 5
  failed turns in a row, pause the goal with the reason; failures back the
  reminders off (1, 3, 9 … 30 min).
- The dashboard shows each task's goal; the coordinator can set one
  (`workspace_goal`).
- **A Claude Code or Codex chat's goal is the CLI's own** (`sessions/coding-goal.ts`,
  `CodingSession.setGoal`; `ChatGoal.agent` says which). Every client offers it, the
  moves cut down to what that CLI does (`goalMoves(goal, agent)` in session-view).
  - **Claude Code** (2.1.322): the goal goes as the message `/goal <text>`, which sets a
    stop check and starts a turn; `/goal clear` ends it. Both are messages, so a chat
    mid-turn refuses them (409). After each turn a small model checks the condition: a
    "not met" verdict sends the agent back to work (shown as "Goal not met yet: …"),
    and after 9 in a row the CLI ends the turn anyway, goal still set (a warning
    notice). A met or impossible verdict never reaches the SDK stream (`active_goal`
    goes to stdout only under `CLAUDE_CODE_REMOTE`), so the server reads it from the
    session transcript after each run: the last `goal_status` attachment, the record
    the CLI itself restores a goal from. No pause, no reminders.
  - **Codex** (0.171–0.172): the goal is the thread goal, and runs go through
    `codex app-server` (below), which owns the thread while a run lives. A change made
    from any other process is refused then ("thread … already has an active writer"),
    which is why pausing mid-turn used to fail with "request failed"; it now goes through
    the run's own process (`CodingInput.codex`). With no run live, pause/complete/clear
    go to a short-lived app-server, and turning the goal on starts a run that loads the
    thread and sets it (`startGoalRun`; a chat with no thread yet gets one). While the goal
    is active the app-server starts each next turn itself, so no continuation prompt is
    sent; the GoalDriver only starts a goal run when none is live (a run ended with the
    goal still on, a restart). Codex's own changes (complete, blocked, a budget) arrive
    live (`coding_goal`). Codex marks it complete or blocked itself (blocked reads as
    paused). No abort. A `/goal` typed into a Codex chat is read by the server
    (`parseGoalCommand`: text, `clear`, `pause`, `resume`): the app-server does not parse it.
  - A `/goal` command goes to Claude Code as written: no TODO digest or skills appended,
    which would become part of the condition.
  - **Every goal change reaches clients.** A quiet change (a stop's hold lifted) goes out
    as `goal_updated` with `silent: true` (no line in the flow), and the end of a replay
    (`replay_complete`) carries the goal as the session holds it; opening a CLI chat
    re-reads it from the CLI (`refreshOnOpen`). Before, a lifted hold sent nothing and
    clients kept showing the replayed state.

#### Queue and steer: messages to a busy chat

`sessions/delivery-queue.ts`; the message route's `delivery`; projection
`state.queued`. A busy chat (native, Claude Code, Codex) takes a message instead
of answering 409: `queue` (the default in the clients) delivers it when the chat
comes to rest, as a turn of its own; `steer` puts it into the running turn.
Workflow runs still refuse.

- **Native**: `LLMExecutor.steer` holds it, and the next tool result carries it in
  an `<urgent-user-message>` block saying the user sent it while the agent worked
  (`steeredMessageText`); a tool that ends the turn does not carry it, nor does a
  nested turn (a workflow run on the chat's executor by `run_adhoc_workflow` or
  `delegate`: its history is put back afterwards, so the chat would never read it);
  the tool call that ran it carries it. A steer the turn ended before carrying, or
  one with files, is queued.
- **Claude Code**: the SDK's message priority, pushed on the live run's input:
  `next` is read after the next tool result in the same turn, `later` runs as its
  own turn after this one (checked live on the bundled CLI 2.1.322). The CLI echoes
  neither, so the runner reports them delivered (`coding_delivered`) at the next tool
  result / at the result. What the CLI holds cannot be taken back (`cancellable: false`).
- **Codex**: `turn/steer {expectedTurnId}`; the protocol has no queue request, so a
  queued message waits in the runner and starts the next turn, as the TUI does.
- Events: `message_queued` (again with the same id when its mode changes),
  `message_unqueued` (`cancelled`, `stopped`, `failed`), and the delivered message as
  `message_user` with `queueId`, `delivery` and `from`. `DELETE /:id/queue/:queueId`
  takes one back. **Stopping the chat hands the queue back unsent** (a notice quotes
  each), as Claude Code's TUI puts queued text back on Esc; a message sent after the
  Stop, while the run winds down, goes out once it has.
- A Codex run in a working directory that is gone fails the run (`Could not start
  Codex (ENOENT)`): the spawn error had no listener and took the whole server down.

#### Reflection chats

`services/reflection.ts`, `POST /api/agent-sessions/:id/reflect`, `GET /:id/reflections`.
A native chat opened ON another session (`agent_config.reflectionOf: {id, title}`,
filed and working where that session is, on the default text connection) to talk
about it at a meta level. Its tools: `reflect_status` (the session now: status, goal,
queue, a question it waits on, what runs under it), `reflect_history` (its whole stored
log, paged with `before_seq`/`after_seq`, filtered by `types`/`search`, one event whole
by `seq`; lines start `#seq`), `reflect_nudge` (queue or steer a message into it, or
start a turn when idle, marked `from: 'reflection'`; the prompt says only when the user
asks). Each turn it is given the session's current state. Resume re-attaches all of it.

#### Server memory: what a session keeps loaded

The API server ran out of JavaScript heap after 20 hours (2026-10-16): every
loaded session held its whole event log in memory, serialized it again on
each save, and nothing ever left memory. Now:

- **Events are stored one by one as they happen** (`session_events` table in
  the chat database: session, seq, type, event JSON; `EventJournal` batches
  appends every 500 ms and on each save). Nothing is capped or truncated: the
  store keeps every event, a delegate's full tool calls and results included
  (in the parent's log too). A legacy `event_log` column is moved into rows
  the first time its session is touched, then cleared.
- **Memory keeps a recent tail** (`SESSION_MEMORY_EVENTS` 5,000 /
  `SESSION_MEMORY_BYTES` 16 MiB per journaled session), and never drops an
  event the store does not have yet (`markPersisted`). A client opening a
  session is replayed the older part from the store, page by page, then the
  tail; live events wait until the replay has caught up, so nothing arrives
  out of order. **The end of the replay (`replay_complete`) carries the
  session's status**, and every client applies it: a replayed log cannot say
  it (a failed turn's `error` is not stored), and a client that reduced the
  replay before its snapshot arrived showed a running chat as idle — composer
  open, no stop button. **A workflow session's status is its run's**
  (`WorkflowSession.status` reads the manager, as its snapshot does): it was
  set to `running` when the session was built and never changed, so every
  client showed a finished or revived run as running, the dashboard counted
  it, and the message route refused every iterative workflow with 409. The
  route and `workspace_send` now ask `Session.messageRefusal()`: an iterative
  run takes a message while it waits for one, any other run refuses it. Resume loads the tail; `settleInterruptedTurn` reads every
  run start/finish from the store (a cut-off run's start can be long out of
  the tail); `session_history` reads the store plus whatever is not written
  yet. A failed or stopped chat turn also stores `turn_ended` (its `error`
  is not stored), so a resume does not mistake it for a turn a restart cut off.
- **Clients open sessions in outline** (`/stream?outline=1`,
  `sessions/replay-outline.ts`): every finished subagent run comes as its
  start and its end, the end marked `collapsed: {fromSeq, toSeq}` (inside the
  event: an id-less marker beside it was given the previous event's seq by the
  client and dropped as a repeat), except the latest run
  (and any still going), which come whole; tool results and long string
  arguments over 4,000 characters come cut, marked `truncated: {length, seq}`.
  The skipped steps are left out in SQL by their indexed `type`, so their text
  is never read. A run's box loads its steps on demand
  (`GET /:id/runs/:runId/events?from=&to=`, the newest 4,000) and projects
  them on their own (`projectRun`); a cut result is read whole from
  `GET /:id/events/:seq`. The largest chat (248k events, 437 MB, 99% inside
  runs) opens as 970 events. Desktop and mobile ask for it; the VS Code view
  and the CLI still replay whole.
- **And at a window** (`&window=<turns>&windowEvents=<max>`, default cap 1,500):
  a fresh open (no Last-Event-ID) replays the last few user turns, no more than
  the cap (starting at a turn where it can), after a `replay_window {fromSeq}`
  event; the projection keeps `earlierBefore`, and `GET /:id/earlier?before=&turns=`
  returns the turns before, as an outline, with `more`. Outline alone did not help a
  Codex chat: 19,359 events (10.7 MB) with no subagent runs to collapse, minutes on a
  phone; its last 3 turns are 803.
- **The snapshot carries no `messages` when the session has an event log**
  (`metadata.hasEventLog`; `metadata.messageCount` says how many were left
  out), and the session list (`GET /api/agent-sessions`,
  `SessionManager.listSessions` → `Session.getHead`) never carries them.
  Clients rebuild such a session from its stream and threw them away
  (`seedFromSnapshot`), yet they were 11.2 MB of an 11.2 MB snapshot and the
  list sent every live session's (13.5 MB for seven). A legacy session with
  no log still gets them, provisional turn included. Server code that needs
  the history asks the session: `recentMessages(n)`, `lastAssistantText()`,
  both ending with a running chat's turn so far (the coordinator's
  `workspace_session` reads what a chat is doing now).
- **A coding session announces its status when it changes**: one after every
  event put 25,000 identical "running" events into a delegate's log. It saves
  2 s after an event, not 250 ms.
- **Idle sessions leave memory** (`SessionManager.unloadIdleSessions`, swept
  every 5 min from `main.ts`): nothing in flight (`Session.isQuiescent`), no
  client attached, no running child, 30 min without activity — saved
  (`flush`), shut down, dropped; `getOrResumeSession` rebuilds it. The
  `input`, `compact` and `interrupt` routes resume rather than 404. The
  in-memory list (`GET /api/agent-sessions`) no longer shows such sessions;
  clients merge it with the stored history.
- **`dev:web`** runs `concurrently --kill-others-on-fail`, so a crashed server
  takes Vite down and systemd restarts the service (before, Vite kept it
  "active"). The heap limit is Node's default: a larger one interfered with
  the memory checks that gate loading the big models.

#### External coding sessions (Claude Code, Codex)

`packages/server/src/sessions/CodingSession.ts` + `services/coding/runner.ts`.
A chat whose provider is `claude-code` or `codex` drives that CLI rather than
an executor. Claude Code runs through the Agent SDK's `query()` over a
streaming input (`CodingInput`).

- **Codex runs through `codex app-server`** (`services/coding/codex-app-server-run.ts`),
  one process per run, JSON-RPC over stdio: `thread/start` or `thread/resume`, then
  `turn/start` per message; steps map to the names `codex exec` used
  (`command_execution`, …); approval requests go to the user's permission handler.
  The run ends 3 s after a turn when nothing waits and the app-server starts no turn
  of its own. Nothing may start a turn before `thread/resume` has answered: a turn
  asked for earlier gets "thread not found". `SYNDATIS_CODEX_TRANSPORT=exec` brings
  back `codex exec --json` (tests that fake exec's output set it). This machine's
  server reads `SYNDATIS_CODEX_BIN` from `packages/server/.env` (gitignored).

- **A run can outlive a turn.** When Claude Code starts background work (an
  `Agent` with `run_in_background`, a background shell, a Monitor), the run
  keeps the CLI's stdin open. In print mode the CLI **kills** background tasks
  10 minutes after stdin closes (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`,
  reported as "stopped by user"), and a finished task reports back by starting
  a turn of its own, which also needs the input open. Before this, a
  one-message input closed stdin after the first result, and every background
  reviewer died at the 10-minute mark (session `sess_1000000000000_00000000`).
- What is in flight comes from the **Stop hook's `background_tasks`**, Claude
  Code's own answer to "done, or waiting for background work to wake it". The
  run ends at a result with nothing left. If every awaited task has reported
  and no turn follows within 60 s, the input closes anyway: a task started by a
  subagent that has since finished wakes nobody.
- **Wakeups are fired by the runner.** Claude Code fires a due
  `ScheduleWakeup` / `CronCreate` wakeup only when it receives input. Driven by
  the SDK it never receives any while idle, though the tool tells the model
  "the harness re-invokes you". The runner reads `session_crons` from the Stop
  hook (`services/coding/cron.ts` computes the fire time), keeps the run open,
  and when one is due sends a `shouldQuery: false` tick (`CodingInput.tick`).
  The CLI then fires its own copy, once. Submitting the prompt as well ran it
  twice. If no turn follows three ticks, the prompt is sent. A tick's empty
  result is not a turn. Seen in `sess_1000000000000_00000000`: a delegate
  waited an hour and a half on a wakeup that never came.
- **An unattended run does not wait on watchers for ever.**
  `CodingSession.endIdleRunsAfter` (20 min for `run_coding_agent` delegates):
  when a turn ends with no wakeup scheduled and only Monitors left, the run is
  ended after that long with nothing happening, its Monitors stopped. Claude
  Code reports a Monitor to the Stop hook as type `shell`, like real background
  work, so Monitors are recognised from their own tool call and result. A real
  background job still keeps the run open.
- Between turns the session reads `completed` (so the composer unlocks) while
  the run stays live. A new message goes **into the same run**
  (`CodingInput.push`) rather than starting another. A task waking the agent
  flips it back to `running` (`coding_turn_start` / `coding_turn_end`, internal
  runner → session events). A server restart while background work was in
  flight is reported as `interrupted`, naming the work.
- **Where a run starts.** `run_coding_agent` (a chat delegating to Claude Code
  / Codex) runs in the `directory` the call names (a worktree), else the
  calling chat's working directory, else the project's `defaultDirectory` —
  never the server's own cwd (`codingDelegateDirectory`). That fallback put
  every delegate from a chat without a directory into this repository. The
  VS Code extension opens a scoped chat in its project's default directory
  before falling back to its workspace folder (which in code-server is this
  checkout), and `workspace_launch` defaults to it too.
- **Read-only means no shell on Claude Code.** `run_coding_agent` and
  `workspace_launch` default to `read-only`, which gives Claude Code
  `CLAUDE_READ_ONLY_TOOLS` (Read, Glob, Grep) and nothing else, while Codex
  still runs commands in a read-only sandbox. A Claude Code assignment that must run a
  command (tests, a build, git, gh, curl) needs `workspace-write`, with "do
  not change files" in the instruction if that applies. The tool descriptions
  say so, the run's box reads "read-only, no shell", the session opens with a
  notice, and the tool result carries `access` (plus `accessNote` for
  read-only Claude Code). On 2026-11-08 four delegates sent to verify
  changes or probe tools that way could only report what they could not run.
- **At any depth.** `childHost` passes `runCodingAgent` / `codingModels`
  down, so an orchestrator run as a subagent, or a coder under it, can start
  a Codex / Claude Code session; a nested call runs in the child's working
  directory unless it names one. A read-only run (`run_subagents`) keeps the
  capability but is refused `workspace-write`. Before, it stopped one level
  down, and the orchestrator's prompt never mentioned it, so it was never used.
- **Claude Code and Codex start each other** (`services/coding/delegation.ts`,
  `SessionManager.codingDelegator`). The knowledge bridge gives every Claude
  Code and Codex run `coding_agent_start`, `coding_agent_wait`,
  `coding_agent_stop` and `list_coding_models`, and its instructions say so.
  The child is a delegate like `run_coding_agent`'s: a session of its own
  under the caller (`parentSessionId`), in the caller's TODO, its prompts
  approved, its steps in a box in the caller's transcript, given the
  guidelines and knowledge-base entries that fit. Unlike it, the start returns
  at once, and `wait` blocks up to 10 minutes per call: the bridge's calls get
  11 (Claude Code's MCP `timeout`, Codex's `tool_timeout_sec`, which was 120 s).
  Stopping the caller stops its children (`CodingSession.onInterrupt`). A
  chain is capped at depth 2 (`codingDepth`, stored) and a caller at 3
  running children. A read-only caller starts read-only children only.
  Before, the only way was to run the other CLI from a shell, which no session
  list, knowledge base, rule or TODO ever saw.
- **What a run is on.** `run_coding_agent` takes `model` and `effort`;
  `resolveCodingModel` (`services/coding/models.ts`) maps what was asked for
  (`astra`, `xHigh`) onto the CLI's own catalog (`gpt-6.2-astra`, `xhigh`) and
  refuses an effort the model lacks, naming the choices. `list_coding_models`
  lists them, and `list_subagents` names the coding agents and their models:
  asked for "an Astra xHigh session", a chat searched personas, the base and
  the repo for "Astra" and never found that it is a Codex model. A
  delegation that names no model runs Codex on `gpt-6.2-sol`
  (`DEFAULT_CODING_MODELS`); one that names no effort runs Codex at `high`,
  "astra" included (`DEFAULT_DELEGATE_EFFORTS`, `resolveDelegateModel`; a
  model without `high` runs at its own default).
- **Claude Code runs the CLI the Agent SDK bundles, not the installed one**
  (`claudeCodeVersion` in the SDK's package.json), and its aliases
  (`opus`, `fable`) resolve to whatever models that build knew. On SDK
  0.3.199 every delegate ran Opus 4.8 while the installed 2.1.294 offered
  Opus 5.5 and Fable 5.1. Keep `@anthropic-ai/claude-agent-sdk` (server, cli)
  in step with the CLI; `.claude/claude-models/supported.mts` lists a build's
  models. Codex is discovered from the installed `codex` binary.
- **Long reports.** `run_coding_agent` saves the report under the CALLER's
  `.synagent/reports/` (the agent may have run in a checkout the caller cannot
  read) and returns a report over 30,000 chars as its start plus `savedTo`.
  And `captureToolResult` saves each long multi-line string of a spilled
  result as its own text file (`_textFields`): pretty-printed JSON keeps a
  string on ONE line, so a line-range read of a 150 KB report returned the
  whole line, which was spilled again. A chat looped on exactly that
  (session `sess_1000000000000_00000000`).
- **Codex escalates GPU commands.** Its sandbox (bubblewrap) mounts a `/dev`
  of its own with no `/dev/kfd` or `/dev/dri`, so every ROCm, Vulkan or
  rocprofv3 command failed inside it, and delegates filed "Codex cannot use
  the GPU" as a finding. A command run with
  `sandbox_permissions="require_escalated"` runs outside the sandbox and opens
  both (codex-cli 0.163, 2026-10-24); `CODEX_GPU_INSTRUCTIONS` in `runner.ts`
  tells delegates so, next to the SSH/network escalation guidance. Listing the
  device nodes as `writable_roots` crashes the sandbox instead.
- **Sharing a directory is allowed.** Two coding sessions in one checkout get
  a transcript `notice`, not a refusal: the lock left sessions unresumable
  while an unrelated long run (a benchmark in a worktree it merely started
  from) held the directory.
- **Subagent messages carry `parent_tool_use_id`.** They become `subagent_*`
  events with `runId` = the `Agent` call's id and `personaId` =
  `subagent_type`, so the transcript nests them in their own box. Relaying
  them as the parent's own steps made a background reviewer's work look like
  the parent carrying on after it had said it was done. `forwardSubagentText`
  is on, so the box has the subagent's text as well as its tool calls.
- **Claude Code's own subagents are briefed like our delegates**
  (`services/coding/subagents.ts`). A subagent started with the `Agent` tool
  reaches the knowledge tools through the parent's lease, but it never sees the
  parent's system prompt, and `withGuidelines` ran only for `run_subagent` /
  `run_coding_agent`. So no rule, knowledge instruction or guideline could
  reach the six background subagents of `sess_1000000000000_00000000`. Now a `SubagentStart` hook gives each one the
  rules, the knowledge instructions, a TODO line ("the plan is your
  parent's") and the skills catalogue. A `PreToolUse` hook on `Agent` (runs
  that may write only) appends the guidelines and relevant knowledge that fit
  the prompt, and the skills selected for it. The guidelines are picked by the
  default text connection's model, or by keyword matching when there is none.
  What was added shows as a notice in the subagent's box. **Under
  `permissionMode: 'auto'` a hook that changes a call's input must also allow
  it**: the classifier reviewed the input as the model wrote it, so without
  the allow it refuses the call and tells the model to send it again (CLI
  2.1.322). The hook allows a call only when it changed the prompt. The
  subagent's own tool calls are still reviewed. `SubagentStart` is told the
  agent's id and type, never its prompt, so per-assignment text has to go
  through the `Agent` call.

Code navigation: `find_symbol` / `referencing_symbols` directory scans parse
only files whose text contains the name (a whole-llama.cpp scan: 57 s → 0.4 s,
identical results) and stop at 45 s with `truncated: true`.

#### Knowledge Base

- **Docs**: `docs/knowledge-base.md`. Code: `packages/core/src/services/knowledge/`,
  plugin `packages/core/src/plugins/builtin/knowledge-base/`.
- A shared, persistent store of claims filed by `type / subtype / topic`, kept
  in Grizabella (the user's tri-layer memory engine) through its MCP server,
  spawned as `grizabella-mcp` on first use. Entries are versioned by
  supersession; contradictions the evidence cannot settle become one flagged
  `conflict` entry the user is asked to decide.
- **Scopes.** Every entry is `global`, `project` or `task`. Knowledge ABOUT a
  public project is global (how llama.cpp works is true for everyone);
  `project` scope is for what is only true inside one of the user's own
  projects. A query returns global plus the reader's own project and task —
  never another project's. The scope comes from the session's project/task,
  published per turn by `runWithWorkspaceScope`, the way the working directory
  is. Deleting a task or project destroys its knowledge and re-files its
  sessions; the purge runs first and a failure aborts the deletion, since ids
  come from names and a recreated project would inherit the old entries.
- Abilities `knowledge:read` / `knowledge:write` / `knowledge:curate`; the
  protocol ("query before relying, record after") rides the system prompt of
  every chat and persona subagent carrying the plugin. `knowledge-consolidator`
  is the maintenance workflow, run on a schedule (below).
- **Agents read only what is relevant** (details in the docs): a question
  returns entries above a calibrated relevance floor (0.74), looking wider when
  other projects' entries crowd the nearest; unfiltered `kb_query` /
  `kb_topics` return the reader's own knowledge plus a map of the rest by area.
  `kb_add` files under the session's project unless told `global`, and refuses
  a global entry naming a local path, session or LAN host.
- **Answers are small** (two weeks to 2026-10-24: KB tools returned 11.3 M
  tokens, and 43 answers of 64–85 KB were refused by Claude Code outright).
  `kb_query` hits are brief (id, `type/topic` path, title, scope, confidence,
  relevance, a 160-character excerpt; `strong` at 0.80), 6 by default and 12
  at most, dropping hits more than 0.05 below the best; `kb_get` (`ids`, up to
  10) reads them whole. Writes acknowledge `{ok, id, path, …}`, never the
  entry. `activity_query` lists, `activity_get` reads one. The knowledge MCP
  bridge cuts any answer over 40,000 characters (`truncated`, a hint), keeping
  it JSON.
- **What is on file is kept in memory** (`services/knowledge/MetadataCache.ts`,
  between the base and its store): one metadata row per entry, read once
  (`find_objects` with `properties`, Grizabella 0.8.1; an older engine sends
  whole rows), kept current by every upsert and delete the base makes, re-read
  after the engine reconnects (`connectionEpoch`) or a write fails. The topic
  index, `topics()`, `scopeSummary()` and consolidation read it. Each used to
  fetch every row (36 MB over stdio, 10–16 s during which the engine answered
  no one else), the prompt index once a minute per scope; one such answer hit
  the MCP SDK's 10 MiB stdio cap and took the engine down on 2026-10-23.
- **Writes are checked** (`services/knowledge/taxonomy.ts`,
  `KnowledgeBase.addChecked`): `type` from eight (`library, tool, api,
  hardware, convention, project, dataset, record`), no `subtype` on any
  agent-facing tool (stored as `general`; older entries carry theirs as a
  `subtype:<x>` tag), a near-miss topic pointed at the existing one, content
  ≤ 4,000 characters, and a `kb_add` that repeats a visible live claim at
  relevance ≥ 0.92 refused with `duplicateOf` (override: `distinct_from` +
  `difference`, kept on the entry); 0.85–0.92 is filed with `related`.
  `record` (dated measurements, run results) is task-scoped and kept out of
  claim answers (see "Reuse is fixed at retrieval" below).
  `KnowledgeBase.add` is the unchecked path (owner, internal writers,
  `migrate-taxonomy-cli.js`). In October 2026: 1,059 paths for 2,685 claims,
  and 54% of adds next to an older entry at 0.85.
- **The protocol is short and about writing** (`KNOWLEDGE_PROTOCOL`, ~340
  words): querying first was already the norm (363 of 376 sessions), what went
  wrong was what got written. Persona prompts name the base in ONE step of
  their method (`shippedPersonas.test.ts`). **A coding delegate reads it
  once**: Claude Code in the system prompt (`withClaudeKnowledge`), Codex at
  the head of its input. The bridge declares no MCP `instructions` (Claude
  Code 2.1.294 shows them cut at 2,048 characters, Codex 0.163 never), and
  `run_coding_agent` adds no preface; a delegate used to get it three times.
- **Consolidation runs on a schedule** (`services/knowledge/consolidation.ts`,
  server `services/KnowledgeConsolidation.ts`). A nightly sweep (03:00, no
  model) pairs live claims at relevance ≥ 0.85 that one reader can see
  together, incrementally, into clusters stored in
  `~/.synagent/knowledge/consolidation.json` (`GET /api/knowledge/duplicates`).
  A weekly pass starts `knowledge-consolidator` on the unreviewed clusters, one
  run per project/task they belong to (a run sees only its own scope), filed
  there. Two failed runs in a row stop the pass (the connection, not the
  clusters: the first one started all 25 against a gateway answering 429).
  Never swept: nothing at startup; a missed night is caught up after a
  restart. `SYNDATIS_KB_CONSOLIDATION_DISABLED=1` switches it off; every
  vitest config that can start the server sets it. Before, the consolidator
  had never run and the base reported 0 conflicts.
- **Engine floor: Grizabella 0.8.1.** Earlier engines never compacted the
  vector tier: 3.2 GB of manifests for 25 MB of vectors, 184 ms per search,
  one write in ten stalled 30 s. An upgrade needs `grizabella-maintain compact`
  and `rebuild-graph` with the server stopped (`docs/knowledge-base.md`).
- **Two views.** Agents read it through their tools, scoped to their session.
  The user reads it through `/api/knowledge`, which is NOT scope-filtered —
  the base is theirs — and which answers 503 with a reason when the engine is
  down rather than an empty list, because "nothing on file" and "could not
  ask" look identical in a tree.
- Tests use an in-memory store (`test/unit/knowledgeStoreFake.ts`); nothing
  in CI spawns the engine. Disable with `SYNDATIS_KB_DISABLED=1`.
- **Activity log and session history** (`plugins/builtin/knowledge-base/activity.ts`).
  `activity_log` files what a session did and when as `activity-log/<project>/<task>`
  (task-scoped, attributed through `lib/session-context.ts`, which the server
  sets around chat turns, workflow runs and MCP-bridge tool calls). It is a
  record, not a claim: untyped `kb_query`, `kb_topics`, the prompt index and
  `kb_find_conflicts` leave it out (`ACTIVITY_LOG_TYPE`). `session_list` /
  `session_history` read chats, workflows and Claude Code / Codex runs
  through `SessionHistoryService`, which core reaches via
  `setSessionHistoryProvider`. **Reach is not claim scoping**: a session in
  General reads the whole workspace, a project session only its own project
  (all tasks). The recap that motivated this ran in General and could see
  nothing but notes files. Details in `docs/knowledge-base.md`.

- **Guidelines** (`plugins/builtin/knowledge-base/guidelines.ts`,
  `agents/delegation-guidelines.ts`): standing instructions for delegated
  work, a knowledge-base type of their own (`guideline`; kept out of claim
  queries, the topic index and consolidation, like the activity log). Global,
  project- or task-scoped; each names the kinds of work it applies to
  (`applies:<keyword>` tags). Agents add them with `guideline_add` and find
  them with `guideline_search`; the owner can `POST /api/knowledge/guidelines`.
  **Every delegation** (`run_subagent`, each `run_subagents` task,
  `run_coding_agent`) runs `withGuidelines`: the delegating agent's own model
  (`SubagentHost.askModel`, the executor's `requestOneShot`; a persona that
  delegates asks its own model) extracts keywords, they search the visible
  guidelines (semantic + keyword ranking), the model picks the ones that
  apply, and those are appended under "## Guidelines for this assignment".
  The model is asked only when some guideline scores `keywordScore` ≥ 4
  against the assignment's own words (`PREFILTER_MIN_SCORE`), and picks from
  at most 6 candidates (semantic hits at relevance ≥ 0.66); a run reuses its
  decision for an identical assignment. The
  run's box gets a notice naming them (`guidelinesNote`), the tool result
  lists them (`guidelinesAdded`); without a model, word matching decides. No
  guidelines in scope means no model calls; a base that is off changes
  nothing. The vitest configs point `SYNDATIS_KB_COMMAND` nowhere and
  `SYNDATIS_KB_DB_PATH` at a temp dir: every delegation in a test now looks
  the base up, and must never start the engine on the real database.

- **Reuse is fixed at retrieval** (week to 2026-11-01: agents queried first
  in 99% of substantive sessions, and still missed what was on file).
  Records stay out of `entries`, but a `kb_query` question without a type
  also lists up to 2 under `records` (the question's floor, matched to the
  question alone, with the day filed), and a record never refuses a
  `kb_add`: a ≥ 0.92 record goes into `related` plus a hint, and only a
  claim refuses (`RelatedEntry.type`). A question whose `type`/`topic`
  filter finds nothing is asked once more without it; `note` names the
  dropped filter. **Every delegation also gets "## Relevant knowledge"**: up
  to 3 entries (records included) at relevance ≥ 0.80, searched with the
  keywords `withGuidelines` already has (no extra model call), at most
  1,200 characters, never repeating a listed guideline, reported as
  `knowledgeAdded`. A guideline whose `applies:` keywords name a coding agent
  (`claude-code`, `codex`) goes only to that one; persona subagents get it
  anyway, and the decision cache is keyed by provider. A keyword answer that
  is markup or prose, or a choice whose first line is not a list of
  numbers, falls back to word matching and is not cached. The
  `adhoc-workflow-runner` reads the base (`kb_query`/`kb_get`/`kb_topics`,
  no writes) and gets only the reading half of the protocol
  (`KNOWLEDGE_READ_PROTOCOL`). Each new path needs a real relevance score,
  so a base without similarity search answers as before.

#### Knowledge-base skills

Reusable procedures with longer instructions and optional text
scripts/templates live in the knowledge base as skills (`skill_add`,
`skill_update`, `skill_list`, `skill_read`, `skill_use`); see
`docs/skills.md`. They default to the session's project and share
global/project/task visibility and scope deletion. Explicit globals must be
portable, including their files. Applicable user messages, persona
assignments (including the ad-hoc validator), workflow-state prompts and
coding-session inputs receive a bounded catalogue and selected full
procedures automatically, without a selector model call; `/skill <name>` or
`skill_use` applies one explicitly. Application is visible as a notice.
Files are materialized privately under the run's `.synagent/skills/`
directory and never executed automatically; existing permissions and user
constraints still govern execution. `kb_retire` stops offering a procedure,
and superseded versions cannot be used. Set `skillsEnabled: false` in the
knowledge-base plugin config or `SYNDATIS_KB_SKILLS_ENABLED=0` to disable
skills. Claims, one-sentence delegation guidelines and dated run records
remain separate.

**Repository skills** (`core/src/services/repo-skills/`, docs/skills.md):
`SKILL.md` folders in `.claude/skills`, `.agents/skills` and `.codex/skills`
from the checkout root down to the working directory. Each is scanned for
risky patterns (high/medium/low, file and line) and offered to agents only
once the user approved it at its current contents (`~/.synagent/repo-skills.json`,
keyed by real path, bound to a content hash). A chat or coding session the
user started asks before its turn (`sessions/repo-skill-review.ts`, a
`human_input_required` whose first option loads nothing); a delegate,
persona or workflow never asks and sees approved ones only. Approved skills
join the catalogue and apply on `/skill <name>`, `/<name>` or `skill_use`.
Claude Code's own `.claude/skills` loading is gated by a `PreToolUse` hook
on `Skill`, Codex's `.agents/skills` by `-c skills.config` (merged with the
user's own entries). `SYNDATIS_REPO_SKILLS_DISABLED=1` turns it off.

#### Rules (global and project)

- `packages/core/src/services/rules.ts` (store and prompt block), tools in
  `plugins/builtin/rules/`. Stored in `~/.synagent/rules.json`
  (`SYNDATIS_RULES_FILE` overrides it — every vitest config points it at an
  empty temp path, since every prompt now reads it).
- The user's standing instructions: **global** rules for every session,
  **project** rules for every session filed under one workspace project. Not
  knowledge (no claims, scopes or supersession) and not AGENTS.md (that is the
  checkout's, shared with everyone who clones it).
- Tools: `global_rule_set` / `project_rule_set` add a rule, or modify or
  remove one by `id`; `global_rules_list` / `project_rules_list`. A project
  rule defaults to the session's project, or names one by id or name. Every
  chat carries all four; persona subagents carry the list tools, and the set
  tools unless read-only (or curated out by `allowedNativeTools`); workflow
  states get them through `rules:read` / `rules:write`.
- **They go into the system prompt ahead of AGENTS.md** (`appendRules`):
  chats (refreshed each turn, before notes and AGENTS.md), persona subagents,
  each workflow executor before its first turn, and Claude Code / Codex runs
  (ahead of the knowledge instructions: Claude Code's appended system prompt,
  the head of Codex's input). A prompt that already carries the block (an
  executor shared with the chat that started a workflow) is not given it
  twice.
- Deleting a project deletes its rules, before the registry entry, as with
  its knowledge. A `rules.json` that does not parse reads as no rules and
  refuses every write, so a write never replaces a file the user broke by
  hand.

#### Project guidance: AGENTS.md and CLAUDE.md

- `readProjectGuidance` / `renderProjectGuidance` in
  `core/src/plugins/builtin/project-notes/index.ts`. Every agent working in a
  project folder gets its `AGENTS.md`, `CLAUDE.md` and `.claude/CLAUDE.md`,
  from the checkout root down to the working directory (never the home
  directory), each in a `<project-guidance source="…">` block, worded as
  guidelines that the user's rules and requests override. A file is read
  once: a symlink, a copy, or a `CLAUDE.md` holding only `@AGENTS.md` adds
  nothing. 24k characters per file, 32k for all of them, cut with a map of
  the headings left out.
- Chats (each turn, after the rules and notes), persona subagents, workflow
  executors (only when the run was given a working directory: the fallback is
  the server's own checkout) and Claude Code / Codex runs, which get only what
  their CLI does not load itself (`codingGuidance` in `services/coding/runner.ts`):
  Claude Code reads CLAUDE.md, and only with the project's settings
  (workspace-write), and did not read AGENTS.md even without a CLAUDE.md
  (SDK 0.3.322, checked with `getContextUsage`); Codex reads AGENTS.md and never
  CLAUDE.md. Before 2026-11-17 only AGENTS.md reached chats and personas, and
  workflows got neither.

#### Projects and tasks (the workspace registry)

- `packages/core/src/services/workspace/`, stored in `~/.synagent/workspace.json`
  (atomic write: a torn registry would orphan every session and scoped entry).
- A **project** is a body of work the user names; a **task** is a subject
  inside it spanning several sessions. **A directory is not a project** — a
  session's `projectDirectory` says where the work happens, its `projectId`
  says what body of work it belongs to, and several projects may share a
  checkout.
- `general` ("General") and each project's `Default` task are `builtin`: they
  cannot be archived or deleted, because they are where unfiled sessions go.
  Ids are slugs (`my-rpg-engine`, `my-rpg-engine:combat`), readable in a log.
- Archiving hides a row from the default listing and touches nothing else.
  Deleting destroys the knowledge scoped to it and **re-files** its sessions —
  a request to delete a grouping is not a request to burn the transcripts.
- Chats carry `project_id` / `task_id` columns in `chat_history`, workflow runs
  the same in `workflow_executions` (rows predating them read as General /
  Default). `resolveScope` never throws for an unknown id: a session whose task
  the user deleted must still open.
- Surfaces: the VS Code extension has the project → task → session tree (with
  drag-and-drop re-filing) and the knowledge browser; the desktop launcher and
  the CLI's `session` command pick a scope, and the CLI has a `projects`
  command. A client that sends no scope is filed under General / Default.
  The extension suggests the project whose `defaultDirectory` is the open
  folder (`commands/folder-project.ts`; symlinks resolved, archived projects
  skipped), and only when exactly one matches; a workflow run from that
  folder is filed under it too.

#### Harness Tools

- **Package**: `packages/harness/src/tools/`
- Reusable development tools plugged into workflows via `getAllTools()` from `@syndatis-agent/harness`
- Available tools: `report_architecture`, `build`, `lint`, `find_files`, `run_and_report`, `curl`, `record_ids`, `record_entry`
- `record_ids` accumulates and de-duplicates ids into a bookkeeping file; `record_entry` appends a single entry. Both write atomically server-side so the model reports one item per turn instead of rewriting a growing file itself.
- Auto-detect project language and build system (TypeScript/JS/Python/C++/Java; npm/pnpm/bun/cmake/gradle/etc.)

#### Connection Management

- **File**: `packages/core/src/services/ConnectionService.ts`
- Manages LLM provider connection configs, stored one per file under `~/.synagent/connections/<id>.json` (`FileService.getConnectionsDir` / `getConnectionFilePath`)
- `ConnectionService.createExecutor(config)` creates the appropriate `LLMExecutor` for a provider
- Used by CLI, server, and desktop app to bootstrap agents
- **Two defaults.** The starred one (`DEFAULT_CONNECTION_ID`, `/api/connections/default`) is
  where new chats start and may be a Claude Code or Codex connection. The **default native
  connection** (`DEFAULT_NATIVE_CONNECTION_ID`, `/api/connections/default-native`, a text
  connection only) is what workflows, personas and one-shot requests (titles, progress updates,
  status reports) run on: `getDefaultExecutorConnectionId` → `resolveDefaultNative`, which falls
  back to a text star, then the environment, then the first active text connection on disk and
  says which (`source`). The desktop Connection Editor pins it and names the fallback; the
  VS Code view marks it. Before, with the star on Claude Code, every title went to the first
  text connection on disk, Mistral out of credit, and the title route answered a bare 500
  (`sess_1000000000000_00000000`, 2026-11-16); a failed title request now answers 502 with the
  provider's reason (`TitleGenerationError`).
- **A connection can be deactivated** (`active: false`, `ConnectionService.setConnectionActive`,
  `PUT /api/connections/:id/active`; the Connection Editor's Activate/Deactivate, the VS Code
  connections view's context menu) instead of deleted when it runs out of credit, which meant
  recreating it later. `createExecutor` refuses it (`ConnectionInactiveError`, answered 409) unless
  `allowInactive`: a chat on it is still reopened, so it can be moved with Change Connection, and
  each of its turns fails at once saying so. A persona pinned to it runs on the default connection
  (a notice says so), a workflow state falls back to the run's default as for any connection it
  cannot build, an optional ParallelSubagents participant is skipped, the consolidation pass is
  skipped. Pickers (launchers, Change Connection, workflow editor, CLI) leave it out; the persona
  form lists it marked inactive.

#### OpenAI Responses API (`wireApi`)

- **Files**: `packages/core/src/classes/OpenAIResponsesLLMExecutor.ts`, the hooks
  in `OpenAILLMExecutor.ts`, `test/unit/OpenAIResponsesExecutor.test.ts`.
- An OpenAI-family connection (`openai`, `openai-compatible`, `openrouter`,
  `chutes`, `lmstudio`, `ollama`) speaks Chat Completions unless its
  `wireApi` is `responses`; `createExecutor` then builds the Responses
  executor. The desktop form and the VS Code form offer the choice; a new
  OpenAI connection in the desktop form starts on Responses.
- **One loop, two wire formats.** `OpenAILLMExecutor` keeps the stall
  watchdog, retries, overflow compaction and tool rounds; the wire API is in
  its hooks (`buildInput`, `openStream`, `readStreamChunk`, `completeOnce`,
  `recoverFromRequestError`). The subclass overrides only those.
- **Stateless** (`store: false`): the history stays ours, so compaction,
  resumes and history repair work unchanged. A reasoning model's reasoning
  comes back sealed (`include: ['reasoning.encrypted_content']`), rides on
  the assistant message as `providerReasoning`, and is sent back for the rest
  of that turn only (older turns' reasoning is no use to the model). Only
  sealed items are resent: llama.cpp returns `encrypted_content: ""`, and an
  unsealed item would be looked up on a provider that stored nothing.
- **Tools go with `strict: false`**: strict is the Responses default and
  refuses any schema with an optional parameter.
- **Every input item names its `type`**: OpenAI infers a message from its
  role, llama.cpp answers "Cannot determine type of 'item'".
- **Settings it adds on its own are optional**: an endpoint that refuses
  `temperature`, `top_p`, `reasoning.summary` (summaries need a verified
  organisation), `include` or `store` is asked again without it, remembered
  per base URL and model for the process. The model and the effort the user
  chose are never dropped. The Responses API takes no audio, so the probe
  records audio as unsupported and a clip becomes a note in the text.
- Verified live against llama.cpp's `/v1/responses` (typed messages, streamed
  function calls, `function_call_output`). OpenAI itself was not reachable
  (no credits), so encrypted reasoning is covered by the unit tests only.

#### Mistral (`MistralLLMExecutor`, the official SDK)

- **Tools go as JSON-schema objects.** Our `parameters` is a list; the SDK
  refuses one before sending ("expected record, received array"), so every
  chat on a Mistral connection failed every turn (2026-11-05).
- **An assistant message with no content, no tool calls and no reasoning
  sent back is left out**: the API refuses it (400 "must have either content
  or tool_calls"). Foreign tool-call ids, a user message after tool results
  and a system message mid-history are all accepted now.
- **The model card comes from the models endpoint** (once per model): the
  context window, unless the connection declares `contextWindow` (the name
  table had 32k for models of 128k–1M), and whether the model reasons. An
  overflow ("Prompt P > N maximum context length") is compacted for and
  retried, as in the OpenAI executor.
- **A reasoning model gets its reasoning back** as the `thinking` chunk it
  came in, before the text (minus repeated sentences, `reasoningToSend`).
  Mistral's docs: dropping the trace across turns degrades the model. It used
  to go out as `reasoning_content`, which the SDK's schema strips, so no
  Mistral model ever saw its earlier reasoning. A model that does not reason
  (`mistral-large-2512`) gets none. Tool results carry the call's `name`.
- **Effort and sampling.** `reasoning_effort` goes out as `reasoningEffort`
  (`reasoningEfforts('mistral')` lists the SDK's values; Large 4 takes low,
  medium, high, and the API names them when refusing one), except to a model
  whose card says it does not reason: a connection's effort stays on the
  executor when a session picks another model. A connection's own effort
  (`reasoningEffort`) is set in the desktop connection form, which offers none
  for such a model and saved connections without it (an effort set in the
  file was dropped on the next save); the session picker shows it as the
  model default (`defaultEffort`). Temperature and
  top-p go only when set: `createExecutor` gives every other provider 0.7 /
  0.9, which overrode each Mistral model's own default (0.3 for Large 3, 1.0
  for Large 4 and Medium).
- **Retries are per request** (`send`): a transient failure is retried on the
  connection's policy, a 429 over most of a minute (4 s doubling to 60 s, six
  times), and a stream that has begun is not retried. The base class's
  whole-turn retry is off for Mistral (`setRetryPolicy` is overridden): it
  rolled the history back to before the prompt while files the turn had
  edited stayed edited. `mistral-large-latest` is `mistral-large-2512`, at 15
  requests a minute on this account, so a tool loop ran into 429s within a
  minute; `mistral-large-4` allows 1,000.
- Requests run under the executor's abort signal (Stop reaches one in
  flight); streamed tool calls are joined by `index`; the stream's own usage
  is recorded; content chunks (`thinking`, `text`) are read; `maxTokens` is
  sent only when the connection sets one.
- `.claude/mistral-probe/` (local, not committed) replays request shapes and
  a stored chat against the live API; `test/unit/mistralExecutor.test.ts`
  covers the executor offline.

#### Connection Adapters (provider quirks)

- **File**: `packages/core/src/services/ConnectionAdapters.ts`
- Endpoints that need a non-standard tweak (an extra header, a pinned session
  id) are handled by small adapter objects, **not** by an executor subclass per
  provider. Adding a vendor quirk should mean adding one object here, or calling
  `registerConnectionAdapter()` from outside core.
- An adapter declares `matches(config)` plus either `headers()` (collected
  before the SDK client is built, since clients take default headers at
  construction) or `apply(executor, ...)` (afterwards, via the executor's own
  setters).
- `AdapterContext.sessionId` is stable per executor and regenerated per
  conversation. Callers rebuilding an executor for a **resumed** run should pass
  their persisted id: `createExecutor(config, { sessionId })`. A connection can
  also pin one via `metadata.sessionId`.
- A quirk that is only a static header needs no code: put it in the connection's
  `metadata.headers` and `metadataHeadersAdapter` carries it. It is registered
  last, so it also overrides a computed value on the same key.
- Shipped adapter: `opencode` sends `x-opencode-session`, matched on the base
  URL host (these connections are configured as generic `openai-compatible`, so
  the provider field does not identify them).

#### Input modalities (image / audio)

- **Files**: `packages/core/src/types/connection.ts` (`ConnectionModalities`), `packages/core/src/services/ConnectionService.ts` (`probeModalities`)
- A connection records which input modalities its model accepts in
  `ConnectionConfig.modalities` (`{image?, audio?, probedAt?, source?}`). The
  answer is established by TESTING the connection: `probeModalities` sends a
  1×1 PNG (and a one-sample WAV where the provider's format allows audio) and
  reads the verdict off the outcome — a 4xx naming the content is "no", a
  5xx/timeout is "unknown" (never "no"). It runs on create/update
  (`attachProbedModalities`, opt-out via `metadata.skipCapabilityProbe` or
  `SYNDATIS_SKIP_CAPABILITY_PROBE=1`, never blocks a save) and on the explicit
  `POST /api/connections/test`.
- Catalog answers cover what our stack cannot render: Mistral's converter is
  text-only by design (`image:false` would otherwise be a lie), and Anthropic's
  Messages API has no audio input.
- `createExecutor` feeds the answer to `executor.setModalities(...)`. The
  executor's modality gate strips content the model cannot accept and appends a
  note saying so — a model that cannot see is told, not silently blinded, and
  the provider never 400s on it.
- Transport: `MessageImage` / `MessageAudio` / `MessageAttachments` in
  `LLMExecutor.ts`; `execute(prompt, attachments?)` and
  `executeStreaming(prompt, chunkHandler, attachments?)`. OpenAI-family
  executors render `image_url` / `input_audio` parts, Gemini `inlineData`,
  Anthropic image blocks. The desktop composer and the VS Code webview composer
  both attach files (button, paste, drop); the wire field is `attachments:
  [{data, mimeType, name?}]` on `POST /api/agent-sessions/:id/messages`
  (validated: 10 files, 8MB each, 20MB total, MIME allow-list).

#### Ad-hoc workflows

- **Files**: `packages/core/src/agents/adhoc-workflow-tool.ts`, `packages/core/src/services/AdhocWorkflowService.ts`, persona `packages/core/personas/adhoc-workflow-runner.{json,txt}`
- `run_adhoc_workflow` lets a chat / Coder++ / Orchestrator agent define a
  workflow INLINE (a `StateGraphConfig` passed as the `definition` argument)
  and run it. Nothing is persisted.
- Validation runs in four layers before anything executes: the shape linter
  (`WorkflowService.validate`), reachability (`findDanglingStates`) plus
  dangling edge targets, `validateTermination` — reverse reachability from
  the End states, so a graph whose only reachable states form a cycle is
  refused (nothing else in the codebase checks this; `maxIterations` is the
  runtime backstop) — and `checkStateFields`, each state type's fields by
  name, on the definition AS WRITTEN (normalisation backfills empty defaults
  that would run as silent no-ops). A failing definition comes back as
  `{ok:false, issues}` naming the exact state and field, and pointing at the
  docs. Every shipped run-once workflow must pass (`adhocWorkflow.test.ts`).
- **`action: "showWorkflowDocs"`** returns the full documentation
  (`buildAdhocWorkflowDocs`): how an ad-hoc run behaves, the connections and
  workflows here, a worked example, and `WORKFLOW_FORMAT_REFERENCE` — the
  workflow editor's own reference (`WorkflowEditorPrompt.ts`), with the live
  ability catalogue and the harness nodes (`setHarnessCatalogueSource`,
  registered by `registerHarnessProvider`). The validator persona gets the
  same text with each request. Before, the format lived only in that
  persona's prompt, which runs after the static checks pass: a chat that
  wrote run_subagents' `{persona, instruction}` shape into a
  ParallelSubagents state was told "does not match StateGraphConfig schema"
  (a numeric `version`) and never what was wrong.
- **`targetState` edges go through `hasTargetState`** (Operation, Subagent,
  ParallelSubagents). ParallelSubagents was missing from the hand-written
  lists, so every ad-hoc definition using it was refused as a dead end, and
  the editor's rename/delete/add-transition skipped its edge.
- The semantic pass is delegated to the `adhoc-workflow-runner` persona, with
  a minimal tool set (`fs_read`/`fs_search`/`fs_glob` + `shell_exec`, so it
  can TEST that a command a prompt names actually exists). It returns a
  repaired definition in a json block (fenced or bare), which the tool
  re-validates; no definition means no repairs, and the definition runs as
  submitted with the review attached; a reply opening `REFUSE:` stops the
  run. The run itself goes in-process via `spawnWorkflowOnExecutor`. The
  instruction puts the reference FIRST and the reply contract LAST: after
  the contract, the reference had StepFun write long reviews with no block,
  and refusing on a missing block refused definitions it had called sound.
- **What comes back** is the End state's `outputParams`, one section each
  (`runReport`); without them, every state parameter as JSON.
- Guard rails: `HumanInTheLoop` states are refused (no human is present) and
  read-only runs refuse write-granting definitions. States run on the
  caller's executor unless they name a `connectionId`; a ParallelSubagents
  agent naming none runs on the caller's connection (`defaultConnection`),
  on an executor of its own.
- **An ad-hoc run starts on an empty history** (`freshHistory`, restored
  afterwards). On the caller's executor its first state otherwise inherited
  the whole chat, ending in the chat's own unanswered `run_adhoc_workflow`
  call, and a `retain` workflow carried on with the chat's task: a state told
  `Run: echo hello` made the chat's commit (2026-10-19). Other spawns
  (registry workflows, `delegate`) still inherit it.
- **A state with no `type`**: one with a `prompt` and `transitions` and no
  other type's fields runs as a SimpleTask, with a warning in the result
  (`inferSimpleTasks`); any other is named ("State 'a' has no \"type\" …").
  DeepSeek V4.1 Flash through OpenCode Go writes long-context definitions
  with alphabetised keys and leaves out exactly `"type": "SimpleTask"` (13 of
  13 in its sessions, 2 of 3 replays; fresh contexts 0 of 10), and its
  retries keep the shape. `ensureDefaults` used to return nothing for an
  unknown type, and the validator crashed on the hole ("Cannot read
  properties of undefined (reading 'name')", stage `internal`); three chats
  took that for SimpleTask being broken.
- **A run reports to the chat's relay as it is when the tool runs**
  (`instrumentation` may be a function). The workflow agent replaces the
  executor's relay with one forwarding to the tool's; taken when the chat's
  tools were built — before ChatSession installs its relay — that forwarded
  nowhere, and a whole ad-hoc run (with the chat's own model calls) never
  reached the transcript or the server's session log: the chat read
  "running" with nothing to show for it (2026-10-12).
- Wiring: `SessionManager.attachToolSources` adds the tool to EVERY chat (a
  plain chat gets no plugin tools otherwise); `attachPersonaTools` adds it to
  every persona subagent except read-only ones; the `adhoc-workflow` native
  plugin exposes it to workflow states under the `skill:adhoc-workflow`
  ability.

#### Hardware queue

- **Files**: `packages/core/src/services/hardware-queue.ts`, plugin `packages/core/src/plugins/builtin/hardware-queue/`
- One `RoundRobinHardwareQueue` per server process (registered at startup via
  `setHardwareQueueProvider`, the same provider-slot pattern as
  `setSessionHistoryProvider`), reached from any session by the `hardware_queue`
  tool (`action: acquire|release|status`, ability `hardware:queue`).
- Fairness is round-robin ACROSS sessions: each session's waiters form a FIFO
  and a grant goes to the oldest waiter of the first session that is not the
  one served last. Session A's tasks 1,2,3 and session B's 4,5 are granted
  1,4,2,5,3 — first registered runs first, no session hogs the resource. A
  resource has a capacity (default 1 slot); a waiter needing more slots than
  are free is skipped, not partially served.
- `acquire` blocks the tool call (the `state_machine_wait` precedent) with a
  default 15-minute budget; on expiry it returns "still queued at position N"
  rather than failing. `SessionManager.deleteSession` releases a dead
  session's grants and rejects its waiters; `shutdown` drains the queue.
- **Who has it.** Every chat (`attachToolSources`, like the rule tools),
  persona subagents that may run commands, and Claude Code / Codex delegates
  through the knowledge MCP bridge — where one wait is capped at 50 s
  (`createHardwareQueueTool({ maxWaitSeconds })`): Codex abandons an MCP call
  after 60 s, and a waiter the queue kept past that would be granted the GPU
  with nobody holding it. Its description tells the agent to take the GPU
  before a benchmark, a test suite or a model run. Until 2026-10-08 it was
  reachable only through a plugin no chat or persona loaded, and two sessions
  benchmarked on one GPU at once, each measuring the other.
- **A grant does not outlive the turn or run that took it**
  (`releaseSessionHardware`): a chat turn (its persona subagents run inside
  it, under its id), a workflow run, a coding session's run. The agent is
  asked to release at once; this is the net under one that forgets.
- **Who holds what:** `GET /api/hardware-queue` lists each resource's
  holders (session title, label, `heldMs`) and waiters. Before it, the only
  way to ask was an agent's own tool call.

#### Deliverables: files runs publish for the user

`core/src/services/deliverables.ts`, plugin `plugins/builtin/deliverables/`,
server `services/DeliverableLinks.ts`, `routes/deliverablesRoutes.ts`,
`routes/rawFile.ts`; desktop `components/ProjectFolderView.tsx`.

- **Where they go.** `.synagent/deliverables/` under the working directory,
  beside the other working data, out of the project's own tree.
  `deliverable_publish` writes `content` under `name`, or copies a `source`
  file or folder (a folder keeps an HTML page with its assets; its
  `index.html` is linked). `deliverable_list` lists them. Every chat has
  both, persona subagents too (list only when read-only), and Claude Code /
  Codex delegates through the knowledge bridge (list only for read-only
  coding runs), whose instructions name it (and artifacts, below, for what
  is kept up to date across runs). Destination paths and copied
  source folders cannot contain symlinks.
  Abilities `deliverable:write` / `deliverable:read`.
- **Links carry a bearer credential.** `/api/deliverables/<session>/<token>/<path>`:
  the token is an HMAC of the session id under `SESSION_SECRET`, so a link
  opens in a new tab, in any client's iframe and in the VS Code extension,
  and a page's relative links resolve to more of the folder. A link reads
  that session's entire deliverables folder (realpath-confined, `..` refused),
  never the rest of its directory, and lasts as long as the secret and the
  session do. Anyone with a link can browse that folder without signing in;
  share it only with intended readers. A workflow run links through its parent chat. Links are
  built on `SYNDATIS_PUBLIC_URL`, else `http://127.0.0.1:$PORT`; clients
  rebuild them from `href` on their own server address. **A link an agent
  writes into a message is moved the same way when shown**: the server's
  address is only right on its own machine, and a phone or remote browser
  got a 127.0.0.1 link it could not open. `rebaseServerLink`
  (`api-client/src/links.ts`) recognises a deliverable or artifact link on
  any origin by its path and token; the desktop and phone chat
  (`MessageLink` in `Message.tsx`) put it on the client's server and open it
  outside the app; the VS Code webview hands it to the extension, which opens
  it through `asExternalUri` (code-server's port proxy). Links already stored
  in old chats are fixed too. The CLI still prints them as written. `GET
  /api/deliverables?sessionId=` and `/link` (both authenticated) list and
  look them up.
- **Agent HTML is untrusted and served from the API's origin**, so every
  rendered type except PDF goes out under `Content-Security-Policy:
  sandbox`: an opaque origin, no cookies or storage of the app, no API (CORS
  admits no `null` origin), no fetch or XHR (`connect-src` falls back to
  `'none'`). A deliverable link runs the page's scripts in that sandbox
  unless it carries `?scripts=0`; the default, not a query flag, so a page's
  relative links to its other pages keep them. The raw project-file route
  (below) never turns them on. PDF is not sandboxed (Chromium refuses its
  viewer in a sandbox); `nosniff` on everything. Markdown opens rendered (micromark,
  raw HTML escaped; `?raw=1` for the source).
- **Any project file** has `GET /api/project-files/raw?sessionId=&path=`
  (authenticated, same confinement as `/read`, streamed with ranges, same
  headers; 50 MB per file, including rendered markdown). The folder view frames HTML (sandboxed; ⚡ toggles scripts, on
  by default for a deliverable) and PDF from it as an object URL, renders markdown, and in its 📦 mode lists the
  deliverables, framed by their links, with copy-link and open-in-new-tab.
  HTML object URLs opened in a new tab stay inside a sandboxed wrapper;
  the client checks response MIME types before creating previews. The Tauri
  CSPs carry `frame-src` for this.
- **Where the user finds them.** A chat's header has **Deliverables (N)**
  beside Show Files: it opens the folder panel straight in 📦 mode (the
  panel's mode is the chat's, `deliverablesOnly` / `onDeliverablesOnlyChange`).
  The project window and the dashboard list them (`RecentDeliverables`,
  `GET /api/deliverables/recent?projectId=&limit=`): newest first across the
  folders of every directory chats ran in (`listWorkingDirectories`), a
  folder at the top of one (a page with its assets) as one entry, each link
  signed under the session that used that directory last. **A folder is
  filed under the project whose chat used its directory last**: chats of
  seven projects had run in this checkout, and filing by every project that
  ever used it put one project's report in all seven. Until 2026-11-06 the
  📦 toggle inside Show Files was the only way in, and a chat asked to add
  "a button" rewrote `AgentSessionView.tsx` from a 50-line read (1,966 →
  257 lines, six imports of functions that do not exist). `fs_write` now
  refuses to replace an existing file of 4 KB or more with content under
  half its size (`shrinkRefusal`, naming both line counts and pointing at
  `fs_edit`) unless the call sets `allow_shrink: true`.

#### Artifacts: what runs keep up to date for the user

`core/src/services/artifacts.ts`, plugin `plugins/builtin/artifacts/`,
server `services/ArtifactLinks.ts`, `routes/artifactsRoutes.ts`; desktop
`components/RecentArtifacts.tsx`.

- **Not a deliverable.** A deliverable is a finished file handed over once,
  from a working directory. An artifact is a folder written, read back and
  displayed again and again (a benchmark dashboard, a status page, a results
  table that grows), by any session that can reach it. Deliverables are
  unchanged.
- **Where they go.** `~/.synagent/artifacts/` (`SYNDATIS_ARTIFACTS_DIR`
  overrides it; every vitest config points it at a temp dir), on disk, never
  in a checkout or a deliverables folder: `global/<slug>/`,
  `projects/<projectId>/<slug>/`, `tasks/<projectId>/<taskSlug>/<slug>/`,
  each holding `artifact.json` (name, description, entry, scripts, who
  created and last updated it) beside `files/` (what is served). The record
  sits outside `files/`, so nothing written into an artifact rewrites it.
  The id names the place (`global:<slug>`, `project:<p>:<slug>`,
  `task:<p>:<t>:<slug>`): finding one is a path computation, no index.
- **Tools.** `artifact_create` (name, scope `task` (default) / `project` /
  `global`, description, entry, scripts) files it under the session's
  workspace scope; called again with the same name in the same scope it
  returns the existing one, applying what changed. `artifact_write` writes
  `content` (or appends, `mode: "append"`), copies a `source` file or folder
  in (a folder is staged beside its place and swapped in; `path: "."` puts
  it over the whole artifact), or deletes with `remove`. `artifact_read`
  (200 KB per call, `offset` to page, binary as base64), `artifact_list`
  (this task's, this project's and global artifacts, or one's files),
  `artifact_display` (the link: the artifact itself, a `path` in it, or
  `run` a script). Every chat has all five, persona subagents too (the three
  reading tools when read-only), Claude Code / Codex through the knowledge
  bridge (likewise). Abilities `artifact:write` / `artifact:read`.
- **Reach.** A global artifact is everyone's; a project's or task's belongs
  to the sessions of that project (any of its tasks). A session in General
  may read any (the dashboard chat), never write another project's.
- **Writes are whole and confined.** Each file is written aside and renamed
  into place; the metadata record is created with a hard link (create-if-
  absent), so concurrent creates agree on one artifact. Paths are relative,
  `..`, absolute and NUL refused, 50 MB per file. Nothing below the root may
  be a symlink (scope folders, the artifact's folder, its files): a write,
  read or serve through one is refused, and a copied source folder may hold
  none. The root itself may be one (the user's choice of disk).
- **Links carry a bearer credential.** `/api/artifacts/<id>/<token>/<path>`,
  the token an HMAC under `SESSION_SECRET` over the id **and its creation
  time**: an artifact deleted (or purged) and created again under the same
  name does not answer the old links. It belongs to no session, so no
  session is named. Built on `SYNDATIS_PUBLIC_URL` like deliverable links.
- **Display.** The root shows the `entry` (a page entry opens at its own
  URL so its relative links resolve; a `.js`/`.mjs` entry runs in a page the
  server generates: `<div id="app">`, `window.ARTIFACT`, the script; `.mjs`
  as a module), else `index.html`, else a listing. `?run=<script>` runs any
  script of it. Files go out as deliverables do (`rawFile.ts`: CSP sandbox,
  opaque origin, `nosniff`, PDF unsandboxed, `?scripts=1`, `?raw=1`,
  `?download=1`); `scripts: true` on the artifact turns its pages' scripts
  on by default. Two additions so a script can read the data beside it:
  `connect-src` admits the artifact's own base URL and nothing else (not the
  API, not another artifact), and its responses carry
  `Access-Control-Allow-Origin: *` (a sandboxed page's origin is `null`),
  which exposes nothing the link did not already open. **No artifact code
  runs on the server**: a script runs in the reader's browser, sandboxed.
  Running agent-written code server-side behind an unauthenticated link
  would be remote execution for whoever holds it.
- **REST (authenticated).** `GET /api/artifacts?scope=&projectId=&taskId=&limit=`
  (a project's means its own and its tasks'; each with file count, size,
  newest change and link), `GET /api/artifacts/files?id=`,
  `DELETE /api/artifacts?id=`. The project window and the dashboard list
  them (`RecentArtifacts`, styled by `RecentDeliverables.module.css`) with
  copy-link and delete.
- **Deleting a project or task deletes its artifacts** (a project's take its
  tasks'), after the knowledge purge and before the registry entry, as with
  rules (`purgeArtifactScopes`; the response carries `artifactsDeleted`).

#### TODO: one plan for chats, personas and coding agents

`core/src/services/todo/` (rules, SQLite store, the three tools, `host.ts`),
plugin `plugins/builtin/todo/`; server `services/TodoService.ts`,
`services/coding/todo.ts`, `routes/todosRoutes.ts`. The agreed proposal and
the spike captures are under `.synagent/artifacts/todo-mechanism/` (local).

- **One store, three doors.** `~/.synagent/todos.sqlite` (`SYNDATIS_TODO_DB`
  overrides it; the core and server vitest configs point it under
  `.synagent/scratch/`). `todo_list`, `todo_add` and `todo_update` are the
  same tool objects for native chats, persona subagents, workflow states
  (abilities `todo:read` / `todo:write`) and, over the knowledge MCP bridge,
  Claude Code and Codex. The server opens the store at startup
  (`TodoService.install`, `SYNDATIS_TODO_DISABLED=1` leaves it out).
- **The host names every run** (`host.ts`: `runWithTodoRun`). A tool call
  reads who is calling from that, never from its arguments; with no run named
  it is refused. A chat owns `session:<its id>` and writes unconfined. A
  delegate (`run_subagent`, each `run_subagents` task, `run_coding_agent`)
  works in its caller's list: `assignDelegate` writes its assignment element
  and its binding in one transaction before it starts, and the store confines
  it to that element (`requireBinding`, so a missing binding refuses every
  write). The tools take an optional `todo` naming an existing element to
  carry out; without it one is added, titled from the delegation.
- **Bindings are rows, keyed by run id**: a persona run's own id, a coding
  session's session id, a workflow run's execution id, so a resumed delegate
  finds its binding. A top-level coding session owns its own list.
- **A delegate stays a delegate.** A coding session started by
  `run_coding_agent` stores `todoDelegate` with its parameters
  (`agent_config`), so after a restart it is still confined: with no
  binding, or one the store cannot read, every write of it is refused
  (`codingTodoRun`). `parentSessionId` alone does not make one: a session
  `workspace_launch` started is a task of its own.
- **A workflow run launched from a chat's turn** (the chat's workflow tool:
  no scope of its own named at `startWorkflow`) gets an assignment element in
  the chat's list and a binding keyed by its execution id
  (`WorkflowManager.todoRunFor`). It used to inherit the chat's run with no
  binding, so deleting the chat removed the list under a run that could
  still be resumed. A resumed run finds its binding. A run started through
  the API or `workspace_launch` owns `session:<executionId>`. **The run
  stays a delegate when it is rebuilt**: its caller's list is stored with it
  (`workflow_executions.todo_delegate`, written once at the start), as a
  coding delegate's `todoDelegate` is. Rebuilt with no binding (its
  assignment was refused, or the store failed) it is confined to that list
  with nothing to write, and a notice says so. Before, the caller lived in
  memory only, and such a run came back as a top-level run whose writes
  went through.
- **Prompts.** The fixed protocol is in the system prompt of chats and
  Claude Code runs; delegates get the short one. Codex has no system prompt
  of ours to append to: it gets the protocol as developer instructions
  (`-c developer_instructions=…`, a `developer` message ahead of its input,
  captured from codex-cli 0.169 on a first and on a resumed run), not as
  part of its input. That replaces a `developer_instructions` in the user's
  own Codex config for the run. What the list holds (the digest) goes with
  each input in a `<todo-digest>` block, never in a system prompt, and not at
  all while the list is empty. The transcript keeps the user's own words.
  A persona's every input carries a fresh one, the nudges and the timeout
  recovery included (`persona-subagent.ts`).
- **Claude Code**: the TODO tools carry `_meta['anthropic/alwaysLoad']`, each
  on its own, so they are loaded while the knowledge tools beside them stay
  behind tool search (checked on 2.1.322). Its own planners are taken away
  with `disallowedTools` and denied by a `PreToolUse` hook; in that build the
  removal reached a subagent too. **Codex**: `-c tools.update_plan.enabled=false`
  removes its plan tool (codex-cli 0.169). A plan it keeps anyway arrives as a
  `todo_list` stream item: it is not relayed as a step, and the run ends with
  one notice quoting it. It is never copied into the store. A Codex run with
  no TODO keeps its plan, relayed as the step it always was, with no notice.
- **A delegate that ends with work in progress**: the store lets no other
  agent change the status of an element a run owns, so `releaseDelegateWork`
  returns it to `planned` with a system note, and the caller decides.
- **REST and SSE** (`/api/todos`, authenticated): `GET /?sessionId=` and
  `GET /list?list=` answer a snapshot carrying `rev`; `GET /stream?list=`
  sends `{list, rev}` and nothing else. A client subscribes, then loads,
  ignores what is not newer, refetches on a newer revision and loads again
  after a reconnect. These are not session events: nothing is added to the
  session log.
- **Stale** (in progress, two hours unchanged, owner not running) needs live
  run state: `TodoService.runningRunIds` is the running sessions plus the
  persona runs core tracks.
- **The desktop panel** (`components/TodoPanel.tsx`, read-only) sits at the
  right edge of every session window. One localStorage key
  (`syndatis.todoPanel.desktop`, `hooks/useTodoPanel.ts`) holds `open` or
  `hidden`: open is a 28 px rail while the list is empty and the tree once it
  has an element; hidden shows nothing whatever arrives. **Notes are folded**:
  each element's notes, details and done-when sit behind one toggle ("3 notes,
  latest 14:02"), closed on load (`notesFoldLabel`). The phone mounts the same
  panel as its session's TODO tab (`variant="sheet"`: no rail, no hide).
  `lib/todo-sync.ts`
  keeps the list: it asks by `?sessionId=` (the server names the list), opens
  the stream on that address with a stream ticket, and loads the snapshot
  again on every connection, the first included. It also reloads when a
  `todo_*` call finishes in the session stream (`lib/todo-events.ts`), on
  window focus, and every 5 min while an element is in progress (`stale`
  moves with time and nothing announces it). A server without the routes
  (404) leaves the rail and stops asking until one of those. No `td_` id
  reaches the screen: blockers and tool labels
  (`session-view/src/tool-label.ts`, `describeToolCall(name, args, {result,
  titleOf})`) name elements by title; an update's label takes its titles
  from the result's `changed: {id, title}[]`. After the chase-load cap an
  announced revision still newer than the held one is retried on a timer
  (1 s doubling to 30 s) until the list catches up. A session whose directory
  still holds the retired `.synagent/tasks.json` gets `legacyTasks: {path,
  entries?}` in its snapshot, and the panel shows a hint pointing at the
  file (dismissed per path, `syndatis.todoPanel.legacyHintDismissed`);
  nothing is imported.
- **The retired `task-list` plugin** keeps its name and its five tool names
  for one release; each answers with the `todo_*` call that replaces it and
  writes nothing. Shipped personas name the new tools; installed copies are
  not overwritten, and every chat and persona gets the TODO tools whatever
  its plugin or tool list says.
- **Three scopes, one schema.** A session works in `session:<id>`; its
  task's list is `task:<projectId>:<slug>` and its project's
  `project:<projectId>` (General has both, like any project). The server
  names them (`TodoService.scopesFor`, `widerTodoLists`): `GET
  /api/todos?sessionId=` carries `scopes` (address, name, `rev`, counts),
  `GET /scopes?sessionId=` those alone, and one `/stream` follows several
  lists (`list=` repeated). No client builds an address. A project or task
  that no longer exists resolves to General / Default, so a session of a
  deleted project is never handed a purged list's address.
- **A wider list takes adds and notes.** A top-level session (a chat, or a
  coding session nobody delegated) may add to its task's and its project's
  list and put a note on any element there. The status, outcome, title,
  details, position, parent and prerequisites of an element another session
  added stay that session's: the change is refused, naming who added it.
  What a session added there itself is its own. `sessionTodoRun` names both
  lists in `writableLists` **and** in `operations` (`SHARED_LIST_OPERATIONS`,
  `['add', 'note']`): core leaves a writable list that `operations` does not
  name unrestricted, which is the blanket grant that let a chat cancel
  another chat's project work. One fixed line in the system prompt gives the
  addresses and the rule (`todoWiderListsLine`). A delegate reads them and
  writes none. Workflow runs and the digest know the session's list only.
- **`outcome` is an operation of its own**, no longer covered by `note`. A
  binding keeps the operations it was stored with (the store cannot change
  one), so a delegate bound before that is refused an outcome and nothing
  widens it. A coding delegate's refusal says so and what to do instead
  (`explainOutcomeRefusal`, at the knowledge bridge); a resumed workflow run
  gets a notice in its transcript, since its tool calls never pass through
  the server. Persona run ids are new each run, so none carries an old
  binding.
- **Links and moves between lists do not exist.** A prerequisite or a parent
  in another list is refused by core ("… belongs to another list"), with
  nothing written, and there is no write route.
- **Removing a list** (`TodoService.remove`, through the store's
  `removeLists`): deleting a workspace task or project removes its list (a
  project's takes its tasks'), after the artifacts and before the registry
  entry; deleting a session removes its own. **A list a run that can still
  come back is bound into is kept whole** (the reference check: running now,
  a stored session, or a workflow run stored as running, paused or
  interrupted), recorded as detached in `<todos db>.lifetimes.json`, and
  reported (`todosKept`), never counted as deleted. A name whose detached
  list is still on file gets a new address (`project:<id>~2`,
  `TodoService.addressFor`), so a project created under a deleted project's
  name never opens the old list. Nothing retires a detached list on its own:
  `retireDetached()` is the explicit purge, by the same check, and startup
  only reports. A stream that followed a removed list is ended, since its
  revisions start over.
- **The startup sweep** (`TodoService.sweepOrphans`, started from
  `main.ts`): which lists on file have lost their owner. A session's list
  whose session the server no longer has (loaded, stored, or a workflow run
  on file in any state); a task's or project's list the registry no longer
  names, or whose name has moved on to another address. It reports and
  removes nothing: one log line, counts in `/api/health` (`todos`: lists,
  orphans, detached, no address, since that route is unauthenticated), and
  the lists themselves in `GET /api/todos/health` (authenticated, with the
  detached lists and the tombstones). A database that was never written is
  not created to be looked at. It lists what is on file from the store's
  change rows (`changes()`): the store has no call that names its lists.
- **A removed list cannot be written back.** Before a removal the list is
  revoked: a session's list is closed (`TodoService.store()` is asked by core
  before every tool call and host write, inside the calling run, and refuses
  a run whose list went with its session, except a delegate still bound into
  a kept list); a task's or project's list is taken out of every run that
  was given it: out of what it may write and read, and its `operations`
  entry with them (`withdraw`). The removal then waits one turn of the event
  loop, so a write admitted just before is queued ahead of it in the store.
- **A list being removed is given to nobody.** The registry names a project
  or task until its deletion reaches the registry step, so revoking the
  grants that existed was not enough: a run minted while the removal waited
  on the store, or after it, got the list again and wrote it back at
  revision 1. `purgeScopes` first puts a **tombstone** on each name
  (`tombstones` in `<todos db>.lifetimes.json`, with the registry entry's
  `createdAt`), on file before anything is removed. `widerTodoLists` gives
  out no list of a tombstoned name (`TodoService.mintable`), so a session
  filed there gets its own list alone, also after a restart. The same is
  checked again at the store on every call (`settle`, in `store()`): a run
  holding a list whose name is tombstoned, or that was removed since the run
  was given it (a removal count per address, kept in memory), loses it
  there, whether or not the revocation reached it. The tombstone goes when
  the registry stops naming the project or task (`scopesDeleted`, in the
  deletion's registry step); one left by a deletion that never finished is
  lifted when the registry holds another project or task under the name.
  `deleteSession` revokes first, interrupts a turn in flight, and
  `ChatSession.shutdown` waits for it to unwind (15 s) before the rows and
  the list go. Loaded sessions of a deleted project or task are re-filed
  with the stored ones (`SessionManager.refileSessions`).
- **Deleting a project or task can be finished**
  (`services/scope-deletion.ts`): every store is asked first whether it can
  do its part (503, nothing removed); a step that fails later answers 500
  with what is already gone, the step that failed and the steps not
  attempted, the deletion stays in `~/.synagent/workspace-deletions.json`
  (`deletionPending` on the project, `GET /api/projects/deletions`), and the
  same DELETE again carries on, also after the registry entry has gone. The
  final answer reports the totals over every attempt. Before, a TODO purge
  that failed left the knowledge, rules and artifacts destroyed and the
  project in place, with a bare 500. **The record comes before the first
  step**: the deletion is written to the journal once the preflight has
  passed (a journal that cannot be written refuses the deletion, 503, with
  nothing removed), and again after each step, so a server that stops
  between two steps leaves what was removed and the step under way
  (`underWay`). **The answer does not depend on the journal**: from the
  first step on `deleteScope` does not throw, and a journal write that fails
  is named beside the outcome (`recordError`) while the record made earlier
  stays on file. Before, the journal was first written in the failure
  handler: a TODO `SQLITE_FULL` followed by a journal `ENOSPC` lost both the
  partial outcome and the record. A finishing answer after an attempt whose
  outcome never reached the file carries `countsIncomplete`.
- **The panel's selector** (Session / Task / Project) is in memory: every new
  window opens on the session's list, and the two stored preferences are
  unchanged. `TodoSync` always holds the session's list and loads a wider one
  only while it is on display. A blocker's title, and a tool label's, is
  looked up in the one list concerned (`todoTitlesByList`), never across
  lists. An empty session list is still the rail; its two small buttons lead
  to the wider lists.

#### Disk space: the alert and the cleanup

`core/src/services/disk-space.ts` (settings, measuring, the guard), plugin
`plugins/builtin/disk-cleanup/`, workflow `core/workflows/disk-cleanup.json`;
server `services/DiskWatch.ts`, `routes/diskRoutes.ts`; desktop
`components/DiskSpaceAlert.tsx` + `DiskSpacePanel.tsx`.

- **What is watched.** `~/.synagent`, the paths in `~/.synagent/disk.json`
  (`SYNDATIS_DISK_CONFIG_FILE` overrides it; the vitest configs point it at a
  temp path and set `SYNDATIS_DISK_WATCH_DISABLED=1`), and the directories
  sessions work in, grouped by filesystem. A disk with less than
  `thresholdPercent` free (5) is low. Checked every `checkMinutes` (5); the
  settings are re-read on each check.
- **The alert**: `GET /api/disk`, and in the desktop sidebar a red disk icon
  beside the notifications while a disk is low or a cleanup runs; the
  toolbar's **Disk space** opens the panel (disks, cleanups, settings, Clean
  up now). `PUT /api/disk/config` saves settings (a bad value is refused),
  `POST /api/disk/cleanup` starts one by hand.
- **The cleanup** is the `disk-cleanup` maintenance workflow, filed under
  General and hidden from the timeline like the consolidator, one at a time, a
  disk's next automatic one `cooldownMinutes` (60) after its last. Its agent
  surveys (`disk_survey`), looks inside artifact folders with `disk_inspect`
  before removing them, and removes only through `disk_reclaim` until the disk has twice the
  threshold free, then reports.
- **What `disk_reclaim` accepts** (`classifyReclaim`, the whole of its
  safety): build trees (`build*`/`dist`/`target`/`cmake-build-*` folders that
  git ignores and tracks nothing in, never in the harness's own checkout,
  whose `dist` the running server loads), a working directory's
  `.synagent/scratch` and `.synagent/logs`, `~/.synagent/logs`, and a working
  directory's `.synagent/artifacts`; each kind can be switched off (`kinds`).
  Never deliverables, notes, histories, reports, the shared artifacts store,
  the rest of `~/.synagent`, download caches, a symlink, or anything with an
  entry modified in the last `minAgeMinutes` (60). A scratch, logs or
  artifacts folder itself is pruned (its old entries only). Every removal is
  appended to `~/.synagent/disk-cleanup.log` with its reason, including the
  measured bytes freed by a partial removal that failed.
- **Inspection and failures.** `disk_inspect` is read-only metadata under the
  watched roots (depth 1–3, at most 500 entries per directory, no link traversal
  or `.git`); the general file tools stay confined to the working directory.
  The survey reports skipped paths with operation and errno (40 shown, total
  counted). Repeated access failures live beside `disk.json` in
  `disk-cleanup-failures.json`: three with the same errno block a candidate
  while its parent's uid, mode and mtime stay unchanged. It stays in the
  survey for the agent to report for the user to fix, without retrying it.
  A changed parent, successful reclaim or vanished path clears the record;
  records expire after 30 days and the newest 200 are kept.

#### MCP Integration

- **File**: `packages/core/src/classes/MCPClientWrapper.ts`
- Connects to multiple MCP servers (configured in the user-local `~/.synagent/mcp.json`, read by `MCPClientWrapper.initializeClients`)
- Auto-discovers and executes tools from MCP servers
- Includes Python sandbox support
- **Three transports**, picked by an entry's `type` (`lib/mcp-transport.ts`):
  `stdio` (default) spawns `command`; `http` (Streamable HTTP, alias
  `streamable-http`) and `sse` (the 2024 HTTP+SSE protocol) connect to `url`,
  sending `headers` with every request. The names match other MCP clients'
  configs, so an entry can be copied between them. `${VAR}` / `${VAR:-default}`
  in `url` and `headers` expands from the server's environment, so a token need
  not sit in mcp.json; an unset variable without a default is an error naming
  it, never an empty `Bearer `.
- An `http` entry whose server answers the initialize POST with 404/405 is
  retried over SSE (the spec's backwards-compatibility rule); a 401/403 or a
  refused connection is reported as is, since falling back would bury it.
- **A chat attaches servers when it needs them** (`server/src/sessions/mcp-attach.ts`):
  every chat has `mcp_servers` (what mcp.json configures, with abilities) and
  `mcp_attach` (connect one; its tools are there from the next step, the name
  goes into `agent_config.mcpServers` so a resume reconnects it, the
  connection closes with the chat). A chat's servers used to be fixed at
  creation, and the desktop's quick "chat about this" chats have none: a
  profiling chat never had rocprof-studio's tools although it was configured
  and running (2026-10-24). Not every server up front: most are stdio, a
  process each.
- A server that fails to connect is **recorded, not thrown**:
  `getConnectionError(name)` says why, and one bad entry never stops the rest.
  `POST /api/mcp-servers/test` answers 502 with that reason (it used to answer
  `ok: true` with zero tools), and `transport` says which protocol answered.
- A remote session the server dropped (an HTTP 404 on either protocol's POST,
  or the SDK's own "Not connected") is reconnected once and the call re-sent.
  Both mean the call never ran, so no side effect repeats. `isSessionGone`
  (`lib/mcp-transport.ts`) counts **only the transport's own errors**: an
  `McpError` is the server's answer — it got the call, which may have run —
  even when its code is 404 or its message says "Not connected", and
  "Connection closed" (a request pending when the transport closed) is
  ambiguous too. Neither is retried.
- Parallel calls that hit a gone session share one reconnect. The replacement
  is **installed before the old client is retired**, and the old one is closed
  only once its in-flight calls settle: a client still in `clients` while it
  closes hands new calls to a dying transport, and closing under a pending call
  aborts it with "Connection closed" — neither of which is retried.
- A failed reconnect **keeps the old client installed**, so the next call finds
  the session gone again and retries: a server that was only restarting comes
  back. Dropping it left "Client not found" for the rest of the session.
- `close()` sets `closed`, waits for reconnects in flight (one that lands
  afterwards closes its new client rather than installing it), and ends each
  Streamable HTTP session with a DELETE so the server can free it.
- Alias and env lookups are own-key only (`Object.hasOwn`): a plain object
  answers `constructor`, so `"type": "constructor"` passed validation and
  `${toString}` expanded to a function's source. URLs in errors and logs go
  through `redactUrl` (userinfo and query values masked).
- Tested on the wire against the SDK's own server transports on an ephemeral
  port (`test/unit/mcpRemoteTransports.test.ts`). OAuth is not implemented:
  a remote server that needs it must take a token in a header.

#### Token Counting & Context Management

- Real-time token usage monitoring
- Context limit checking
- Model-specific token estimation

##### Compaction (context condensation)

`TikTokenService.createCondensingPlan` splits an over-budget history into three
consecutive slices, and `BaseLLMExecutor.condenseContextIfNeeded` reassembles
them **in that order**:

| slice | fate |
| --- | --- |
| `anchorMessages` | the opening request, kept verbatim at the head |
| `summarizeMessages` | the middle, replaced by one summary |
| `preserveMessages` | the last few turns, kept verbatim at the tail |

Invariants, each covered by `test/unit/CompactionPreservesThread.test.ts`:

- **Nothing is dropped unaccounted for.** Every message is in exactly one
  slice; the middle always reaches the summariser (which falls back to
  deterministic truncation if the provider call fails). Summarising is the
  *only* strategy — `strategy` is typed `'summarize'`. The former `truncate`
  and `smart-truncate` branches were removed because both discarded the middle
  outright once the tail had eaten the budget, which is what made compaction
  read as a restart. Reintroducing either means restoring that failure mode.
- **Order stays oldest → newest.** A summary opens by restating the goal, so
  placing it after the newest turns makes the agent read it as a fresh brief
  and start over. It goes *before* the preserved tail, never after.
- **The original request is pinned**, not left to survive a summary — unless
  it is half of a tool exchange, which cannot be anchored alone.
- **Tool pairs stay intact — by snapping the cut FORWARD.** The tail must not
  begin on a `role:'tool'` message (a `tool_result` with no `tool_use` is
  rejected outright). Both directions avoid that, but only one is safe:
  snapping *backwards* pulls the assistant turn into the tail, and one
  assistant can fire dozens of calls, so a long run of results drags the whole
  conversation into the tail. Seen in production at 150 consecutive results —
  the cut rewound past all of them and compaction shrank a 214k-token history
  by nothing. Snapping *forwards* pushes the whole assistant+results group
  into the summary and makes the tail smaller, which is the right direction
  when the job is fitting a budget. An empty tail is acceptable; the anchor
  and summary still carry the thread.
- **Before and after are measured the same way.** `condensedTokens` is
  calibrated exactly as `checkContextLimit` calibrates its input. Comparing a
  calibrated before against a raw after manufactures a reduction out of the
  calibration ratio alone, which is how a compaction that removed *nothing*
  reported a 46% saving and hid the bug above.
- **The tail is the last few turns, not whatever fits.** A turn opens at a
  user message; the tail is as many of the last three (`RECENT_TURNS`) as fit
  the budget. When not even the current turn fits (one long tool loop) it is
  that turn's last six steps (`RECENT_STEPS`), and failing that its most
  recent messages by size. A tail sized to fill the budget kept half the
  window verbatim, so a long chat compacted only to grow back past the limit
  a few turns later.
- **The compact button always compacts** (`ChatSession.compactNow`): it aims
  just under the chat's size, or half the window when that is lower, and its
  outcome (refused mid-turn, nothing to summarise, failed) is an ephemeral
  `notice`. It aimed at half the window only, and answered with `progress`
  events no client renders, so on a smaller chat the button did nothing
  visible. A plan with nothing between the anchor and the tail is reported
  as not applied.
- **What is summarised is kept on disk.** Before summarising, the middle is
  appended to a Markdown history file (`lib/history-archive.ts`): numbered
  messages, reasoning, tool calls and results included, the opening request
  as #1, earlier summaries not recorded twice. A chat's file is
  `<working dir>/.synagent/history/<session id>.md`, so it runs on across
  compactions and resumes; another executor gets its own file in that folder
  (`SYNDATIS_HISTORY_DIR` overrides it; the vitest configs set it). The
  summary names the file and the message range, and the agent reads it back
  with `fs_read` / `fs_search`. The summariser is also shown each step's tool
  calls: a step that only called tools has no text and was left out.
- **Reasoning goes back without its loops** (`lib/reasoning-loops.ts`, the
  OpenAI-compatible converter): every assistant step keeps its trace, minus
  sentences repeated within that step. Looping reasoning in context makes the
  next steps loop: replaying one compacted DeepSeek chat, 67–82% of the new
  reasoning was repeats (one sample looped 20k characters and answered
  nothing); with the kept steps' repeats removed, 0–3%. Stored histories, the
  transcript and the history file keep the original. Anthropic's signed
  thinking is never altered.
- **Reasoning is sent back and counted.** Every executor round-trips an
  assistant turn's thinking, and `wireText` counts it. Uncounted, a DeepSeek
  chat's 1.9M characters of reasoning read as half the window while the
  gateway (which counts it when tools are present) saw over 1M tokens and
  answered every turn with a bare 400 (`sess_1000000000000_00000000`,
  2026-10-13).
- **The plan is cut with the trigger's own yardstick.** Each message is
  costed once by `countTokensForMessages` — content, reasoning AND tool-call
  arguments (`wireText`) — and the budget is converted from the provider's tokens to
  ours by the calibration ratio before planning. The planner used to cost
  content at length / 4 against the calibrated budget: a 1.3M-token chat
  planned as fitting 524K, and five compactions removed ~60 tokens each
  (`sess_1000000000000_00000000`, 2026-10-11). `CompactionFitsTheTarget.test.ts`
  asserts a compaction reaches its target.
- **A middle too big for one summary request is summarised in parts**
  (`summaryChunkChars`: half the window, ~3 chars a token), oldest first, then
  merged; a part that fails keeps an excerpt. Sent whole it overflowed the
  summariser too, and the 2,000-character fallback read as a new task.
- **A bare 400 past the window is an overflow** (`looksLikeContextOverflow`):
  StepFun answers an over-long request with "400 The input you provided is
  invalid", which no overflow wording matches; when our own estimate already
  exceeds the window, the history is compacted and the request retried.
- **The pending prompt is not stored.** `estimateWithCondensing` reserves its
  tokens but plans over the real history only; the caller appends it at
  dispatch, so including it here would show the model the same instruction
  twice.
- **Every request's fixed text is counted.** `checkContextLimit` adds the
  system prompt and the tool definitions (`requestOverheadTokens`) to the
  history; the plan gives the history what they leave. A coding chat's 33
  tool schemas were 8,474 tokens of a 65,536-token window that no estimate
  included. Per-message counts are cached, so a check costs only the new
  messages.
- **A tool loop checks before each follow-up request**
  (`compactBeforeFollowUp`, OpenAI-family executors): past 75% of the window
  it compacts to half, the rule chats and workflow states apply before each
  prompt. A single long turn had no check, so it grew until the provider
  refused it: four SACB requests of 65,595–66,045 tokens against
  65,536-token slots, each estimated above the window already. A compaction
  that cannot get under 75% is not repeated in that turn.
- **An empty reply after tool rounds continues the turn**
  (`withEmptyResponseRetry`, `lib/turn-recovery.ts`). The retry keeps the
  turn up to its last tool round with every call answered (or a compaction
  summary written during it) and sends a `[recovery]` note: the reply was
  discarded, the results above stand, these files were changed by
  `fs_write` / `fs_edit`. Only a turn with no answered round starts over.
  The three-attempt limit is unchanged; after the last one the finished
  rounds stay in the history. The turn's start follows compaction. Before,
  every retry went back to the turn's prompt: a reasoning-only reply that
  filled the window after eighteen messages of work left two, and the model
  read everything again with its edits on disk and no record of them.

###### Compaction has to survive a restart

`chat_history` keeps **two** histories per row, and they are not
interchangeable:

| column | what it is |
| --- | --- |
| `message_history` | the display transcript (`ChatSession.messages`) — append-only, because the user scrolls the whole conversation |
| `executor_history` | `executor.getMessages()` after this turn, i.e. the **compacted** history |

`SessionManager.resumeChatSession` seeds the executor from `executor_history`
when the row has one, and only falls back to rebuilding wire messages from the
transcript for rows written before the column existed. Rebuilding from the
transcript discards every compaction the session performed, so a chat that had
compacted several times used to return at its full original size and could no
longer fit its own window — worse, the transcript→wire rebuild is lossy, while
the stored executor history is already in wire shape.

`ChatSession.doPersist` omits `executorMessages` when the executor is still
empty (the provisional write for a user turn runs before the executor sees
it). The store treats `undefined` as "no opinion" and `COALESCE`s the existing
value, so a writer that has none — title generation, say — cannot wipe it.

Covered by `test/unit/services/ChatHistoryStore.test.ts` and the
`resumeChatSession — executor history seeding` block in
`test/unit/sessions/SessionManager.test.ts`.

**A resumed history is repaired before use.** The executor history is
checkpointed after each tool result, so a session that dies mid-turn (crash,
power cut) resumes at an assistant `tool_calls` whose results were never
recorded, and every provider refuses the next turn ("must be followed by tool
messages responding to each tool_call_id"). `repairToolExchanges`
(`packages/core/src/lib/history-repair.ts`) gives each unanswered call a
result that says it was interrupted and drops results that answer no call.
It does not truncate back to the last user message: the answered calls are
side effects the model already performed, and losing that record invites it
to perform them again.

#### Spawned MCP servers must not outlive us

`packages/core/src/lib/child-reaper.ts`. An stdio MCP server is an ordinary
child process; nothing in the OS ties its life to ours. Three layers, because
three different things can happen:

1. **Normal close** — `reapChild` SIGTERMs and escalates to SIGKILL. It waits
   on the `exit` event, *not* `ChildProcess.killed`: that flag means a signal
   was delivered, so it is true the instant `kill()` returns. The previous
   poll loop around it fell straight through and never escalated.
2. **We are terminated** — `installShutdownHandlers` in
   `packages/server/src/server/main.ts` runs `closeServer` on SIGTERM/SIGINT/
   SIGHUP. Node's default action exits immediately and runs nothing, so
   without this every spawned server is abandoned. `closeServer` closes the
   knowledge base first: it is spawned lazily and owned by no handler, so
   `shutdownAll()` alone leaves it running.
3. **We are SIGKILLed** (OOM killer) — no code of ours runs, so the kernel has
   to be told in advance. `withParentDeathSignal` wraps the command in
   `setpriv --pdeathsig TERM --`, which `exec`s (no fork), so the process
   stays our direct child and the transport is unchanged. Linux +
   util-linux ≥ 2.33; elsewhere it returns the command untouched.

**Not the process group.** The MCP SDK hard-codes its spawn options and does
not pass `detached`, so the child is in *our* group — `kill(-pid)` would signal
the server itself. Moving it afterwards needs `setpgid(2)`, which Node does not
expose.

This is not hypothetical: `grizabella-mcp` does **not** exit when its stdin
closes. An abandoned one holds the graph database open and keeps writing to a
WAL nobody owns, which is how a torn WAL is produced — the knowledge base ran a
full day with its graph tier dead and only object upserts working.

#### Instrumentation

- **File**: `packages/core/src/lib/instrumentation.ts`
- Event-based monitoring system
- Event types: `PromptExecutionStarted`, `ToolCallFinished`, `AgentResponse`, etc.
- Supports multiple handlers via `CompoundInstrumentation`

### LLM Provider Support

The system supports multiple LLM providers. The only LLM provider SDKs declared as dependencies of `packages/core` are:

- OpenAI (`openai`)
- Anthropic (`@anthropic-ai/sdk`)
- Mistral (`@mistralai/mistralai`)
- Google (`@google/genai`, used by `GeminiLLMExecutor`; `@google/generative-ai`, used by `GeminiProvider`)

LMStudio, Ollama, OpenRouter and Chutes are **not** SDK integrations:
`ConnectionService.createExecutor` routes `lmstudio`, `ollama`,
`openai-compatible`, `openrouter` and `chutes` through `OpenAILLMExecutor` over
an OpenAI-compatible HTTP API (Ollama and LMStudio get local default base URLs).
There is no `@lmstudio/sdk`, `ollama` or `@huggingface/transformers` dependency
anywhere in the tree.

### Path Aliases

The project uses TypeScript path aliases for clean imports:

- `@syndatis-agent/core/*` → `packages/core/src/*`
- `@syndatis-agent/desktop/*` → `packages/desktop/src/*`
- `@syndatis-agent/server/*` → `packages/server/src/*`
- `@syndatis-agent/harness/*` → `packages/harness/src/*`
- `@syndatis-agent/cli/*` → `packages/cli/src/*`

`packages/syndatis` is a private extension package, not a root path alias. Open packages must not depend on it. Proprietary handlers consume the stable `@syndatis-agent/server/handlers` export rather than server source paths; run `pnpm check:boundaries` to enforce both directions.

`check:boundaries` enforces two different things, and they have different scopes:

- **Import boundaries** — package sources only. Prose is free to name
  `packages/syndatis`; the docs explaining this boundary necessarily do.
- **Disclosure** — customer and asset names, over *everything the repository
  carries*: package sources, the root files, `docs/`, `scripts/`, `.github/`.
  The file list comes from `git ls-files -c -o --exclude-standard`, so it
  covers untracked files that are about to be committed and skips gitignored
  working data (`.synagent/`, build output) that never ships.

The name patterns live in `scripts/boundary-patterns.local.json`, which is
gitignored — the names are themselves confidential, so listing them here would
leak through this repository exactly what the check exists to protect. Copy
`scripts/boundary-patterns.local.example.json` to create it. **Without that
file the disclosure half checks nothing**, so the script says so on every run
rather than reporting a clean tree it never examined.

Cross-package runtime imports such as `@syndatis-agent/api-client` and `@syndatis-agent/session-view` use declared workspace dependencies and each package's public exports; do not add source-tree aliases for them.

### Desktop Client Structure

- **Rust shell** (`src-tauri/src/lib.rs`): first calls `adopt::discover()` — if a shared server is already up it joins that one and spawns nothing. Otherwise it picks a free port, spawns `node packages/server/dist/src/server/main.js` as a sidecar on desktop (`cfg(desktop)`), and reaps it on exit. `stop_sidecar` is a no-op for an adopted server, so exit never kills a server the shell did not start. Mobile (`cfg(mobile)`) skips the sidecar — the frontend falls through to `FirstRunSetup` and talks to a remote server.
- **Frontend entry**: `src/App.tsx` routes between `AgentSessionLauncher` (session-creation wizard), `AgentSessionView` (unified chat/workflow/task UI driven by the SSE event stream from `/api/agent-sessions/:id/stream`), plus modal editors for connections/personas/MCP servers/state machines/API keys. Before any of that it picks a **surface** (`src/lib/surface.ts`): the Tauri shell on Android/iOS, or a touch-first narrow browser, gets `src/mobile/MobileApp.tsx` instead.
- **Mobile shell** (`src/mobile/`): four tabs. **Now** (`MobileNow.tsx`) is the dashboard for a phone: counts of running / needing-you / paused tasks, a card per task with Status (the report in a bottom sheet), Pause, Resume and Resume-with-a-note, then the timeline stacked (`DashboardTimeline variant="stacked"`: a tap shows a span's tip rather than opening it). **Sessions** is the list grouped by project/task, with search; **Ask** is the dashboard chat; **Settings** holds the server (and its restart), dictation, layout and **Manage**: the desktop's own Connection, Persona, MCP server and Workflow editors, the disk-space panel and self-improvement, each as a screen (`MobileManage.tsx`; their grids fold to one column, the workflow editor stacks its panes under 760 px). Now also says a low disk (`diskAlert`/`useDiskStatus`, shared with the sidebar's alert) and lists artifacts; Sessions opens a project's overview, or every project's. A session has Chat / Steps / **TODO** / Info tabs; its composer attaches a photo from the camera or images and audio (`mobile/attachments.ts`: a large or HEIC photo is redrawn as a JPEG of at most 2048 px, audio the server refuses is refused with what it takes), and Info has the desktop's session bar: goal, connection, a Claude Code/Codex chat's model and effort, title (rename, title from transcript), working directory, Browse files (`ProjectFolderView`, back closes it: `useBackClose`), deliverables, artifacts, Delete. Camera capture in the APK needs the IMAGE_CAPTURE `<queries>` entry in the android-shell plugin's manifest, and no CAMERA permission (declaring it would make the capture intent require it). A session, the launcher, a project overview or a Manage screen opens over the tabs as a screen with a history entry, so Android's back closes it. Now and the desktop's `TaskDashboard` share `useDashboard` (polling, pause/resume, status reports) and `dashboard-format.ts`. `useSessionStream` feeds the shared `@syndatis-agent/session-view` projection with no desktop-side reducer; `MobileTranscript` renders it compactly (`chatItems` folds each delegation into one card, `StepsTree` is the whole tree folded). Reasoning is off unless switched on in Info. Nothing here duplicates transcript logic: a grouping fix in session-view lands on the phone too.
- **Requests from Rust on the phone** (`src/lib/native-fetch.ts`, `src/lib/sse-fetch.ts`): inside the Tauri shell on Android/iOS every request, the session stream included, goes through `tauri-plugin-http` (a `reqwest` client) rather than the webview's `fetch`. A webview applies its own rules to a LAN address — private-network access checks, vendor policies — that no app configuration can lift; seen on a Motorola where the address loaded in the browser and failed in the app. The plugin's URL scope in `capabilities/default.json` must be `http://*:*` / `https://*:*`: URLPattern matches only the scheme's default port when the pattern names none, so `http://**` refused port 3333. There is no EventSource through Rust, so `sse-fetch.ts` parses the stream from a streaming fetch and reconnects with `Last-Event-ID`; the key travels as a header, so no stream ticket is needed, and `requireAuth` accepts a database key in the header for this reason.
- **Speech plugin** (`src-tauri/plugins/speech`, registered on every platform): on Android `SpeechPlugin.kt` drives the platform `SpeechRecognizer` and streams `partial` / `result` / `error` / `end` plugin events; the runtime forwards every `plugin:speech|<cmd>` invoke the Rust side does not handle to it, and the Rust side handles them only on desktop, answering "unavailable". The plugin manifest carries `RECORD_AUDIO` and the `RecognitionService` package-visibility query (without the query, Android 11+ reports no recogniser). `src/lib/speech.ts` wraps it and the browser's Web Speech API behind one `SpeechBackend`; tests drive both through fakes. **Dictation never leaves the device.** The plugin prefers the on-device recogniser (API 31+; on 33+ it checks the language's model first) and otherwise runs the platform one with `EXTRA_PREFER_OFFLINE` (`requireLocal`), which Android documents as offline-only. **A missing model never blocks dictation**: the plugin asks for it and records offline meanwhile (`modelDownload` in the start result). It used to refuse until the model was there, and the model never came: asked plainly, Google's recogniser opens its download screen from the background, which Android blocks. The listener form of `triggerModelDownload` (API 34+) goes through Android System Intelligence instead, whose "Download <language> update" dialog does open (verified on the API 36 emulator, Polish). Its listener callbacks did not arrive there, so nothing in the app depends on them. A plugin rejection is a plain `{message, code}` object: show it with `errorText` (`src/lib/error-text.ts`), never `String()`, which printed "[object Object]". The browser engine is used only when the user opts in (Settings → Dictation, `syndatis.mobile.webDictation`), and only in its on-device mode (`processLocally`, or the older `mode = 'ondevice-only'`); a browser that offers only cloud recognition gets no dictation. Verified on the syn36 emulator: SODA, Google's on-device engine, takes the audio.
- **Server URL resolution**: `src/lib/api.ts` probes Tauri's `invoke('get_server_url')` first (empty → fall through), then `localStorage.syndatis.serverUrl`, `VITE_SERVER_URL`, and finally same-origin.
- **Client → server contract**: `/api/agent-sessions`, `/api/chat-history`, `/api/connections`, `/api/personas`, `/api/mcp-servers`, `/api/models/*`, `/api/prompts/*`, `/api/state-machines/*`. All mounted from `packages/server/src/routes/index.ts`.

### Shared Server and Adoption

There are two ways a server comes to exist, and they must not fight:

- **Private sidecar** — the desktop app spawns one on a random port for its own use.
- **Shared server** — `@syndatis-agent/server-manager` (the tray app) runs one on a
  stable `127.0.0.1:4040` for the VS Code extension, the CLI and web clients.

Only the tray manager's Rust writes `~/.synagent/server.runtime.json`
(`packages/server-manager/src-tauri/src/runtime.rs`, mode 0600):
`{ url, host, port, pid, authToken, startedAt, owner }`. The Node server never
writes it, and neither does the desktop's private sidecar. `authToken` is that
launch's `SIDECAR_AUTH_TOKEN`, so an adopting client uses the auth path that
already exists rather than needing a human-issued API key.

The file is a **claim, not proof** — a crashed server leaves a stale one behind.
Every reader must confirm with `GET /api/health` on the URL it names before
trusting the token (`packages/desktop/src-tauri/src/adopt.rs`, `read_runtime_file`
then `is_healthy`). It is removed on a clean stop, and only when the pid still
matches.

`GET /api/health` (`packages/server/src/routes/healthRoutes.ts`) is deliberately
**unauthenticated** — its callers hold no credential yet, which is the whole
point. It exposes only what is already observable or inert: status, pid, uptime,
version, host, port, and `managed` (whether a launch token exists, never its
value). Do not add anything sensitive to it.

The manager never kills a server it did not start: an adopted server shows in
the tray as `adopted` with Stop and Restart disabled.

Override for the desktop shell: `SYNDATIS_SERVER_URL` (plus optional
`SYNDATIS_SERVER_TOKEN`) skips the handshake file entirely.

### Persona System (Core Package)

- Pre-configured agent personalities defined in JSON
- `PersonaExecutorFactory` converts personas to `AgentConfig`
- Tests: `packages/core/test/unit/PersonaExecutorFactory.test.ts`

### File Management

- **FileService**: Centralized file management
- **Location**: `packages/core/src/services/FileService.ts`
- Stores files in `~/.synagent` directory
- Handles provisioning of config and persona files

## Configuration Files

### TypeScript

- **Root**: `tsconfig.json` - Base config with path aliases
- **Package-specific**: Each package has its own `tsconfig.json`
- **Tests**: Packages with TypeScript tests use their own `tsconfig.test.json`

### Testing

- **Root pattern**: `**/*.{test,spec}.{ts,js}`
- **Excluded**: `node_modules`, `dist`, `*.d.ts`
- Each package has `vitest.config.ts` (all but `testbench`, which has none)

### Build System

- **Turbo**: `turbo.json` - Monorepo task orchestration
- **Babel**: `.babelrc` and `babel.config.cjs` for transpilation

### ESLint

- **Config**: `eslint.config.cjs` at root
- Used by all packages

## Important Implementation Notes

1. **ESM Modules**: All code uses ES modules (`"type": "module"` in package.json)
2. **Sequential Tests**: `core`, `server`, `syndatis` and `desktop` run their test files one at a time (`fileParallelism: false`, `maxWorkers: 1`); the other packages do not
3. **Real-time Token Tracking**: Built into LLMExecutor for monitoring usage
4. **Interrupt Support**: Agents can be interrupted during execution
5. **Tool Filtering**: Tools can be dynamically allowed/denied via filters
6. **State Machines**: Powerful but complex - see `StateBasedAgentFactory.ts` for patterns
7. **MCP Integration**: Automatically discovers tools from configured servers
8. **Persona System**: JSON-based agent configuration in core, with optional private extensions in the Syndatis package

## Development Tips

- Use `pnpm test:watch` during development for quick feedback
- `pnpm dev` in server package enables hot reload
- Token counting is automatic - check `getCurrentTokenUsage()` for monitoring
- Tools are async - always await tool execution
- State machines can be persisted - check state schema in `state-machine.schema.json`
- Use instrumentation for debugging agent behavior

## Key Files to Reference

- Core agent interface: `packages/core/src/classes/LLMExecutor.ts`
- Base agent class: `packages/core/src/classes/LLMAgent.ts`
- State machine agent: `packages/core/src/agents/StateMachineAgent.ts`
- Token counting: `packages/core/src/lib/token-counting/`
- State schema: `packages/core/src/state-machine.schema.json`
- Persona factory: `packages/core/src/classes/PersonaExecutorFactory.ts`
- Shared HTTP/SSE client: `packages/api-client/src/`
- Shared session projection: `packages/session-view/src/transcript.ts`
- Tauri shell: `packages/desktop/src-tauri/src/lib.rs`
- Shared-server adoption (desktop side): `packages/desktop/src-tauri/src/adopt.rs`
- Health endpoint: `packages/server/src/routes/healthRoutes.ts`
- Tray supervisor: `packages/server-manager/src-tauri/src/supervisor.rs`
- Tray menu and poller: `packages/server-manager/src-tauri/src/tray.rs`
- API-key store: `packages/server-manager/src-tauri/src/keys.rs`
- Desktop app entry: `packages/desktop/src/App.tsx`
- Typed client: `packages/desktop/src/lib/api.ts`
- Unified session view: `packages/desktop/src/components/AgentSessionView.tsx`
- Session abstraction (server): `packages/server/src/sessions/`
- Server entry: `packages/server/src/server/main.ts`
- CLI entry: `packages/cli/src/index.ts`
- Harness tools: `packages/harness/src/tools/`
- Connection service: `packages/core/src/services/ConnectionService.ts`

## Further Reading

- README.md for architectural overview
- Design documents in `docs/` directory
- State machine updates: `packages/core/src/state-machine.schema.updates.md`
- State-based patterns: `packages/core/src/agents/StateBasedAgentFactory.updates.md`
