# Syndatis Server Manager

A tray app that owns the **shared** `@syndatis-agent/server` instance — the one
the VS Code extension, the CLI, the web client and (when it is up) the desktop
app all talk to. It watches that server, starts and stops it, and manages the
API keys clients authenticate with.

It is the counterpart to the desktop app's private sidecar. The desktop app
spawns a server on a random port for its own use; this app runs one server on a
stable `127.0.0.1:4040` that everything can share, so a chat started in VS Code
is the same chat the desktop window shows.

Only one manager runs at a time: launching it again shows the running one's
window, and the new process exits.

## The tray

```
● Server running — 127.0.0.1:4040
  pid 12345 · up 2h14m · v1.0.0
  ─────────────────────────────
  Start server        (disabled while one is up)
  Restart server
  Stop server
  ─────────────────────────────
  Manage API keys…
  Settings…
  Open server log
  ─────────────────────────────
  Quit
```

The icon is the Syndatis mark, coloured by state:

| Colour | State | Meaning |
| --- | --- | --- |
| green | `running` | Healthy, and this app started it |
| blue | `adopted` | Healthy, but someone else started it |
| amber | `starting` | Spawned, not yet answering `/api/health` |
| grey | `stopped` | Nothing listening on the configured address |
| red | `failed` | The last start failed, or the child exited on its own |

Left-click the icon to open the window; right-click to open the menu. Closing
the window returns to the tray. Only **Quit** ends the app, because quitting
also stops the server everything else is using.

### Adopted servers are not ours to kill

A server this app did not start, such as a `pnpm server:dev`, shows as
**adopted**, and Stop and Restart are disabled for it. The manager does not
signal a pid it does not own, and does not try to start a second server on a
port that is already taken.

### …but an orphan of our own is

A manager that is SIGKILLed cannot reap its server, which keeps running with
nobody managing it. The next manager reclaims it rather than treating it as a
stranger, so Stop and Restart keep working; the status line says `reclaimed`.

Reclaiming requires all of: a handshake file naming `server-manager` as owner,
a pid in it that `/api/health` also reports, that pid still being alive, and
the manager that wrote the file (`managerPid`) being this one or no longer
running. The pid match stops the manager signalling an unrelated process that
holds the port after a stale file was written. Pids 0 and 1 are refused
outright, since `kill(0, …)` would hit the manager's own process group. A file
from an older build names no `managerPid`; it is reclaimed only while no other
manager runs.

A clean exit does not need any of this. `SIGTERM`, `SIGINT` and `SIGHUP` are
handled (Tauri's `RunEvent::Exit` never fires for a signal), so logging out or
`pkill`-ing the manager stops the server and clears the handshake — the same as
choosing Quit.

### Restarts the server asks for

The manager starts its server with `SYNDATIS_RESTART_SUPERVISED=1` and
`SYNDATIS_RESTART_METHOD=reexec`. The first wins: such a server restarts by
shutting down and exiting with code 75, and the manager starts it again with
the same token and session secret. A server that restarts by re-executing
itself (one started without `SYNDATIS_RESTART_SUPERVISED`) exits 0 after its
replacement is listening; when the replacement answers health with
`managed: true` and accepts the manager's token, the manager adopts it as
`reclaimed` and rewrites the handshake with the new pid. Any other exit is
reported as `failed`.

## The window

**API keys** — the rows of `~/.synagent/api_keys.sqlite`, which is what
`POST /api/sessions` checks. Create one with a description and copy it: the
key is shown in full once, at creation, and the listing carries only a hint of
it (`a1b2c3d4…9f0e`). Revoke a key you no longer want, and delete a revoked row
to remove it. The server queries the table again on every handshake, so a new
key works at once, without a restart.

**Settings** — host, port, the workspace checkout to run the built server from,
the `node` binary, whether to start the server when the app launches, and
whether to launch the app at login. Settings live in
`~/.synagent/server-manager.json`; login launch is a freedesktop entry at
`~/.config/autostart/syndatis-server-manager.desktop`.

## How other clients find the server

On start, the manager writes `~/.synagent/server.runtime.json`. It writes a
temporary file created with mode 0600 and renames it into place, so the token
is never readable by others, even briefly. When the manager has to create
`~/.synagent`, it creates it 0700.

```json
{
  "url": "http://127.0.0.1:4040",
  "host": "127.0.0.1",
  "port": 4040,
  "pid": 12345,
  "authToken": "<this launch's SIDECAR_AUTH_TOKEN>",
  "startedAt": "2026-09-11T12:00:00.000Z",
  "owner": "server-manager",
  "managerPid": 12300
}
```

The Tauri desktop shell reads it at startup and joins that server instead of
spawning its own sidecar when `GET /api/health` on that URL answers with the
pid and start time the file names. The token is the same per-launch secret the
shell mints for a sidecar it spawns itself, so the frontend's auth path is
unchanged.

The file is a *claim*, not proof (a crashed server leaves a stale one behind),
so every reader confirms with a health probe before trusting it. It is removed
on a clean stop.

`SYNDATIS_SERVER_URL` (with optional `SYNDATIS_SERVER_TOKEN`) overrides the
whole mechanism for the desktop shell.

## Running it

```bash
# Dev, with the window hot-reloading
pnpm manager:dev

# Release binary at src-tauri/target/release/syndatis-server-manager
pnpm manager:build
```

**Build it with the Tauri CLI, not bare cargo.** `tauri build` builds the
frontend and embeds it; `cargo build --release` writes a binary to the same
path that falls back to loading `devUrl`, so its window shows "can't connect to
127.0.0.1" with nothing in any log to explain it. `build.rs` emits a cargo
warning when that happens, but the warning is easy to miss; use
`pnpm manager:build`.

The server it launches must be built first (`pnpm build` at the repo root) —
the manager runs `packages/server/dist/src/server/main.js`, and says so in the
tray when that file is missing.

### Finding the checkout

A desktop launcher starts the app with its working directory set to `$HOME`
(or `/`), so walking up from the CWD finds nothing. `paths::resolve_workspace_root`
therefore tries, in order: `SYNDATIS_WORKSPACE_ROOT`, then upwards from **the
binary's own location** (which sits inside the checkout at
`packages/server-manager/src-tauri/target/release/`), then upwards from the CWD.
Set the workspace folder in Settings if the binary is ever installed outside the
checkout.

## Layout

| Path | What it does |
| --- | --- |
| `src-tauri/src/supervisor.rs` | Spawns, watches, stops the Node process; owns the state machine |
| `src-tauri/src/health.rs` | `GET /api/health` probe and its parsing |
| `src-tauri/src/keys.rs` | `api_keys.sqlite` reads and writes |
| `src-tauri/src/runtime.rs` | The `server.runtime.json` handshake |
| `src-tauri/src/tray.rs` | Tray icon, menu, and the 3-second poller |
| `src-tauri/src/settings.rs` | `server-manager.json` |
| `src-tauri/src/autostart.rs` | The `~/.config/autostart` entry |
| `src-tauri/src/process.rs` | Signalling a reclaimed server by pid |
| `src/` | The window: React, no framework CSS |
