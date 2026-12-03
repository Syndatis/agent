# Restart, completion notifications and self-improvement

The desktop opens on Dashboard unless a session deep link is present. A project
query remains in the URL as scope; it does not select the workspace view. The
mobile shell opens its existing Now dashboard, with session links taking priority.

## Restart API

All `/api/system/*` routes use the existing API authentication.

| Route | Behavior |
| --- | --- |
| `GET /api/system/status` | Returns `bootId`, `startedAt`, and whether a restart is pending. |
| `POST /api/system/restart` | Runs the restart checks and prepares a replacement. Returns 202 with `{ scheduledAt, method, bootId }`. |
| `POST /api/system/reload` | Builds core as well as running the restart checks. Pass `{ "buildCore": false }` to skip the core build. |

Every restart checks core and server types first. Reload builds core with
`--noEmitOnError`; a compiled server also builds server. A failed check returns
422 with `exitCode` and the last 12,000 characters of command output. The old
listener stays running. Concurrent requests return 409 while preparation or a
restart is pending. These operations require the source workspace and pnpm.

A server started by a supervisor with `SYNDATIS_RESTART_SUPERVISED=1` (the
tray manager does this) restarts by exiting: it runs the checks, spawns
nothing, shuts down and exits with code 75, and the supervisor starts it again
with the same token and secret. It exits 75 after a failed shutdown too. The
variable is taken out of the environment at boot, and this path comes before
the two below.

Otherwise the server restarts through systemd only when systemd started it: it takes
`INVOCATION_ID` out of its environment at boot, so nothing it starts inherits
it, and takes the systemd path only when that saved id is present and `TERM` is
not set. A server started from a terminal, or by an agent inside the service,
re-executes instead, though it shares the service's cgroup. The systemd path
derives the service name from `/proc/self/cgroup` and arms a
unique transient user timer using `systemd-run --user --on-active=3
--timer-property=AccuracySec=100ms --collect` (a timer's default accuracy is a
minute: without it the restart fired 31 s after the click). Its restart command
runs outside the service's control group. The service's existing signal handler
performs graceful shutdown. systemd signals every process of the unit at once
and tsx relays the same SIGTERM, so the server receives it twice, 22 ms apart: a
repeat within 2 s of the first is that relay and is ignored, where it used to
abort the shutdown before the running tasks were recorded. A saved
`INVOCATION_ID` without an identifiable service causes refusal rather than
guessing a unit name.

Outside systemd, a detached process starts with the same executable, arguments,
directory and environment. It acknowledges module loading over IPC before 202.
After the response finishes, the old process drains sessions and closes its
listener. The child waits for the port to be free, initializes its stores and
binds; the old process exits after the new listener acknowledges readiness.
An early spawn/startup failure preserves the old listener. A failure after
shutdown has begun cannot restore the old process's sessions; it is logged and
the process exits with failure. This is not a zero-downtime deployment protocol.

`GET /api/health` preserves the existing health fields and adds `bootId` and
`startedAt`. A server that replaced another by re-executing also reports the old
boot as `previousBootId`, so a client that held a claim on the old boot can
follow it; after a supervised restart there is none. The desktop Restart server command waits up to five minutes for
preparation, then polls health for a changed boot ID for up to 90 seconds. A
timeout is shown in the sidebar.

## Restart recovery and optional watching

Graceful shutdown stores the timestamp of the pauses it creates in
`app_state[server.restart]` before saving any, and their IDs once all are
saved. Startup atomically consumes that batch. Every `reason: restart` pause
carrying the batch's timestamp, within the age window, qualifies: matching on
the IDs lost every task when a shutdown was cut short between saving the
pauses and listing them. User pauses, older batches, and pauses
replaced after shutdown are excluded. Existing `TaskDashboard.resume()`
supplies the nudge and workflow-resume behavior. Failures are logged per task;
a second sweep cannot consume the batch again. A resumed turn that fails before
doing anything (only the resume message added, such as a gateway answering 429)
gets its pause record back, so the task waits under Paused for a manual resume
instead of being neither paused nor running.

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `SYNDATIS_AUTO_RESUME` | enabled | Set to `0` to consume the batch without resuming tasks. |
| `SYNDATIS_AUTO_RESUME_MAX_AGE_MS` | `600000` | Maximum shutdown age for automatic recovery. |
| `SYNDATIS_AUTO_RESUME_STAGGER_MS` | `3000` | Delay between resumes. |
| `SYNDATIS_HOT_RELOAD` | disabled | Set to `1` to watch core/dist and, under tsx, server/src. Changes debounce for two seconds and use the same checks. |
| `SYNDATIS_RESTART_SUPERVISED` | unset | Set to `1` by a supervisor that starts the server again when it exits with code 75; wins over `SYNDATIS_RESTART_METHOD`. |
| `SYNDATIS_RESTART_METHOD` | detected | Set to `reexec` to always re-execute. A scratch server started from inside the service picks `reexec` without it, since it inherits no `INVOCATION_ID`. |

The watcher responds to built core output; it does not compile core source on
its own. Restart checks do not prevent a separate editor from changing files
between validation and startup. Keep edits and builds serialized when deploying.

Never call the live restart route from an agent inside the service. A safe
smoke instance needs its own `HOME`, port and secrets; `SYNDATIS_RESTART_METHOD=reexec`
makes its restart method explicit.
The HOME override isolates FileService's `os.homedir()/.synagent` databases and
configuration. Stop only a PID whose environment identifies that scratch instance.

## Completion notifications

The sidebar bell polls authenticated `GET /api/session-completions?since=<ISO>`
every five seconds. Native chat and coding terminal events materialize a small
SQLite completion row; workflow completion times come from their existing
execution rows. The endpoint reads no transcripts. It excludes child sessions
and coordinators, and identifies maintenance workflows with the dashboard's
existing set. The client excludes maintenance and the currently open session.

The first successful poll establishes a baseline. Local storage, namespaced by
server URL, retains unread entries and read timestamps per session. A later
completion replaces that session's unread entry; replayed events and metadata
updates do not create a fresh completion. Opening, dismissing, or marking all
read persists the corresponding completion timestamp. Errors have a red badge
and explicit label. Interruptions are not completion notifications.

Browser notifications use only the feature-detected web Notification API,
require permission, and are emitted only while the document is hidden. The
bell offers a permission button when permission is undecided. No Tauri plugin
or capability is added.

## Self-improvement sessions

The sidebar command and Dashboard action open the same form. General mode
reviews recent sessions; targeted mode requires goals. An active native
connection and project/task are required. Up to two optional **workers** can
be chosen, each one of the user's connections: an active native text
connection, or an active Claude Code or Codex connection (the subscription
types). They default to none. For a Claude Code or Codex worker the existing
live executor catalogs populate the model and effort selectors, starting from
the connection's own model and effort, and `resolveCodingModel()`
validates/normalizes the submitted choices. A native worker runs the model its
connection names. Antigravity and Mistral Agents connections are refused: they
are chat-only, and Google's terms bar driving Antigravity's sign-in from an
automated pipeline.

Authenticated `POST /api/self-improvement` creates a persisted parent session
in the server's source workspace. It appears in history and Dashboard and uses
the existing pause/resume controls. Its checkpoint retains the current child,
next stage and prior reports. Resuming an interrupted stage reuses that child.

A finished run becomes an ordinary chat the first time it is sent a message
(`SessionManager.continueAsChat`): under the same id, on the run's connection,
in its repository, with a stage worker's tools plus delegation. The row's
config becomes a chat's (the request is kept as `selfImprovementRun`) and its
executor history is the run's goals and stage reports, so the model starts out
knowing them; the transcript is kept. Clients reconnect their stream as after a
connection switch. (A finished run used to take the message, find no stage
left and end at once with nothing said.) A run whose connection was deleted
stays a run and says so.

| Workers chosen | Ordered stages |
| --- | --- |
| None | Native plan, native implementation, native report |
| One | Native plan, worker 1 implementation, native report |
| Two | Native plan, worker 1 implementation, worker 2 review/fixes, native report |

The request carries them as `workers: [{ connectionId, model?, effort? }]`
(`model` and `effort` only for Claude Code and Codex connections); stage ids
are `worker1` and `worker2`. A request or a stored run from before workers
existed, with `claude` and `codex` settings, still validates and resumes with
its old stage ids and order (`improvementWorkers` in
`server/src/services/self-improvement.ts`), since the saved progress is a stage
index.

Each worker receives a real child session and assignment; stages run
sequentially in the shared checkout. Reports and failures remain visible in the
parent transcript. Native workers have file, shell, code, knowledge and hardware
queue tools; additional delegation tools are removed. Instructions prohibit
commits, pushes, publication, live restarts and extra coding-agent launches.
Those instructions are an agent contract, not a new filesystem or shell sandbox.

Implementation validation includes package typechecks and unit suites, a
scratch re-exec, and an HTTP smoke run with a synthetic native endpoint. Live
systemd timers, real model/CLI work, OS notification delivery and runtime hot
watching require separate deployment validation.
