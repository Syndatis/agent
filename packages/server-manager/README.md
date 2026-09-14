# Syndatis Server Manager

A tray app that owns the **shared** `@syndatis-agent/server` instance — the one
the VS Code extension, the CLI, the web client and (when it is up) the desktop
app all talk to. It watches that server, starts and stops it, and manages the
API keys clients authenticate with.

It is the counterpart to the desktop app's private sidecar. The desktop app
spawns a server on a random port for its own use; this runs one server on a
stable `127.0.0.1:4040` that everything can share, so a chat started in VS Code
is the same chat the desktop window shows.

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

Left-clicking the icon opens the window; right-clicking opens the menu. Closing
the window returns to the tray — only **Quit** ends the app, because quitting
also stops the server everything else is using.

### Adopted servers are not ours to kill

A server this app did not start — a `pnpm server:dev`, or another instance —
shows as **adopted**, and Stop and Restart are disabled for it. The manager will
not reach for a pid it does not own, and will not try to start a second server
on a port that is already taken.

### …but an orphan of our own is

If a manager is SIGKILLed it cannot reap its server, leaving one running with
nobody managing it. The next manager reclaims it rather than treating it as a
stranger, so Stop and Restart keep working; the status line says `reclaimed`.

Reclaiming requires all of: a handshake file naming `server-manager` as owner,
a pid in it that `/api/health` also reports, and that pid still being alive.
The pid match is what stops the manager signalling an unrelated process that
happens to hold the port after a stale file was written — and pids 0 and 1 are
refused outright, since `kill(0, …)` would hit the manager's own process group.

A clean exit does not need any of this. `SIGTERM`, `SIGINT` and `SIGHUP` are
handled (Tauri's `RunEvent::Exit` never fires for a signal), so logging out or
`pkill`-ing the manager stops the server and clears the handshake — the same as
choosing Quit.

## The window

**API keys** — the rows of `~/.synagent/api_keys.sqlite`, which is what
`POST /api/sessions` checks. Create one with a description, copy it once (it is
shown in full exactly once, and masked as `a1b2c3d4…9f0e` afterwards), revoke it
when it is no longer wanted, delete a revoked row to be rid of it. The server
re-queries the table on every handshake, so a new key works immediately — no
restart.

**Settings** — host, port, the workspace checkout to run the built server from,
the `node` binary, whether to start the server when the app launches, and
whether to launch the app at login. Settings live in
`~/.synagent/server-manager.json`; login launch is a freedesktop entry at
`~/.config/autostart/syndatis-server-manager.desktop`.

## How other clients find the server

On start, the manager writes `~/.synagent/server.runtime.json` (mode 0600):

```json
{
  "url": "http://127.0.0.1:4040",
  "host": "127.0.0.1",
  "port": 4040,
  "pid": 12345,
  "authToken": "<this launch's SIDECAR_AUTH_TOKEN>",
  "startedAt": "2026-09-11T12:00:00.000Z",
  "owner": "server-manager"
}
```

The Tauri desktop shell reads it at startup and, if `GET /api/health` on that
URL answers, joins that server instead of spawning its own sidecar. The token
is the same per-launch secret the shell already mints for a sidecar it spawns
itself, so the frontend's auth path is unchanged.

The file is a *claim*, not proof — a crashed server leaves a stale one behind —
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
path that silently falls back to loading `devUrl`, so its window shows
"can't connect to 127.0.0.1" with nothing in any log to explain it. `build.rs`
emits a cargo warning when that happens, but the warning scrolls past easily —
prefer `pnpm manager:build`.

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
