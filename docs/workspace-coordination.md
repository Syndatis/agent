# Workspace overview and coordination

The desktop and web client share a workspace home with an overview, a coding-task
launcher, and a general coordination chat. The project/task registry still
decides grouping and knowledge scope. A directory is still only a place to
work; choosing one does not create or identify a project.

## User flow

1. Select a project under **Projects** in the sidebar (or **All projects**), inspect its tasks,
   and open any session to read the original transcript. The activity list includes
   native chats, native workflows, and the Claude Code, Codex, Antigravity, and Mistral Agents sessions.
   Every session header has a **Project dashboard** link back to its project's
   status, tasks, and activity. Project URLs (`?project=<id>`) keep the
   selection on reload and when opened in another tab, including the mobile UI.
2. Use **Update status** on a project or task to record `planned`, `active`,
   `blocked`, or `done`, a status note, and a next step. Older entries without a
   recorded status show **Not set**. Run completion never automatically changes
   task or project status.
3. **New task** selects an executor (Syndatis, Claude Code, Codex, Antigravity, or Mistral Agents), project/task, absolute working
   directory on the server, access policy for external executors, model, effort, and assignment.
   The session keeps running when the browser disconnects. Reopen it to see progress,
   stop it, answer Claude permission requests, or send a follow-up.
4. **General chat** opens a persistent coordinator conversation on a configured
   model connection. It receives a fresh overview before each user turn and can
   query knowledge, inspect sessions, create groupings, update status, and launch,
   follow up on, or stop work. Its child sessions can be inspected separately.
5. **Dashboard** (sidebar) shows every running and paused task across the projects,
   newest activity first; a task is a top-level session with everything it started.
   **Get status** has the default connection's model summarise the task's recent
   records without touching it. **Pause** stops the task and everything under it and
   records where each delegate stood; **Resume** (optionally with a note) sends the
   task that record. A server that stops with tasks running records them the same
   way, so they wait under Paused. The **timeline** shows when each task was active,
   by project, with the git pushes made from the checkouts it worked in. Reflection
   chats have separate activity rows with links to the sessions they reflect on.
   They stay part of the source task for pause and resume. The
   dashboard's own chat is a coordinator filed under General, outside any project's
   directory; it can list, pause and resume tasks as well as launch work
   (`?view=dashboard` reopens the dashboard).

The coordinator returns after launching work; it does not keep a model turn busy
polling. The overview refreshes every five seconds while visible. Ask the chat for
an updated assessment when needed. Status notes and session responses are what
their authors report, not independent proof that verification succeeded.

## Components and boundaries

| Component | Responsibility |
| --- | --- |
| `WorkspaceRegistry` | Atomic project/task metadata; status, statusNote, nextStep are optional, additive fields |
| `WorkspaceOverview` | Read-only projection of saved chat/workflow history and current session state |
| `SessionManager` | Creates/resumes native and coding sessions; deduplicates concurrent restore requests |
| `CodingSession` | Provider identity, lifecycle, transcript, approvals, persistence, cancellation, directory coordination |
| `services/coding/` | Runners: Claude Agent SDK and Codex in `runner.ts` (`codex app-server`, or `codex exec --json`), Antigravity over ACP in `antigravity-acp-run.ts`, Mistral Agents over ACP (`vibe-acp`) in `vibe-acp-run.ts` |
| `KnowledgeMcpBridge` | Authenticated HTTP/SSE knowledge tools, scoped credentials, and shared usage instructions for external providers |
| `coordinator-tools.ts` | Workspace tools attached only to coordinator chats |
| `WorkspaceHub` | Shared React overview, status editor, launcher, and coordination chat |

Coding sessions use the chat transcript contract (`type: "chat"` in a
snapshot), with `metadata.externalProvider` naming the provider (`claude-code`,
`codex`, `antigravity` or `mistral-agents`).
Creation uses `type: "coding"`. So they reuse the SSE endpoint, history
sidebar, project file viewer, and message renderer. `session_status` events
keep a coding turn running across intermediate assistant messages.

`chat_history` gets two nullable columns through the normal additive migration:
`activity_status` and `external_state`. The latter keeps the provider session id,
status, and last failure. The server saves messages and the ordered event log
together. It serializes writes on the SQLite connection so concurrent coding tasks
do not start nested transactions, and checkpoints provider ids and activity during
runs. After a server restart, a previously active coding run is **interrupted**.
Reading it never re-runs its assignment; a follow-up explicitly resumes the
provider's conversation. Provider-owned CLI/SDK session files must stay
available too.

The overview shows at most 2,000 saved chats and 200 saved workflows, plus live
sessions, and says when those history limits may apply. It shows a bounded
excerpt of the latest assistant response or workflow result/error; it makes no
extra model calls to write summaries. Full evidence stays in the original
session. This change does not import sessions from the legacy handler API into
the unified session store.

## Provider setup

Everything runs under the **Syndatis server account**, also when the client is
a remote web browser. The usual API authentication protects UI routes; the
knowledge MCP endpoint uses its own run-scoped bearer credentials.
The service account needs the provider's credentials and filesystem access.

### Claude Code

The server already depends on `@anthropic-ai/claude-agent-sdk`. The adapter uses
`query()`, captures `session_id`, and passes it as `resume` for later turns.
Use the Agent SDK's supported authentication under the server account. This is
separate from the ordinary Anthropic connection a native Syndatis chat uses.

- Read-only tasks expose `Read`, `Glob`, and `Grep` as their built-in tools and omit user/project
  settings sources so local tool permissions or hooks cannot widen that mode.
  Shared knowledge tools stay available, including recording verified findings.
- All Claude Code launches use `permissionMode: "auto"`, including resumed turns
  and the external-agent handler. Workspace-change tasks load normal user/project
  settings. Claude's classifier reviews permission requests automatically;
  requests that still reach `canUseTool` appear in the session as
  **Allow once / Deny**, showing the tool and its arguments. Each approval token
  belongs to one pending request; a replayed button cannot approve another call.
- Claude's tool-permission policy is not an OS workspace sandbox. Configured
  permissions still apply; requests that reach `canUseTool` need the user's
  answer. There is no bypass-permissions option in the launcher.
- A question Claude asks with `AskUserQuestion` uses the session's question
  form. One marked `multiSelect` takes several options: checkboxes in the
  desktop, phone and VS Code views, a comma-separated list in the CLI, and
  `POST /api/agent-sessions/:id/input` with `{ "options": [...] }` over the API.
- SDK abort/close and the child reaper handle shutdown. On supported
  Linux hosts the child also receives a parent-death signal.

Reference: [Claude Code programmatic usage](https://code.claude.com/docs/en/headless).

### Codex

Install and authenticate the Codex CLI for the server account. The executable is
`codex` on the server's `PATH`; `SYNDATIS_CODEX_BIN` can name an absolute executable
when a desktop/service launch has a different `PATH`.

The adapter runs `codex app-server` (one process per run, JSON-RPC over stdio,
an argv array with no shell): `thread/start` or `thread/resume`, then
`turn/start` per message. `SYNDATIS_CODEX_TRANSPORT=exec` brings back
`codex exec --json`, with follow-ups through `codex exec resume
<provider-session-id>`. `approval_policy="on-request"` and
`approvals_reviewer="auto_review"` select automatic approval review on both
first and resumed runs. An explicit
`sandbox_mode` keeps the selected read-only or workspace-write access.
The model defaults to Sol (`gpt-6.2-sol`); an explicit session model overrides it.

- Read-only or workspace-write sandbox; no full-access or approval-bypass switch.
- Eligible requests for more permission go to Codex's automatic reviewer.
  Its decisions and the configured sandbox still apply. Under `app-server`, a
  command or file-change approval Codex asks for goes to the user as
  **Allow once / Deny**, like Claude's.
- Codex questions use the session's question form, with choices and a text reply.
  Each takes one option: Codex's request has no multi-select flag.
  Async questions let Codex keep working; the answer steers the running turn or
  starts the next one. An unanswered question keeps the run open after its turn
  ends. Tool input requests return answers keyed by question id. Stopping the run
  withdraws its questions. This needs the default `app-server` transport;
  the `exec` fallback has no interactive question channel.
- Every first and resumed prompt explains how to request `require_escalated`
  for authorized SSH/network operations. A sandbox network failure is not proof
  that the remote host is down. On Linux, sandbox ownership mapping can also
  make SSH reject correctly root-owned system configuration before connecting;
  changing the host file's permissions does not fix it.
- `run_coding_agent` asks the caller to carry the authorized remote host,
  operations, write constraints and required transport into the assignment.
  It must not invent a stop-on-sandbox-failure gate or offline fallback. Explicit
  user restrictions and automatic-review denials still apply, including the
  ban on remote changes in read-only assignments.
- The adapter starts a local CLI; it does not attach desktop-managed remote
  connections automatically. Native remote protocol work must set up its real endpoint
  and authentication, and an SSH test does not count as verifying it.
- The directory must meet the CLI's normal Git-repository/trust requirements.
- Stderr is bounded and reported when the process fails. Under `exec`, a zero
  exit status without a completed-turn event is an error, not a successful run.
- Stop terminates the owned process group on Unix and escalates to SIGKILL after
  a grace period. A supported Linux parent-death signal also covers server death.

References: [Codex non-interactive mode](https://developers.openai.com/codex/noninteractive),
[Codex SDK](https://developers.openai.com/codex/sdk),
[Codex Auto-review](https://developers.openai.com/codex/auto-review),
[Claude permission modes](https://code.claude.com/docs/en/agent-sdk/permissions).

### Antigravity

An Antigravity chat drives Google's `agy` CLI through the Agent Client Protocol
(`agy acp --process-per-session`, one process per run). Install `agy`, sign in once
as the user the server runs as (`agy acp --login`, or start `agy` and sign in), and
add an **Antigravity (subscription)** connection. The binary comes from `PATH`;
`SYNDATIS_AGY_BIN` names another. Checked against `agy` 1.5.22.

**Terms of use.** Clause 6 of Google's Antigravity Additional Terms (read
2 December 2026; the page shows no effective date) allows third-party software to
run the unmodified `agy` through its supported interfaces: wrapped by a third-party UI
over ACP, called as a tool or subagent from another harness, or run headless (`agy -p`).
It bans
using Antigravity credentials such as OAuth tokens in third-party software, using the
harness as a raw model proxy for another agent loop, and sharing, pooling or reselling
an entitlement across users. A violation can suspend Antigravity access (Google says
it warns first and leaves the rest of the Google account alone). The integration is
built to stay inside that:

- The server only starts `agy`. It never reads what `agy` stores for its sign-in and
  never handles a Google token. You sign in inside `agy`.
- The connection runs coding chats, and a chat may hand an assignment to it with
  `run_coding_agent` (or a coding-agent session with `coding_agent_start`) when
  the user names Antigravity. Personas, workflows, one-shot requests, titles and the
  coordinator's launch tool never route through it. A delegated run is still the stock
  `agy` over ACP on the server user's one account, unattended; nothing retries against
  quota errors. Delegation was added at the maintainer's request on 2026-12-02, after
  this section was written for chats alone. Clause 6 and the FAQ name "calling it as a
  tool or subagent from another harness" as permitted, as long as `agy` does its own
  agent work and is not used as a raw model proxy for another agent loop. Forum replies
  from accounts that look like Google staff, written between September and 12 November
  2026 (before the clause was rewritten, and with no badge to verify them), said the
  opposite for sub-agent use in third-party loops and for unattended ACP use, and advised
  one `agy` task at a time. The server enforces that for delegates: it refuses a start
  while another delegate or an Antigravity chat is running (`takeAntigravitySlot` in
  `SessionManager`; it never refuses the user's own chats). If Google objects, drop `antigravity` from
  `CODING_AGENT_PROVIDERS` (core `lib/subagent-host.ts`) and `PROVIDERS` (server
  `services/coding/delegation.ts`).
- It uses the signed-in account of the server's own user. Do not let other people
  use that connection, and do not rotate accounts or fail over between them.
- The server never passes `--dangerously-skip-permissions`. A run that may change files
  sets agy's own `auto` mode, as Claude Code and Codex run in theirs: agy approves
  edits and commands itself and asks about what it judges irreversible, and those
  requests go to the session's approval form. A read-only run stays in `default`,
  where agy asks about every edit and command and the server refuses them without
  asking; in `auto` agy would approve a write before the server saw it.
- A quota error ends the run with the message. Nothing retries it.

Behaviour, as seen on the live CLI:

- **Models.** The model and the thinking level are separate options (`low`, `medium`,
  `high`, `xhigh`; there is no `max`). An id as `agy models` prints it, such as
  `gemini-4-neon-high`, is split into the two. A notice reports a value the
  CLI does not list, and the CLI's default stays.
- **Mode.** agy forgets a session's mode when its process ends (a session set to
  `auto` read `default` again once resumed), so the runner sets it on every run,
  before the first prompt, resumed runs included. If agy offers no `auto` or will not
  take it, the run goes on in `default` with a notice.
- **Captions.** A tool call's own one-line summary (`toolSummary`: "List directory
  contents", "Delete hello.txt") is the caption every client shows for it. `run_command`
  and MCP calls carry one; `read_file` and `write_file` do not, and show their tool name.
- **Instructions.** Rules, knowledge instructions and the TODO protocol go in through
  `_meta.antigravity.systemPrompt.append`. `agy` accepts the standard
  `systemPrompt` field but ignores it. Without the `_meta` path they go ahead of the
  first prompt.
- **Knowledge tools.** The knowledge bridge is attached as an HTTP MCP server with a
  bearer header, which `agy` supports only with `--process-per-session`.
- **Queue and steer.** A steer is sent at once as a second prompt into the running
  turn. `agy` answers the first prompt `end_turn` straight away and the steer at the
  turn's real end, so the run waits for both and shows one result. A queued message
  waits for the turn to end.
- **Resume.** A later message resumes the CLI's own session (`session/resume`, else
  `session/load` with the replay dropped). `session/close` does not destroy a session.
- **Plan usage.** The status panel's Usage shows the 5-hour and weekly quota left per
  model group (Gemini models; Claude and GPT models) and the credit balance. It comes
  from `agy -p /usage` and `agy -p /credits --output-format json`, the CLI's own headless
  reports: about two seconds each, no model turn (`num_turns: 0`), and `agy` asks Google's
  backend itself, so the server holds no token and calls no Google endpoint. ACP carries
  no quota (only the plan name, per-turn token counts and context-window use). The
  server keeps the answer five minutes (a failed read, thirty seconds), and nothing polls it. A
  window that has not started reads 0% used with no reset time; a Gemini API key has no
  plan quota (its usage is in AI Studio) and shows "no plan quota".
- **Not offered.** Goals and sign-in from the app. The status panel shows the plan name
  `agy` reports about itself (for example Google AI Pro).

`SYNDATIS_LIVE_AGY=1` turns on `antigravityLive.test.ts`, which runs a few real turns
against the installed `agy` in a scratch directory. The normal suite never needs `agy`.

### Mistral Agents

A Mistral Agents chat drives Mistral Vibe's ACP server (`vibe-acp`, the console
script of the `mistral-vibe` package) over the Agent Client Protocol, one process
per run (`services/coding/vibe-acp-run.ts`). `vibe-acp` comes from `PATH` or
`SYNDATIS_VIBE_BIN`. Add a **Mistral Agents** connection; it takes no API key and
no address. Sign in with a browser from the connections list (or the sign-in
command in the CLI and VS Code); a stored legacy `apiKey` field is ignored, and
the spawned environment withholds `MISTRAL_API_KEY`, `MISTRAL_CLIENT_API_KEY` and
`VIBE_AUTH_MECHANISM` so the browser sign-in is the only auth path. With no model
chosen on the connection, `vibe-acp` uses its own configured model; the picker
lists the aliases and thinking levels its `configOptions` report.

**Usage.** Runs draw the signed-in Mistral Vibe account's allowance, not the
API-key allowance. `vibe-acp` reports no structured plan usage to us, so the
status panel hides Usage and says it does not report plan usage here.

- **Tools.** The agent's own tool calls go through the permission bridge:
  approvals pick `allow_once`, denials `reject_once` (never `allow_always`).
  Every session sets the `ask` approval mode through `session/set_config_option`;
  a read-only run cannot start when `ask` is unavailable, and it re-applies ask
  when Vibe reports a `config_option_update` off it. In a read-only run, a
  `read`/`search` call whose effect is `file_read`/`file_search` and whose paths
  are all inside the working directory (a path starting with `~` never passes
  without asking) passes without asking; `edit`/`delete`/
  `move`/`execute` are turned down; anything else (a read outside, an unknown
  effect, a call with no path, a sub-agent `think`) goes to the session gate.
  In a workspace-write run, every other call goes to the permission packs and
  decision review as the native call it matches (`vibeGateCall`: `bash` as
  `shell_exec`, `write_file` as `fs_write`, other edits as `fs_edit`, a sub-agent
  as `run_subagent`), so it runs unasked unless a rule denies it or the packs or
  review hold it, which shows it on the approval cards and as the chat's Allow
  once / Deny; the lease-listed bridge tools above still pass without a question.
- **Knowledge tools.** The knowledge bridge is attached as an HTTP MCP server
  named `syndatis_knowledge` carrying the run's bearer token. Its tools, matched
  by the lease's `tools/list`, run without an approval prompt; any other MCP tool
  still asks. Guidance, rules and the knowledge protocol reach the agent as a
  preface to its first prompt, because `vibe-acp` has no instructions channel
  (it reads project `AGENTS.md` and `$VIBE_HOME/AGENTS.md` only for trusted
  folders).
- **Resume.** The agent's own session is stored as the provider session id; a
  later run reopens it with `session/resume` (else `session/load`, else a new
  session). No conversation history files are kept under the project; old
  files in `~/.synagent/mistral-agents/` are left untouched.
- **Between turns.** A run ends when its turn ends and nothing is waiting; the
  chat's next message starts a fresh `vibe-acp` process. Stop sends
  `session/cancel`, then `session/close` and reaps the child.
- **Environment.** Vibe keeps its state under `VIBE_HOME` (default `~/.vibe`):
  auth mechanism, OIDC tokens (OS keyring, or `$VIBE_HOME/oidc_tokens.json` with
  `VIBE_TOKEN_STORE=file`), session logs and config. The probe reads nothing from
  there and never starts a sign-in; it asks `vibe-acp` with `initialize` and
  `session/new`.
- **Not offered.** Goals, and plan-usage numbers (see above).

`SYNDATIS_LIVE_VIBE=1` (with a signed-in `VIBE_HOME`, `SYNDATIS_LIVE_VIBE_HOME`
or `SYNDATIS_LIVE_VIBE_MODEL` as needed) turns on `vibeAcpLive.test.ts`; its
evidence goes to `.synagent/artifacts/mistral-vibe-acp/live/`. The normal suite
never needs `vibe-acp`: tests point `VIBE_HOME` at a temporary directory with
`VIBE_TOKEN_STORE=file` and `VIBE_TEST_DISABLE_KEYRING=1`.

## Executor, model, and effort

A shared selector appears in the workspace task dialog, regular session launcher,
and mobile launcher. Choose **Syndatis**, **Claude Code (CC)**, **Codex**, **Antigravity**,
or **Mistral Agents** before starting. Syndatis also selects a saved connection. Model and effort are optional
session overrides. New Codex tasks default to Sol (`gpt-6.2-sol`), and Claude Code
tasks default to the catalog's Opus alias (`opus`, Opus 5.5). The server resolves and
saves the model when it creates the session, and returns `defaultModel` in the
catalog so the selector and coordinator use the same choice. An explicit choice
wins and survives a resume. Left out, effort keeps the model's default.
Switching executor, connection, or model clears incompatible prior selections.

The authenticated `GET /api/executors/:executor/models?connectionId=...` endpoint
provides the picker catalog. Codex uses the installed CLI's `app-server model/list`,
including pagination and model-specific effort levels. Claude uses the Agent SDK's
`supportedModels()` without sending a user message or saving a session.
Antigravity reads the model and thinking-level options `agy` offers over ACP
(else `agy models`). Mistral Agents lists the model aliases and thinking levels
`vibe-acp` returns in its `configOptions`.
Syndatis fetches model IDs through its selected connection. Catalogs are cached for
one minute (a finished Mistral Agents sign-in clears its catalog at once); a failed
discovery is shown, and default/custom model selection still works. Native providers without an effort adapter show a disabled effort field.
For native model endpoints, provider-level effort options still require support by
the selected model; the endpoint reports incompatible combinations.

Claude receives SDK `model` and `effort` options. Codex receives `--model` and
`model_reasoning_effort` on first and resumed runs. Native OpenAI-compatible
executors send `reasoning_effort`; Anthropic sends `output_config.effort` with
adaptive thinking; Gemini sends `thinkingConfig.thinkingLevel`. Native providers
without effort support reject explicit effort rather than ignoring it. Selected
values persist in chat/coding metadata and workflow execution settings without
changing a saved connection or global CLI configuration.

Workspace coordination and state-machine workflows use the Syndatis executor;
their setup forms still offer connection, model, and effort. Workflow overrides
apply to the default executor; roles with an explicit connection keep their own
configuration. The workflow editor's test-run dialog uses the same selector.
The coordinator can discover options with `workspace_models` and forward explicit
model/effort choices through `workspace_launch`, or `run_workflow` for a workflow. Before launching from general
chat, it asks for any missing executor, model, and effort choices, including
whether to use defaults. It follows explicit choices for the task and standing
preferences without asking again; the coordinator's own settings do not select
the task's runner. These questions are part of the coordinator's prompt and
tool instructions, also when an older conversation resumes.

A successful `workspace_launch` shows a **Session started** card in the
transcript, with the task title, executor, session id, and **Open session**
link. It appears from the saved tool result even if the coordinator
ends its turn without writing a final message. Reopening the chat restores the card;
copied links open the session through `?session=...` on desktop/web and mobile.

### Background workflows report back

A project's main chat and the coordinator have `run_workflow`, the one way they
start a registered workflow (`workspace_launch` does not). The run is a session
of its own under the chat, and the tool returns at once. The transcript shows a
card that opens the run, on the phone too. When the run finishes,
fails or loses its model connection, the server writes its result to the chat
that started it. A chat at rest starts a turn with it, a busy one gets it when
its turn is over. The same goes for any run started with a `parentSessionId`. A
run somebody stopped sends nothing, nor does one whose task is paused. The
coordinator names the project a run belongs to; a project chat's runs are filed
and work where the chat does.

A run started with a bare `POST /api/agent-sessions` belongs to no chat, so
nobody is told when it ends. `run_workflow` with `resume` continues a run the chat
started that failed, was stopped, or was cut off by a server restart. The run's
tool calls pass the permission rules, and one that needs approval waits in the
approvals list.

A connection runs as many workflows at once as its `maxParallel` allows (one when
it declares none), however they were started: `run_workflow`, a chat's workflow
tool, the API, a resume or the server's own upkeep. One more waits, in the order
they came, and its transcript says so; `run_workflow` answers `queued`, and
stopping the run takes it out of the line. A run waiting for the user's answer
frees its place and is next in line once answered. A changed `maxParallel` applies
within seconds. A run counts on the connection it was started on, not on others its
states name. Plain chats, and workflows that run inside another agent's turn
(`run_adhoc_workflow`, a persona's workflow, a sub-workflow), are not counted.

References: [Codex model discovery](https://developers.openai.com/codex/app-server),
[Codex reasoning configuration](https://developers.openai.com/codex/config-reference),
[Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort).

## Shared knowledge MCP

Every Syndatis-launched Claude Code, Codex, Antigravity and Mistral Agents turn
automatically registers `syndatis_knowledge`. This includes resumed turns and the
older Claude handler's streaming, non-streaming, and summary paths. The server
edits no global CLI configuration.

The server exposes the knowledge-base plugin's tools (queries, topic browsing,
individual entries, versioned writes, retirement, conflict curation, the
activity log, session history, guidelines and skills), the hardware queue,
deliverables and artifacts (their reading tools only for a read-only run), the
TODO tools when the run works in a list, `session_send_message` on a run that
may write ([cross-session-messaging.md](cross-session-messaging.md)), and
`coding_agent_start`, `coding_agent_wait`, `coding_agent_stop` and
`list_coding_models`, so the coding agents can start each other.

`coding_agent_start` returns a session id at once; `coding_agent_wait` collects
the report, waiting up to 10 minutes a call. The child is a session of its own
under the caller, in the caller's TODO, shown as a box in the caller's
transcript, and stopping the caller stops it. A chain of coding agents is at
most 2 deep. A caller may have 3 children running per provider, so three Codex
runs still leave room for a Claude Code one. Antigravity takes one delegated run
at a time on the whole server, and none while an Antigravity chat runs. A
read-only caller starts read-only children only.

The same sessions can run one of our **personas** (Orchestrator, Coder++, a
researcher or reviewer) on a native model connection, as a native chat does with
`run_subagent`: `list_personas` names the personas and the native connections
(a persona uses its own, else the default one), `persona_start` returns a `run_id`
at once, `persona_wait` collects the report (up to 10 minutes a call, as for
coding agents) and `persona_stop` ends one. `persona_start` takes `access`
(`read-only` by default; a persona that writes code, runs commands or delegates,
such as Coder++ or the Orchestrator, needs `workspace-write`), `connection` (an
id or name), `directory`, `title` and `todo`.

A persona run is part of the calling session, not a session of its own:

- Its steps are a box in the caller's transcript, it works in the caller's TODO
  (an assignment element, which its own new work nests under), and it stops when the caller is
  stopped or `persona_stop` is called. It does not survive a server restart; a
  finished run's result is kept 30 minutes.
- Its native tool calls pass the same permission gate as a native chat's (packs,
  then decision review, `docs/native-permissions.md`). Claude Code's and Codex's
  own permission systems never see them, and with no gate every call would be
  allowed. A call that needs approval shows as the caller's own question
  (`permission:allow:<id>` / `permission:deny:<id>`, as in a native chat), and the
  desktop and phone approval cards answer it too. The caller is not unloaded while
  a run works for it.
- A read-only caller starts read-only runs only. A read-only run keeps the
  reading, search, web and knowledge tools; it cannot change files, run commands,
  delegate to other personas, or start coding agents.
- At most 3 runs work at once per caller, and no more on one connection than
  its `maxParallel` allows (one when it declares none).
- `SYNDATIS_LIVE_PERSONA=<native connection id>` turns on `personaRunsLive.test.ts`,
  which runs five real assignments (about 80 s) through the bridge's MCP wire with a
  coding session that has a fake runner, so no Claude Code or Codex quota is spent:
  the listing, Coder++ writing a file and running a command, a pack that denies the
  shell, a read-only Orchestrator, and an Orchestrator delegating to a researcher.
  While it runs, the default native connection points at the same one.
- The persona may delegate to any persona it names in `allowedSubagents` (the
  caller is the orchestrator, so nothing further limits it), down to the usual
  nesting depth. It cannot start coding agents: `run_coding_agent` reports itself
  unavailable there, so a chain never goes from a CLI session through a persona
  back to a CLI.

The provider receives the same knowledge protocol as native sessions: query first,
record durable verified findings before reporting, choose the correct scope, and
report an unavailable engine accurately. Claude receives it in its appended
system prompt, Codex at the head of its input, Antigravity through
`_meta.antigravity.systemPrompt.append`, and Mistral Agents as a preface to its
first prompt. The MCP server declares no
`instructions`, so the protocol is not sent twice.

Each turn receives a random bearer credential restricted to that session's project
and task. The credential is revoked at completion, failure, cancellation, or server
shutdown; a resume issues a new one. Codex receives it through a child-only environment
variable referenced by its MCP configuration. Claude receives it through the SDK's
MCP HTTP headers. It is not the Syndatis API key and is not saved in Syndatis session
metadata or global provider configuration. Provider processes have to receive
the credential, and provider-owned diagnostics may have their own storage policy.

Reads include global entries plus the run's project/task entries. ID lookups,
history links, and mutations also enforce this boundary. Write provenance records
the provider, Syndatis session id, and working directory. Filesystem read-only mode
still allows knowledge writes. Deleting the project or task invalidates further
tool calls. The endpoint does not expose workspace administration or execution.

| Transport | Endpoint |
| --- | --- |
| Streamable HTTP, used by Claude and Codex; responses stream as SSE | `POST /api/mcp/knowledge` |
| Legacy HTTP+SSE | `GET /api/mcp/knowledge/sse`, with a server-advertised `POST /api/mcp/knowledge/messages?sessionId=...` |

Both transports require `Authorization: Bearer ...` on every request; cookies,
Syndatis API keys, and query-string tokens do not grant access. Legacy SSE message
channels are bound to the credential that opened them.

For HTTPS deployment, set the URL the provider processes can reach:

```sh
SYNDATIS_KB_MCP_URL=https://agent.example.com/api/mcp/knowledge
```

Use your HTTPS reverse proxy: keep the public Host header, forward Authorization,
and turn off response buffering for these endpoints. Set `TRUST_PROXY` for the
real proxy topology as described in [server.md](server.md).
Or the Node listener can serve HTTPS directly:

```sh
SYNDATIS_TLS_CERT_FILE=/path/to/fullchain.pem
SYNDATIS_TLS_KEY_FILE=/path/to/privkey.pem
SYNDATIS_KB_MCP_URL=https://agent.example.com:4040/api/mcp/knowledge
```

Both certificate files are required. The URL must match the certificate and use a
CA the provider processes trust; certificate verification stays on.
Without TLS configuration the local desktop/sidecar default is
`http://127.0.0.1:${PORT:-4040}/api/mcp/knowledge`. Plain HTTP is accepted only on
loopback. Non-loopback URLs require HTTPS, and the server checks Host and Origin.

References: [Claude Agent SDK MCP](https://code.claude.com/docs/en/agent-sdk/mcp),
[Codex MCP configuration](https://developers.openai.com/codex/mcp).

## Main chats

A project's chat (opened from the project, or **General chat**) and the
dashboard's coordinator do the work themselves. Both have the file, shell, code
navigation, git, web, knowledge-base and TODO tools, `run_subagent`,
`run_subagents` and `run_coding_agent`, and [scheduled jobs](jobs.md). Their
prompt tells them to delegate only for parallel questions, long pieces of work or
an independent review (`services/main-chat.ts`). The server adds the tools when
the chat is loaded, so older project chats get them too. On the phone, a new chat
with no persona is a main chat, and that is what the launcher starts on until you
pick one.

`run_adhoc_workflow` refuses a definition whose only work is one state that runs
a command, when the caller has `shell_exec` itself.

## Coordinator tools

The `coordinator: true` chat creation flag is saved, so the tools come back
when the conversation resumes. Ordinary chats do not receive workspace control tools.

| Tool | Behavior |
| --- | --- |
| `workspace_overview` | Project/task metadata and recent activity; optional scope filter |
| `workspace_catalog` | Persona, workflow, and connection identifiers without credentials |
| `workspace_models` | Executor-specific model and effort choices |
| `workspace_session` | Status and bounded transcript tail of a named session |
| `workspace_knowledge` | Query global plus an explicitly selected project's/task's knowledge |
| `workspace_create` | Create a project or a task |
| `workspace_update` | Record status, evidence note, and next step |
| `workspace_launch` | Launch Claude Code, Codex or a persona chat |
| `run_workflow` | Start a registered workflow in the background, or resume one; its result comes back as a message |
| `workspace_send` | Send a follow-up to a session at rest |
| `workspace_stop` | Request cancellation of a live session |
| `workspace_tasks` | List the running and paused tasks, newest activity first |
| `workspace_pause` / `workspace_resume` | Pause a task (and what runs under it), or resume it with the stored record and an optional note |
| `workspace_goal` | Set, change or clear a top-level chat's goal |

Knowledge queries keep to scope: the coordinator picks one valid project/task
for each query instead of getting an unfiltered dump of the base. An
unavailable knowledge service is reported as unavailable. Launch prompts can carry
relevant findings the coordinator selects. External providers also query
the knowledge bridge directly using their own scope. They do not inherit unrelated
Syndatis MCP servers. Native persona launches keep their configured delegation policy.

A message sent to a busy coding session is queued (delivered when the turn
ends) or steered into the running turn; a second run of the same session is
refused. Two coding sessions may share a checkout: the second gets a
transcript notice naming the other, since edits from both land in the same
checkout. Nothing locks the directory against terminals, native workflow tools
or other server instances. Use separate checkouts for parallel edits.
Nothing creates worktrees automatically.

## Session info

The **ⓘ** button beside a session's title shows when the session started, how
many turns it has run, the connection and model it runs on, and the project and
task it is filed under; on a phone the same facts are in the session's Info tab.
They come from `GET /api/agent-sessions/:id/info`, read when the panel opens. A
chat's turns are the messages that started one (a message steered into a running
turn did not); a workflow run has no messages, so its calls to the model are
counted, those of the agents it delegates to included. Both are counted from the
stored event log, so compaction and restarts do not change them.

## Reflection chats

**Reflect** in a session's bar (desktop and phone) opens a native chat about that
session: what it is doing, whether it is on track, what to tell it. The chat is
filed under the session's project and task, works in its directory, and runs on
the default native connection unless the request names another
(`POST /api/agent-sessions/:id/reflect` with optional `connectionId`, `model`,
`effort`, `title`; `GET /api/agent-sessions/:id/reflections` lists a session's
reflections, newest first). It does not do the session's work. Each turn it gets
the session's current state, and it has four tools:

| Tool | What it does |
| --- | --- |
| `reflect_status` | The session now: status, goal, queued messages, a question it waits on, what runs under it, its latest messages |
| `reflect_history` | The session's whole stored log: with no range, its latest events; `before_seq` / `after_seq` page through it, `types` and `search` filter it, `seq` reads one event in full |
| `reflect_nudge` | Queue a message for the session or steer it into the running turn (an idle session starts a turn; a workflow run that takes no messages refuses it); the receiver sees it came from the reflection chat |
| `reflect_wait` | Hold the reflection's turn until the session comes to rest (no turn running, no question waiting) or `timeout_seconds` pass (default 600, at most 86,400) |

With `reflect_wait` a reflection can supervise: wait for the work, read the log,
then nudge. Its prompt tells it to nudge only when the user asks or agrees to the
text, and to wait only when the user asked it to watch. Stopping the reflection
ends a wait at once. A user's or reflection's message resets the session's
[message hop count](cross-session-messaging.md#loops-duplicates-and-hops).

## Followup chats

**Followup** in a chat's bar (desktop, phone, and VS Code) opens a new chat on
any chosen active connection — native or coding agent — to continue or follow up
on the previous session (`POST /api/agent-sessions/:id/followup` with optional
`connectionId`, `model`, `effort`, `title`, `handoffNote`;
`GET /api/agent-sessions/:id/followups` lists followups opened from a session,
newest first).

The new chat is filed under the previous session's project and task, works in
its directory, and starts ready for the user to direct how to perform the
followup. Its system prompt identifies the previous session and connection
(connection name, provider, model, and effort). When `handoffNote: true` is
checked, the server first asks the previous model to write a handoff note
detailing the work done up to date, includes that note in the new chat's system
prompt, and posts it as a notice in the new chat (also expandable from the
followup banner).

Both native and coding-agent followup chats receive two read-only history tools
(no nudging or waiting):

| Tool | What it does |
| --- | --- |
| `followup_status` | The previous session's current state: status, goal, connection/model, directory, what runs under it, and latest messages |
| `followup_history` | The previous session's stored event log: latest events by default; `before_seq` / `after_seq` page through it, `types` and `search` filter it, `seq` reads one event in full |

## REST and validation

- `GET /api/agent-sessions/overview[?projectId=...&taskId=...]`
- `POST /api/agent-sessions` with `{ type: "coding", provider, projectDirectory,
  projectId?, taskId?, title?, model?, access? }`
- `POST /api/agent-sessions` with `{ type: "chat", coordinator: true,
  connectionId?, ... }`
- Existing snapshot, stream, messages, interrupt, input, and deletion endpoints.
- Existing project/task PATCH routes also accept `status`, `statusNote`, and `nextStep`.

The automated tests use temporary SQLite/registry stores, SDK fixtures, and real
fake-provider subprocesses. They cover resume identity and event replay, restart
interruption, permissions, concurrent writes, overlapping directories, failed and
truncated provider responses, stdin/JSONL handling, cancellation escalation,
overview merging/scopes, launch payloads, status editing, and coordinator creation.
No test needs paid inference or changes the user's saved workspace.

Knowledge transport tests use real MCP SDK clients over HTTP/SSE, certificate-
verified HTTPS, and a fake Codex subprocess that calls the real bridge. They cover
scope isolation, attributed writes, malformed input, origin/host checks, token
renewal and revocation, and legacy SSE session ownership. Provider SDK fixtures
verify Claude configuration; authenticated provider inference stays a separate
deployment smoke test.

The workspace home lives in the desktop/web app, and the phone's launcher shares
its executor selector. The VS Code extension and the CLI have dashboards of their
own (see their READMEs).
