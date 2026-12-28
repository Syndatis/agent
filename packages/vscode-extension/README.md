# Syndatis Agent — VS Code / Theia extension

Runs Syndatis chats, workflows and iterated workflows, and manages
connections, personas and MCP servers, from inside the editor. It talks to a
running `@syndatis-agent/server` over its REST + SSE API, the same API the
desktop app uses, so anything started here shows up there and the other way
round.

## What it gives you

**Sessions**

- **New Chat** — start from a persona (its connection, system prompt and MCP
  servers are applied) or straight from a connection, and pick the project and
  task it is filed under (the last one you used comes first).
- **Run Workflow** — pick a registered workflow; the extension asks for its
  declared `inputParameters` step by step, honouring `type`, `enum`,
  `required`, `defaultValue` and the workflow's saved `defaultParams`.
  `connection` and `projectDirectory` params get a picker rather than a text
  box.
- **Run Iterated Workflow** — the same, restricted to workflows marked
  `"iterative": true`, driven turn by turn from the chat composer.

The list is a three-level tree — **project → task → session** — over every
session the server knows of, live or persisted. A project is the user's own
grouping and is NOT a directory, so the open folder filters nothing; each
session row shows the directory it ran in instead. Sessions from before
projects existed appear under General / Default. You create, rename, archive
and delete projects and tasks from the row's context menu; archived ones stay
hidden until you turn on **Show or Hide Archived Projects and Tasks**.
Deleting a project or task destroys the knowledge scoped to it and moves its
sessions rather than deleting them; the confirmation says so.

An archived project or task keeps its own icon and loses its colour, rather
than turning into a box that looks the same at both levels.

You can **drag** sessions (chats and workflow runs alike) onto another task to
re-file them, one or several at once (the list allows a multiple selection).
Dropping on a project files them under its Default task, and
dropping beside a session files them next to it. Groups do not drag: a task
belongs to its project for life, so dragging one would have to mean something
the registry cannot do. You can rename and move every session; **Generate
Title from Transcript** is for chats only, since the server writes a title from a chat's
transcript.

Each session opens with a live transcript: streaming tokens, collapsible
reasoning, tool calls with their results, workflow state transitions,
delegated sub-agent and subagent attribution, human-in-the-loop prompts (with
checkboxes for a question that takes several options), and an interrupt
button. A message another session or a reflection chat sent is labelled with
its sender. The stream reconnects on its own, and stops on a 400, 403,
404 or 410 answer, or when the server still refuses the key after a fresh
sign-in.

The transcript is replayed in outline: a finished subagent run arrives as its
start and its end, and **Show this run's steps** reads its steps when asked;
a long tool result arrives cut, with **Show all N characters**. The header
also carries:

- the chat's **goal** pill (set, pause, mark realized, abort, clear);
- **Resume** on a workflow run that stopped short;
- **TODO**: the list the session works from, and its task's and project's,
  read-only. Each element's notes, details and done-when sit behind one
  toggle, closed at first. The pane opens by itself once the session's
  list has an element (as a drawer on a narrow pane, only when asked);
- **Hide/Show reasoning** for every reasoning block at once;
- **Actions…**: change the connection (a running turn is stopped and carries
  on there), the model and effort of a coding-agent chat, the working
  directory, browse the session's files, its deliverables, compact, rename,
  generate a title (chats only), move, delete.

A workflow's final output (its End state's `outputParams`) shows under the
transcript. The list shows persisted workflow runs with the chats, so you can
resume from its row a run that a restart cut off.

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
Sessions list switches to the transcript.

They are two states of one container rather than two containers because the
side bar shows only one container at a time: showing the transcript in a
container of its own hid the list you had just picked it from.

The transcript shows one session at a time. **Detach** in the transcript
header (**Open Session in Editor** on the title bar or in a session's context
menu) moves one into its own editor tab, where several can sit side by side and can be dragged into a
separate window. `syndatis.openSessionsIn` sets where opening a session puts
it. A session lives on one surface at a time: with `editor` it opens in a
tab; with `sidebar` (the default), opening a session that has a tab closes
the tab and shows the session in the side panel.

**Knowledge**

The knowledge base, as a three-level tree — **scope → type/subtype/topic →
entry**. Agents read the base under the scope of the session they run in; this
is the user's view, so it shows every scope: Global, each project and each
task, with its entry count and, when there is one, its unresolved conflict
count. A scope whose project or task was deleted is marked *orphaned*; this
view exists to clean such scopes up.

Clicking an entry opens it read-only — the claim and the evidence as Markdown,
its path, scope, confidence, status, tags, provenance, and what it superseded
or was superseded by. A `conflict` entry leads with its note: two positions the
evidence could not settle, waiting on a decision.

From the view title: **Search the Knowledge Base** (a question, matched by
meaning, results in a quick pick), **Show Unresolved Conflicts**, and **Show or
Hide Superseded Entries** — history is off by default. From an entry's context
menu: **Retire Entry** (agents no longer get it, and it stays on file as
history), **Re-file Entry into Another Scope**, and **Delete Entry
Permanently**, which takes the version history with it and says so.

When the engine is unreachable the view shows the server's own explanation as
a row, because an empty tree would claim the knowledge base is empty, which is
a different thing.

**Configuration** — tree views for Connections, Personas and MCP Servers with
create / edit / duplicate / delete, a form editor for each, live model
listing for providers that support it, and connection / MCP test buttons.
An `openai-compatible` connection's base URL field suggests LM Studio, Ollama,
OpenRouter and Chutes, or takes the address of any server that speaks the
OpenAI API.
A coding-agent connection's menu (Claude Code, Codex, Antigravity, Mistral
Agents) has **Sign-in and Usage…**: whether the agent is found and ready, and for
Claude Code, Codex and Antigravity its plan usage (Antigravity's 5-hour and weekly
quota per model group, read through `agy`'s own `/usage`), and for Claude Code,
Codex and Mistral Agents a sign-in. Antigravity signs in with `agy` in a terminal
on the server; Mistral Agents' Sign in opens Mistral's page in your browser
(delegated auth through `vibe-acp`) and takes no API key.
A chat's goal pill is there for native, Claude Code, Codex and Mistral Agents chats,
not for Antigravity.
The server never sends saved secrets back: a connection's key field stays empty
with "Saved key kept. Type a new key to replace it.", and an MCP server's saved
environment and header values show as `(saved value, unchanged)`. The server
keeps both unless you type a new value, and removes a field you clear in an
edit form. Connection and persona ids must start with a letter or digit and
contain no dots.

## Setup

1. Have a Syndatis server running: the server manager's shared server on
   `127.0.0.1:4040`, or `pnpm server:dev` at the repository root.
2. Run **Syndatis: Configure Server Connection** and give it the base URL
   (default `http://127.0.0.1:4040`) and an API key.

The extension stores the API key in the editor's `SecretStorage`, never in
settings.
A valid key is either a row in `~/.synagent/api_keys.sqlite` or the server's
`SIDECAR_AUTH_TOKEN`.

### API key fallbacks (headless / no OS keyring)

An editor's `SecretStorage` may keep secrets in memory only when it cannot
reach an OS keyring. There, a backend restart drops the stored key and every
view goes empty until you enter it again. The extension tries the keys it
finds in this order, and a key the server rejects (401) gives way to the next:

1. **SecretStorage**: what you enter with *Configure Server Connection*.
2. **`SYNDATIS_API_KEY`**: an environment variable of the editor's backend
   process (for a service, set it in the service's environment).
3. **`syndatis.apiKeyFile`**: a setting naming a file whose contents are the
   key (`~` is expanded). Keep it `chmod 600`.

Use 2 or 3 for an unattended or networked editor so restarts stop wiping the
key. **Syndatis: Clear Stored API Key** removes the key from SecretStorage, so
the extension falls back to 2 or 3.

### Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `syndatis.serverUrl` | `http://127.0.0.1:4040` | Base URL of the server |
| `syndatis.projectDirectory` | *(empty)* | Project dir for new sessions; empty means the first workspace folder |
| `syndatis.apiKeyFile` | *(empty)* | Path to a file holding the API key, the last fallback after SecretStorage and `SYNDATIS_API_KEY` (`~` is expanded) |
| `syndatis.logToFile` | `true` | Append run transcripts, every subagent and sub-workflow included, to `~/.synagent/logs/<executionId>/transcript.jsonl` |
| `syndatis.descriptiveMode` | `true` | Require agents, subagents and sub-workflows to describe each tool call in one line, so the transcript shows "Build the project" rather than `shell_exec` (the real tool name and arguments are on the hover); costs a little extra output per call |
| `syndatis.openSessionsIn` | `sidebar` | Where opening a session puts it: the side panel (one session at a time), or an editor tab |
| `syndatis.notifyOnCompletion` | `true` | Notify when a top-level chat or workflow run finishes or fails |

## Building

```bash
pnpm --filter syndatis-vscode build        # bundle into dist/
pnpm --filter syndatis-vscode check-types  # tsc --noEmit
pnpm --filter syndatis-vscode package      # produce a .vsix
```

In VS Code or code-server, install the `.vsix` from `dist/` (Extensions view,
**Install from VSIX…**).

## Installing into a local Theia

```bash
pnpm --filter syndatis-vscode build
pnpm --filter syndatis-vscode deploy:theia   # → ~/.theia/deployedPlugins/
```

Then restart the Theia backend to load it. `deploy:theia --dir <path>` deploys
into another `deployedPlugins` folder.

`deploy:theia` writes an unpacked plugin directory, which Theia accepts
directly. That avoids the `DuplicateExtensionError` you get when reinstalling
the same version of a `.vsix`, so you can rebuild and redeploy without bumping
the version.

### Webviews on a networked Theia

Theia serves webviews from `{{uuid}}.webview.{{hostname}}` by default, which
cannot resolve when you reach the IDE at a bare IP (and would not survive a
reverse proxy that rewrites `Host` anyway). The session panel and the config
forms are webviews, so a networked Theia needs same-origin webviews. Set this
in the Theia backend's environment and restart it:

```ini
THEIA_WEBVIEW_EXTERNAL_ENDPOINT={{hostname}}
```

The trade-off is that webviews no longer get an isolated origin. That is the
usual arrangement for a single-user remote IDE, and what code-server does.
