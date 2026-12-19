# Restart, completion notifications and self-improvement

The desktop opens on Dashboard unless a session deep link is present. A project
query stays in the URL as scope; it does not select the workspace view. The
mobile shell opens its Now dashboard, with session links taking priority.

## Restart API

All `/api/system/*` routes use the usual API authentication.

| Route | Behavior |
| --- | --- |
| `GET /api/system/status` | Returns `bootId`, `startedAt`, and whether a restart is pending. |
| `POST /api/system/restart` | Runs the restart checks and prepares a replacement. Returns 202 with `{ scheduledAt, method, bootId }`. |
| `POST /api/system/reload` | Builds core and runs the restart checks. Pass `{ "buildCore": false }` to skip the core build. |

Every restart checks core and server types first. Reload builds core with
`--noEmitOnError`; a compiled server also builds server. A failed check returns
422 with `exitCode` and the last 12,000 characters of command output; the old
listener keeps running. A concurrent request gets 409 while preparation or a
restart is pending. These operations need the source workspace and pnpm.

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
reads the service name from `/proc/self/cgroup` and sets a
unique transient user timer with `systemd-run --user --on-active=3
--timer-property=AccuracySec=100ms --collect` (a timer's default accuracy is a
minute: without it the restart fired 31 s after the click). The timer's restart
command runs outside the service's control group. The service's signal
handler performs graceful shutdown. systemd signals every process of the unit at
once and tsx relays the same SIGTERM, so the server receives it twice, 22 ms
apart. A repeat within 2 s of the first is that relay and is ignored; it used to
abort the shutdown before the running tasks were recorded. With a saved
`INVOCATION_ID` but no identifiable service, the server refuses rather than
guess a unit name.

On macOS a server that a launchd job runs restarts through launchd. launchd
names the job's label in `XPC_SERVICE_NAME`, but children inherit it and
Terminal and editors set it too, so the label counts only when
`launchctl print gui/<uid>/<label>` (or `user/<uid>/<label>`) reports this
process's own pid. The server then shuts down itself, starts a detached shell
that waits for its pid to go and runs `launchctl kickstart` on the job, and
exits 0. Re-executing would leave the replacement outside the job: launchd
records the job as exited, no longer keeps it alive, and loading it again
starts a second server on a port already taken. Shutting down before the
kickstart, rather than `kickstart -k`, keeps the graceful shutdown off
launchd's exit timeout, which sends SIGKILL after a few seconds. The checks
before a restart run `pnpm` with node's own directory first on `PATH`, since a
launchd job gets `/usr/bin:/bin:/usr/sbin:/sbin` unless its plist sets one.

Otherwise, a detached process starts with the same executable, arguments,
directory and environment. It confirms module loading over IPC before 202.
After the response finishes, the old process drains sessions and closes its
listener. The child waits for the port to be free, initializes its stores and
binds; the old process exits once the new listener confirms it is ready.
An early spawn/startup failure leaves the old listener running. A failure after
shutdown has begun cannot restore the old process's sessions; it is logged and
the process exits with failure. This is not a zero-downtime deployment protocol.

`GET /api/health` keeps its other fields and adds `bootId` and
`startedAt`. A server that replaced another by re-executing also reports the old
boot as `previousBootId`, so a client that held a claim on the old boot can
follow it; after a supervised restart there is none. The desktop Restart server command waits up to five minutes for
preparation, then polls health for a changed boot ID for up to 90 seconds. The
sidebar shows a timeout.

## Updates from the upstream repository

The server can follow the repository it was cloned from
(`https://github.com/Syndatis/agent`, branch `main`, by default) and bring in
commits it does not run yet. Both are off until the user turns them on, in the
desktop's **Server updates** panel (sidebar toolbar; on the phone, Settings →
Manage) or in `~/.synagent/updates.json`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `watch` | `false` | Fetch the repository every `checkMinutes` and report new commits. |
| `autoUpdate` | `false` | Update, rebuild and restart once a check finds new commits and no session is running. It checks on the same schedule even with `watch` off. |
| `checkMinutes` | `30` | 5 to 1440. |
| `repository` | `https://github.com/Syndatis/agent` | The checkout must have a remote whose URL is this repository, in any form (https, ssh, scp-like). |
| `branch` | `main` | The branch fetched and fast-forwarded. |

"New" is counted from the commit the server booted on, not from the
checkout's HEAD, so a checkout pulled by hand but not restarted still shows
the commits the running code lacks. A check fetches only that branch into the
remote's tracking ref; `GIT_TERMINAL_PROMPT=0` makes a fetch that needs
credentials fail at once.

An update runs these steps in the checkout and stops at the first that fails:

1. fetch, and fast-forward the branch to the upstream commit (`git merge --ff-only`). A checkout on another branch, or with commits the upstream lacks, is refused and must be updated by hand; nothing is ever merged or rebased;
2. `pnpm install --frozen-lockfile`, or `--no-frozen-lockfile` in a checkout with local packages (below);
3. `pnpm build`;
4. `pnpm desktop:web:build`, when the server serves a web bundle (`packages/server/public` exists);
5. the restart above: its type checks, then the restart itself.

A checkout can hold workspace packages the repository does not track: a
private extension checked out into `packages/`, gitignored there. pnpm lists
them in `pnpm-lock.yaml`, so the lockfile on disk always differs from the
committed one, and a frozen install would refuse them. The status names them
(`localPackages`), and an update then:

- sets the local lockfile aside when the new upstream commits change it (git
  would refuse to fast-forward over it): a copy goes to
  `~/.synagent/pnpm-lock.before-update.yaml`, the committed version goes back
  in place, and the copy is put back if the merge fails. When the upstream
  leaves the lockfile alone, it stays as it is;
- installs with `--no-frozen-lockfile`: pnpm keeps the versions the lockfile
  pins and adds what the local packages need, writing them into the lockfile
  again. After a lockfile was set aside, a local package's dependencies are
  resolved afresh within their ranges.

`pnpm build` builds the local packages with the rest. A lockfile marked
`skip-worktree` reads as unchanged to git, so it is not set aside; clear the
flag on a checkout that updates this way. The local packages' own
repositories are not updated.

A failure keeps the old server running and is reported with its step and the
end of the command's output. Updated files stay in the checkout. An automatic
update waits while any session is running (looking again every minute) and is
not retried for an upstream commit it failed on; **Update and restart** in the
panel starts one at once, whatever the sessions are doing, and the restart
pauses and resumes them as any restart does. The outcome is kept in
`~/.synagent/update-watch.json`, so the server that comes back reports the
update done, or failed when it booted on another commit.

| Route | Behavior |
| --- | --- |
| `GET /api/updates` | The settings and where the server, the checkout and the upstream stood at the last check, with the last update. No fetch. |
| `POST /api/updates/check` | Fetch and compare now; may start an automatic update. |
| `PUT /api/updates/config` | Save the settings given; 400 for a wrong one. |
| `POST /api/updates/update` | Start an update; 202 with the status, 409 when there is nothing to update, the checkout cannot be fast-forwarded, or one is already under way. |

`SYNDATIS_UPDATE_WATCH_DISABLED=1` turns the schedule off (the vitest configs
set it); `SYNDATIS_UPDATES_CONFIG_FILE` and `SYNDATIS_UPDATE_STATE_FILE` move
the two files.

## Restart recovery and hot reload

The server takes a snapshot of running tasks as soon as shutdown starts,
before it waits for database writes or other cleanup. A coding CLI that
exits during cleanup stays on the recovery list. The server records each
workflow once under its execution ID, even if clients opened the run under
both its session ID and its execution ID.

Graceful shutdown stores the timestamp of the pauses it creates in
`app_state[server.restart]` before saving any, and their IDs once all are
saved. Startup consumes that batch atomically. Every `reason: restart` pause
carrying the batch's timestamp, within the age window, qualifies: matching on
the IDs lost every task when a shutdown was cut short between saving the
pauses and listing them. User pauses, older batches, and pauses
replaced after shutdown are excluded. `TaskDashboard.resume()` supplies the
nudge and workflow-resume behavior. Failures are logged per task;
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

The watcher reacts to built core output; it does not compile core source
itself. Restart checks do not stop another editor from changing files between
the checks and startup. Serialize edits and builds when deploying.

Never call the live restart route from an agent inside the service. A safe
smoke instance needs its own `HOME`, port and secrets; `SYNDATIS_RESTART_METHOD=reexec`
makes its restart method explicit.
The HOME override isolates FileService's `os.homedir()/.synagent` databases and
configuration. Stop only a PID whose environment identifies that scratch instance.

## Completion notifications

The sidebar bell polls authenticated `GET /api/session-completions?since=<ISO>`
every five seconds. Native chat and coding terminal events write a small
SQLite completion row; workflow completion times come from their execution
rows. The endpoint reads no transcripts. It excludes child sessions and
coordinators, and identifies maintenance workflows with the dashboard's own
set. The client excludes maintenance and the open session.

The first successful poll sets a baseline. Local storage, keyed by server
URL, keeps unread entries and read timestamps per session. A later completion
replaces that session's unread entry; replayed events and metadata updates do
not create a new completion. Opening, dismissing, or marking all read saves
the matching completion timestamp. Errors have a red badge and explicit
label. Interruptions are not completion notifications.

Browser notifications use only the web Notification API, where the browser
has it. They need permission and go out only while the document is hidden.
The bell offers a permission button while permission is undecided. No Tauri
plugin or capability is added.

## Self-improvement sessions

The sidebar command and Dashboard action open the same form. General mode
reviews recent sessions; targeted mode needs goals. An active native
connection and project/task are required. Choose up to two optional
**workers**, each one of the user's connections: an active native text connection,
or an active Claude Code or Codex connection (the subscription types). The
default is none. For a Claude Code or Codex worker the live executor catalogs
fill the model and effort selectors, starting from the connection's own model
and effort, and `resolveCodingModel()` checks and normalizes the submitted
choices. A native worker runs the model its
connection names. Antigravity and Mistral Agents connections are refused: they
run chats and the delegations a user asks for by name, never a stage of an
automated pipeline.

Authenticated `POST /api/self-improvement` creates a stored parent session
in the server's source workspace. It appears in history and Dashboard and uses
the usual pause/resume controls. Its checkpoint keeps the current child, next
stage and earlier reports. Resuming an interrupted stage reuses that child.

A finished run becomes an ordinary chat the first time it receives a message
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

Each worker gets a real child session and assignment; stages run
sequentially in the shared checkout. Reports and failures stay visible in the parent
transcript. Native workers have file, shell, code, knowledge and hardware
queue tools; additional delegation tools are removed. Instructions forbid
commits, pushes, publishing, live restarts and extra coding-agent launches.
They are an agent contract, not a new filesystem or shell sandbox.

Testing covers package typechecks and unit suites, a scratch re-exec, and an
HTTP smoke run against a synthetic native endpoint. Live systemd timers, real
model/CLI work, OS notification delivery and the runtime hot-reload watcher
need separate deployment checks.
