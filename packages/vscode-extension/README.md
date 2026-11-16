# Syndatis Agent — VS Code / Theia extension

Runs Syndatis chats, workflows and iterated workflows, and manages
connections, personas and MCP servers, from inside the editor. It talks to a
running `@syndatis-agent/server` over its REST + SSE API — the same surface
the desktop app uses — so anything started here shows up there and vice
versa.

## What it gives you

**Sessions**

- **New Chat** — start from a persona (its connection, system prompt and MCP
  servers are applied) or straight from a connection, and pick the project and
  task it is filed under (the last one you used is offered first).
- **Run Workflow** — pick a registered workflow; declared `inputParameters`
  are collected step by step, honouring `type`, `enum`, `required`,
  `defaultValue` and the workflow's saved `defaultParams`. `connection` and
  `projectDirectory` params get a picker rather than a text box.
- **Run Iterated Workflow** — the same, restricted to workflows marked
  `"iterative": true`, driven turn by turn from the chat composer.

The list is a three-level tree — **project → task → session** — over every
session the server knows of, live or persisted. A project is the user's own
grouping and is NOT a directory, so nothing is filtered by the open folder;
each session row shows the directory it ran in instead. Sessions from before
projects existed appear under General / Default. Projects and tasks are
created, renamed, archived and deleted from the row's context menu; archived
ones are hidden until **Show or Hide Archived Projects and Tasks** is turned
on. Deleting a project or task destroys the knowledge scoped to it and moves
its sessions rather than deleting them, which the confirmation spells out.

An archived project or task keeps its own icon and loses its colour, rather
than turning into a box that looks the same at both levels.

Sessions can be **dragged** onto another task to re-file them, one or several
at once (the list allows a multiple selection). Dropping on a project files
them under its Default task, and dropping beside a session files them next to
it. Only sessions are draggable: a task belongs to its project for life, so
dragging a group would have to mean something the registry cannot do.

Each session opens with a live transcript: streaming tokens, collapsible
reasoning, tool calls with their results, workflow state transitions,
delegated sub-agent and subagent attribution, human-in-the-loop prompts, and
an interrupt button.

The transcript is replayed in outline: a finished subagent run arrives as its
start and its end, and **Show this run's steps** reads its steps when asked;
a long tool result arrives cut, with **Show all N characters**. The header
also carries:

- the chat's **goal** pill (set, pause, mark realized, abort, clear);
- **Resume** on a workflow run that stopped short;
- **TODO**: the list the session works from, and its task's and project's,
  read-only. Each element's notes, details and done-when sit behind one
  toggle, closed until opened. The pane opens by itself once the session's
  list has an element (as a drawer on a narrow pane, only when asked);
- **Hide/Show reasoning** for every reasoning block at once;
- **Actions…**: change the connection (a running turn is stopped and carries
  on there), the model and effort of a Claude Code / Codex chat, the working
  directory, browse the session's files, its deliverables, compact, rename,
  generate a title, move, delete.

A workflow's final output (its End state's `outputParams`) shows under the
transcript. Persisted workflow runs are listed with the chats, so a run a
restart cut off can be resumed from its row.

**Dashboard** — every task across the projects: what needs you, what runs,
what is paused, with what runs under each. Pause, Resume, Resume with a note
and a Status Report are on the task row; the title bar opens the dashboard's
own chat.

**Projects** also get a default directory (asked for at creation, changed
from the row), their recent deliverables and their artifacts (open, copy the
link, delete). From the Sessions view's `…` menu: all artifacts, all recent
deliverables, **Disk Space…** and **Restart Server…**. A status-bar warning
appears while a watched disk is low or a cleanup runs; it opens the disks,
the cleanups, **Clean up now** and the settings. A top-level chat or
workflow that finishes while the editor is open raises a notification with
an Open button (`syndatis.notifyOnCompletion`).

The extension contributes one activity-bar tab, **Syndatis Agent**, with two
states: the Sessions/Knowledge/Connections/Personas/MCP lists, and the live
transcript.
An icon on the title bar switches between them, and picking a session from the
Sessions list switches to the transcript automatically.

They are two states of one container rather than two containers because only
one container can be shown in the side bar at a time — so revealing the
transcript used to evict the list it had just been picked from.

The transcript shows one session at a time. **Detach** (in the transcript
header, the title bar, or a session's context menu) moves one into its own
editor tab, where several can sit side by side and can be dragged into a
separate window. `syndatis.openSessionsIn` flips the default to `editor`;
an existing tab always wins over the setting, so a detached session stays
detached.

**Knowledge**

The knowledge base, as a three-level tree — **scope → type/subtype/topic →
entry**. Agents read the base under the scope of the session they run in; this
is the user's view, so every scope is shown: Global, each project and each
task, with its entry count and, when there is one, its unresolved conflict
count. A scope whose project or task was deleted is marked *orphaned* and is
exactly what this view exists to clean up.

Clicking an entry opens it read-only — the claim and the evidence as Markdown,
its path, scope, confidence, status, tags, provenance, and what it superseded
or was superseded by. A `conflict` entry leads with its note: two positions the
evidence could not settle, waiting on a decision.

From the view title: **Search the Knowledge Base** (a question, matched by
meaning, results in a quick pick), **Show Unresolved Conflicts**, and **Show or
Hide Superseded Entries** — history is off by default. From an entry's context
menu: **Retire** (it stops being handed to agents and stays on file as
history), **Re-file Entry into Another Scope**, and **Delete Entry
Permanently**, which takes the version history with it and says so.

When the engine is not reachable the view shows the server's own explanation as
a row. That is deliberate: an empty tree would claim the knowledge base is
empty, which is a different thing entirely.

**Configuration** — tree views for Connections, Personas and MCP Servers with
create / edit / duplicate / delete, a form editor for each, live model
listing for providers that support it, and connection / MCP test buttons.
A Claude Code or Codex connection's menu has **Sign-in and Usage…**: whether
the CLI is found and signed in, its plan usage, and signing it in.

## Setup

1. Have a Syndatis server running (`pnpm server:dev`, or the desktop app's
   sidecar).
2. Run **Syndatis: Configure Server Connection** and give it the base URL
   (default `http://127.0.0.1:4040`) and an API key.

The API key is stored in the editor's `SecretStorage`, never in settings.
A valid key is either a row in `~/.synagent/api_keys.sqlite` or the server's
`SIDECAR_AUTH_TOKEN`.

### API key fallbacks (headless / no OS keyring)

Theia's `SecretStorage` is RAM-only when it can't reach an OS keyring (or when
two providers contend for `org.freedesktop.secrets`, e.g. gnome-keyring vs KDE
ksecretd). There, a backend restart drops the stored key and every view goes
empty until you re-enter it. To make the credential persist, the key is
resolved in this order:

1. **SecretStorage** — what you enter via *Configure Server Connection* (wins).
2. **`SYNDATIS_API_KEY`** env var — e.g. `Environment=SYNDATIS_API_KEY=…` (or an
   `EnvironmentFile=`) on the `theia-server` systemd unit.
3. **`syndatis.apiKeyFile`** setting — a path to a file whose contents are the
   key (`~` is expanded). Keep it `chmod 600`.

Use 2 or 3 for an unattended/networked server so restarts stop wiping the key.

### Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `syndatis.serverUrl` | `http://127.0.0.1:4040` | Base URL of the server |
| `syndatis.projectDirectory` | *(empty)* | Project dir for new sessions; empty means the first workspace folder |
| `syndatis.logToFile` | `false` | Append workflow transcripts to `~/.synagent/logs/<executionId>/transcript.jsonl` |
| `syndatis.openSessionsIn` | `sidebar` | Where opening a session puts it: the side panel, or an editor tab |
| `syndatis.notifyOnCompletion` | `true` | Notify when a top-level chat or workflow run finishes or fails |

## Building

```bash
pnpm --filter syndatis-vscode build        # bundle into dist/
pnpm --filter syndatis-vscode check-types  # tsc --noEmit
pnpm --filter syndatis-vscode package      # produce a .vsix
```

## Installing into a local Theia

```bash
pnpm --filter syndatis-vscode build
pnpm --filter syndatis-vscode deploy:theia   # → ~/.theia/deployedPlugins/
systemctl --user restart theia-server
```

`deploy:theia` writes an unpacked plugin directory, which Theia accepts
directly. That sidesteps the `DuplicateExtensionError` you hit when
reinstalling the same version of a `.vsix`, so you can rebuild and redeploy
without bumping the version.

### Webviews on a networked Theia

Theia serves webviews from `{{uuid}}.webview.{{hostname}}` by default, which
cannot resolve when the IDE is reached at a bare IP (and would not survive a
reverse proxy that rewrites `Host` anyway). The session panel and the config
forms are webviews, so a networked Theia needs same-origin webviews:

```ini
# ~/.config/systemd/user/theia-server.service, under [Service]
Environment=THEIA_WEBVIEW_EXTERNAL_ENDPOINT={{hostname}}
```

```bash
systemctl --user daemon-reload && systemctl --user restart theia-server
journalctl --user -u theia-server | grep 'accept webviews'   # expect '^.+$'
```

The trade-off is that webviews no longer get an isolated origin — the usual
arrangement for a single-user remote IDE, and what code-server does.
