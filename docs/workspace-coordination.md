# Workspace overview and coordination

The desktop and web client share a workspace home with an overview, a coding-task
launcher, and a general coordination chat. The existing project/task registry
remains the source of grouping and knowledge scope. A directory is still only a
working location; choosing one does not create or identify a project.

## User flow

1. Select a project under **Projects** in the sidebar (or **All projects**), inspect its tasks,
   and open any session to read the original transcript. The activity list combines
   native chats, native workflows, Claude Code, and Codex.
   Every session header has a **Project dashboard** link back to its project's
   status, tasks, and activity. Project URLs (`?project=<id>`) preserve the
   selection on reload and when opened in another tab, including the mobile UI.
2. Use **Update status** on a project or task to record `planned`, `active`,
   `blocked`, or `done`, a status note, and a next step. Older entries without a
   recorded status display **Not set**. Run completion never automatically changes
   task or project status.
3. **New task** selects an executor (Syndatis, Claude Code, or Codex), project/task, absolute working
   directory on the server, access policy for external executors, model, effort, and assignment.
   The session continues when the browser disconnects. Reopen it to see progress,
   stop execution, answer Claude permission requests, or send a follow-up.
4. **General chat** opens a persistent coordinator conversation using a configured
   model connection. It receives a fresh overview before each user turn and can
   query knowledge, inspect sessions, create groupings, update status, and launch,
   follow up on, or stop work. Its child sessions are independently inspectable.
5. **Dashboard** (sidebar) shows every running and paused task across the projects,
   newest activity first; a task is a top-level session with everything it started.
   **Get status** has the default connection's model summarise the task's recent
   records without touching it. **Pause** stops the task and everything under it and
   records where each delegate stood; **Resume** (optionally with a note) sends the
   task that record. A server that stops with tasks running records them the same
   way, so they wait under Paused. The **timeline** shows when each task was active,
   by project, with the git pushes made from the checkouts it worked in. Reflection
   chats have separate activity rows with links to the sessions they reflect on.
   They remain part of the source task for pause and resume. The
   dashboard's own chat is a coordinator filed under General, outside any project's
   directory; it can list, pause and resume tasks as well as launch work
   (`?view=dashboard` reopens the dashboard).

The coordinator returns after launching work; it does not keep a model turn busy
polling. The overview refreshes every five seconds while visible. Ask the chat for
an updated assessment when needed. Status notes and session responses are evidence
reported by their authors, not an independent claim that verification succeeded.

## Components and boundaries

| Component | Responsibility |
| --- | --- |
| `WorkspaceRegistry` | Atomic project/task metadata; status, statusNote, nextStep are optional, additive fields |
| `WorkspaceOverview` | Read-only projection of saved chat/workflow history and current session state |
| `SessionManager` | Creates/resumes native and coding sessions; deduplicates concurrent restore requests |
| `CodingSession` | Provider identity, lifecycle, transcript, approvals, persistence, cancellation, directory coordination |
| `services/coding/runner.ts` | Claude Agent SDK and Codex adapters (`codex app-server`, or `codex exec --json`) |
| `KnowledgeMcpBridge` | Authenticated HTTP/SSE knowledge tools, scoped credentials, and shared usage instructions for external providers |
| `coordinator-tools.ts` | Explicit workspace tools attached only to coordinator chats |
| `WorkspaceHub` | Shared React overview, status editor, launcher, and coordination chat |

Coding sessions use the existing chat transcript contract (`type: "chat"` in a
snapshot), with `metadata.externalProvider` identifying `claude-code` or `codex`.
Creation uses `type: "coding"`. This preserves the existing SSE endpoint, history
sidebar, project file viewer, and message renderer. New `session_status` events
keep a coding turn running across intermediate assistant messages.

`chat_history` gets two nullable columns through the normal additive migration:
`activity_status` and `external_state`. The latter keeps the provider session id,
status, and last failure. Messages and the ordered event log are saved together.
Writes are serialized on the SQLite connection so concurrent coding tasks do not
start nested transactions. Provider ids and activity are checkpointed during runs.
After a server restart, a previously active coding run is **interrupted**. Reading
it never re-executes its assignment; a follow-up explicitly resumes the provider's
conversation. Provider-owned CLI/SDK session files must remain available too.

The overview shows at most 2,000 saved chats and 200 saved workflows, plus live
sessions, and reports when those history limits may apply. It uses the latest
assistant response or workflow result/error as a bounded excerpt; it does not
spend additional model calls generating summaries. Full evidence stays in the
original session. Existing sessions from the legacy handler API are not imported
into the unified session store by this change.

## Provider setup

All execution happens under the **Syndatis server account**, including when the
client is a remote web browser. Existing API authentication protects UI routes;
the knowledge MCP endpoint uses its own run-scoped bearer credentials.
The service account must have the provider's credentials and filesystem access.

### Claude Code

The server already depends on `@anthropic-ai/claude-agent-sdk`. The adapter uses
`query()`, captures `session_id`, and passes it as `resume` for subsequent turns.
Use the Agent SDK's supported authentication under the server account. This is
separate from the ordinary Anthropic connection used by a native Syndatis chat.

- Read-only tasks expose `Read`, `Glob`, and `Grep` as their built-in tools and omit user/project
  settings sources so local tool permissions or hooks cannot broaden that mode.
  Shared knowledge tools remain available, including recording verified findings.
- All Claude Code launches use `permissionMode: "auto"`, including resumed turns
  and the external-agent handler. Workspace-change tasks load normal user/project
  settings. Claude's classifier reviews permission requests automatically;
  requests that still reach `canUseTool` appear in the session as
  **Allow once / Deny**, showing the tool and its arguments. Approval tokens are
  specific to the pending request; a replayed button cannot approve another call.
- Claude's tool-permission policy is not an OS workspace sandbox. Existing
  configured permissions still apply; requests that reach `canUseTool` require
  the user's answer. There is no bypass-permissions option in the launcher.
- SDK abort/close and the existing child reaper handle shutdown. On supported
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
initial and resumed runs. An explicit
`sandbox_mode` preserves the selected read-only or workspace-write access.
Model selection defaults to Sol (`gpt-6.2-sol`); an explicit session model overrides it.

- Read-only or workspace-write sandbox; no full-access or approval-bypass switch.
- Eligible requests for additional permission go to Codex's automatic reviewer.
  Its decisions and the configured sandbox still apply. Under `app-server`, a
  command or file-change approval Codex asks for goes to the user as
  **Allow once / Deny**, like Claude's.
- Codex questions use the session's question form, with choices and a text reply.
  Async questions let Codex keep working; the answer steers the running turn or
  starts the next one. An unanswered question keeps the run open after its turn
  ends. Tool input requests return answers keyed by question id. Stopping the run
  withdraws its questions. This requires the default `app-server` transport;
  the `exec` fallback has no interactive question channel.
- Every initial and resumed prompt explains how to request `require_escalated`
  for authorized SSH/network operations. A sandbox network failure is not proof
  that the remote host is down. On Linux, sandbox ownership mapping can also
  make SSH reject correctly root-owned system configuration before connecting;
  changing the host file's permissions is not the remedy.
- `run_coding_agent` asks the caller to carry the authorized remote host,
  operations, write constraints and required transport into the assignment.
  It must not invent a stop-on-sandbox-failure gate or offline fallback. Explicit
  user restrictions and automatic-review denials still apply, including the
  prohibition on remote changes in read-only assignments.
- The adapter starts a local CLI; desktop-managed remote connections are not
  automatically attached. Native remote protocol work must establish its real
  endpoint and authentication, and cannot be reported as verified by an SSH test.
- The directory must satisfy the CLI's normal Git-repository/trust requirements.
- Stderr is bounded and reported when the process fails. Under `exec`, a zero
  exit status without a completed-turn event is an error, not a successful run.
- Stop terminates the owned process group on Unix and escalates to SIGKILL after
  a grace period. A supported Linux parent-death signal also covers server death.

References: [Codex non-interactive mode](https://developers.openai.com/codex/noninteractive),
[Codex SDK](https://developers.openai.com/codex/sdk),
[Codex Auto-review](https://developers.openai.com/codex/auto-review),
[Claude permission modes](https://code.claude.com/docs/en/agent-sdk/permissions).

## Executor, model, and effort

A shared selector appears in the workspace task dialog, regular session launcher,
and mobile launcher. Choose **Syndatis**, **Claude Code (CC)**, or **Codex** before
starting. Syndatis also selects a saved connection. Model and effort are optional
session overrides. New Codex tasks default to Sol (`gpt-6.2-sol`), and Claude Code
tasks default to the catalog's Opus alias (`opus`, Opus 5.5). The server resolves and
persists the model when creating the session, and returns `defaultModel` in the
catalog so the selector and coordinator use the same choice. Explicit selections
take precedence and survive resume. Effort keeps its model default when omitted.
Switching executor, connection, or model clears incompatible prior selections.

The authenticated `GET /api/executors/:executor/models?connectionId=...` endpoint
provides the picker catalog. Codex uses the installed CLI's `app-server model/list`,
including pagination and model-specific effort levels. Claude uses the Agent SDK's
`supportedModels()` with no user messages submitted and no persisted session.
Syndatis fetches model IDs through its selected connection. Catalogs are cached for
one minute; discovery failures are shown and leave default/custom model selection
available. Native providers without an effort adapter show a disabled effort field.
For native model endpoints, provider-level effort options still require support by
the selected model; the endpoint reports incompatible combinations.

Claude receives SDK `model` and `effort` options. Codex receives `--model` and
`model_reasoning_effort` on initial and resumed runs. Native OpenAI-compatible
executors send `reasoning_effort`; Anthropic sends `output_config.effort` with
adaptive thinking; Gemini sends `thinkingConfig.thinkingLevel`. Unsupported native
providers reject explicit effort rather than ignoring it. Selected values persist
in chat/coding metadata and workflow execution settings without editing a saved
connection or global CLI configuration.

Workspace coordination and state-machine workflows use the Syndatis executor;
their setup forms still offer connection, model, and effort. Workflow overrides
apply to the default executor; roles with an explicit connection keep their own
configuration. The workflow editor's test-run dialog uses the same selector.
The coordinator can discover options with `workspace_models` and forward explicit
model/effort choices through `workspace_launch`. Before launching from general
chat, it asks for any missing executor, model, and effort choices, including
whether to use defaults. Explicit choices for the task and standing preferences
are honored without asking again; the coordinator's own settings do not select
the task's runner. This consultation is part of the coordinator's prompt and
tool instructions, including when an older conversation resumes.

A successful `workspace_launch` displays a **Session started** card directly in
the transcript, with the task title, executor, session id, and **Open session**
link. It appears from the persisted tool result even if the coordinator ends its
turn without writing a final message. Reopening the chat restores the card;
copied links open the session via `?session=...` on desktop/web and mobile.

References: [Codex model discovery](https://developers.openai.com/codex/app-server),
[Codex reasoning configuration](https://developers.openai.com/codex/config-reference),
[Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort).

## Shared knowledge MCP

Every Syndatis-launched Claude Code and Codex turn automatically registers
`syndatis_knowledge`. This includes resumed turns and the older Claude handler's
streaming, non-streaming, and summary paths. No global CLI configuration is edited.

The server exposes the knowledge-base plugin's tools (queries, topic browsing,
individual entries, versioned writes, retirement, conflict curation, the
activity log, session history, guidelines and skills), the hardware queue,
deliverables and artifacts (their reading tools only for a read-only run), the
TODO tools when the run works in a list, and `coding_agent_start`,
`coding_agent_wait`, `coding_agent_stop` and `list_coding_models`, so Claude
Code and Codex can start each other.
The provider receives the same knowledge protocol as native sessions: query first,
record durable verified findings before reporting, choose the correct scope, and
report an unavailable engine accurately. Claude receives it in its appended
system prompt; Codex at the head of its input. The MCP server declares no
`instructions`, so the protocol is not sent twice.

Each turn receives a random bearer credential restricted to that session's project
and task. The credential is revoked at completion, failure, cancellation, or server
shutdown; resume issues a new one. Codex receives it through a child-only environment
variable referenced by its MCP configuration. Claude receives it through the SDK's
MCP HTTP headers. It is not the Syndatis API key and is not saved in Syndatis session
metadata or global provider configuration. Provider processes necessarily receive
the credential, and provider-owned diagnostics may have their own storage policy.

Reads include global entries plus the run's project/task entries. ID lookups,
history links, and mutations also enforce this boundary. Write provenance records
the provider, Syndatis session id, and working directory. Filesystem read-only mode
still permits knowledge writes. Deleting the project or task invalidates further
tool calls. The endpoint does not expose workspace administration or execution.

| Transport | Endpoint |
| --- | --- |
| Streamable HTTP, used by Claude and Codex; responses stream as SSE | `POST /api/mcp/knowledge` |
| Legacy HTTP+SSE | `GET /api/mcp/knowledge/sse`, with a server-advertised `POST /api/mcp/knowledge/messages?sessionId=...` |

Both transports require `Authorization: Bearer ...` on every request; cookies,
Syndatis API keys, and query-string tokens do not grant access. Legacy SSE message
channels are bound to the credential that opened them.

For HTTPS deployment, set the URL reachable by the provider processes:

```sh
SYNDATIS_KB_MCP_URL=https://agent.example.com/api/mcp/knowledge
```

Use the existing HTTPS reverse proxy, preserving the public Host header, forwarding
Authorization, and disabling response buffering for these endpoints. Configure
`TRUST_PROXY` for the actual proxy topology as described in [server.md](server.md).
Alternatively the Node listener can serve HTTPS directly:

```sh
SYNDATIS_TLS_CERT_FILE=/path/to/fullchain.pem
SYNDATIS_TLS_KEY_FILE=/path/to/privkey.pem
SYNDATIS_KB_MCP_URL=https://agent.example.com:4040/api/mcp/knowledge
```

Both certificate files are required. The URL must match the certificate and use a
CA trusted by the provider processes; certificate verification remains enabled.
Without TLS configuration the local desktop/sidecar default is
`http://127.0.0.1:${PORT:-4040}/api/mcp/knowledge`. Plain HTTP is accepted only on
loopback. Non-loopback URLs require HTTPS, and requests validate Host and Origin.

References: [Claude Agent SDK MCP](https://code.claude.com/docs/en/agent-sdk/mcp),
[Codex MCP configuration](https://developers.openai.com/codex/mcp).

## Coordinator tools

The `coordinator: true` chat creation flag is persisted, so the tools return when
the conversation is resumed. Ordinary chats do not receive workspace control tools.

| Tool | Behavior |
| --- | --- |
| `workspace_overview` | Project/task metadata and recent activity; optional scope filter |
| `workspace_catalog` | Persona, workflow, and connection identifiers without credentials |
| `workspace_models` | Executor-specific model and effort choices |
| `workspace_session` | Status and bounded transcript tail of a named session |
| `workspace_knowledge` | Query global plus an explicitly selected project's/task's knowledge |
| `workspace_create` | Create a project or a task |
| `workspace_update` | Record status, evidence note, and next step |
| `workspace_launch` | Launch Claude Code, Codex, a persona chat, or a registered workflow |
| `workspace_send` | Send a follow-up to a session at rest |
| `workspace_stop` | Request cancellation of a live session |
| `workspace_tasks` | List the running and paused tasks, newest activity first |
| `workspace_pause` / `workspace_resume` | Pause a task (and what runs under it), or resume it with the stored record and an optional note |
| `workspace_goal` | Set, change or clear a top-level chat's goal |

Knowledge queries retain scope boundaries: the coordinator chooses one valid
project/task for each query instead of obtaining an unfiltered dump of the base.
An unavailable knowledge service is reported as unavailable. Launch prompts can
carry relevant findings selected by the coordinator. External providers also query
the knowledge bridge directly using their own scope. They do not inherit unrelated
Syndatis MCP servers. Native persona launches preserve their configured delegation policy.

A message sent to a busy coding session is queued (delivered when the turn
ends) or steered into the running turn; a second run of the same session is
refused. Two coding sessions may share a checkout: the second gets a
transcript notice naming the other, since edits from both land in the same
checkout. Nothing locks the directory against terminals, native workflow tools
or other server instances. Use separate checkouts for parallel edits.
Automatic worktree creation is not included.

## REST and validation

- `GET /api/agent-sessions/overview[?projectId=...&taskId=...]`
- `POST /api/agent-sessions` with `{ type: "coding", provider, projectDirectory,
  projectId?, taskId?, title?, model?, access? }`
- `POST /api/agent-sessions` with `{ type: "chat", coordinator: true,
  connectionId?, ... }`
- Existing snapshot, stream, messages, interrupt, input, and deletion endpoints.
- Existing project/task PATCH routes also accept `status`, `statusNote`, and `nextStep`.

Automated coverage uses temporary SQLite/registry stores, SDK fixtures, and real
fake-provider subprocesses. It covers resume identity and event replay, restart
interruption, permissions, concurrent writes, overlapping directories, failed and
truncated provider responses, stdin/JSONL handling, cancellation escalation,
overview merging/scopes, launch payloads, status editing, and coordinator creation.
No test needs paid inference or changes the user's saved workspace.

Knowledge transport tests use actual MCP SDK clients over HTTP/SSE, certificate-
verified HTTPS, and a fake Codex subprocess that calls the real bridge. They cover
scope isolation, attributed writes, malformed input, origin/host checks, token
renewal and revocation, and legacy SSE session ownership. Provider SDK fixtures
verify Claude configuration; authenticated provider inference remains a separate
deployment smoke test.

This delivery targets the desktop/web React shell. The mobile launcher shares the execution selector; the VS Code/CLI workspace views are unchanged. It does not package the
Tauri native shell, restart a running service, or automatically execute a paid
provider task as part of installing the code.
