# Server: deployment and the legacy agent API

This document covers deploying the server, signing in (`POST /api/sessions`,
in `packages/server/src/server/main.ts`) and the legacy agent endpoints
(`packages/server/src/routes/agentsRoutes.ts`). The routers that clients use
(`/api/agent-sessions`, `/api/connections`, `/api/personas`, …) are mounted
from `packages/server/src/routes/index.ts`.

## Production deployment

For one user on one machine, the one-line installers (`website/install.sh`,
`website/install-macos.sh`, `website/install.ps1`, served at
`https://syndatis.github.io/agent/`) do the steps below: they write
`SESSION_SECRET` to `packages/server/.env`, run the server on `127.0.0.1:4040`
as a systemd user service (macOS: a launchd user agent; Windows: a logon
scheduled task), and create an API key. See the README's Quick start.

Set a high-entropy `SESSION_SECRET` of at least 32 characters. The server
stores HTTP sessions in `~/.synagent/http_sessions.sqlite` with mode `0600`;
only tests use the in-memory store.

In production the server trusts exactly one fronting proxy by default, so an
HTTPS terminator's `X-Forwarded-Proto: https` reaches Express and the secure
session cookie is sent. Set `TRUST_PROXY` to a positive hop count, one of
`loopback`, `linklocal`, or `uniquelocal`, or an explicit comma-separated
IP/CIDR list when the deployment topology differs. Never use `TRUST_PROXY=true`.

The Node listener also supports direct HTTPS when both `SYNDATIS_TLS_CERT_FILE`
and `SYNDATIS_TLS_KEY_FILE` point to the certificate chain and private key. For
knowledge access from coding-agent sessions (Claude Code, Codex, Antigravity,
Mistral Agents), set `SYNDATIS_KB_MCP_URL` to the reachable
HTTPS endpoint ending in `/api/mcp/knowledge`. See
[Shared knowledge MCP](workspace-coordination.md#shared-knowledge-mcp) for
transport, authentication, proxy, and local sidecar configuration.

Coding-agent sessions drive their CLIs on the server: Claude Code, Codex,
Antigravity and Mistral Agents, the last through Mistral Vibe's ACP server
(`vibe-acp`). Mistral Agents signs in with a browser from the connections list
or the sign-in command; it takes no API key (a stored legacy `apiKey` field is
ignored). Vibe keeps its state under `VIBE_HOME` (default `~/.vibe`). Tests
point `VIBE_HOME` at a temporary directory with `VIBE_TOKEN_STORE=file` and
`VIBE_TEST_DISABLE_KEYRING=1`, so they never touch the real `~/.vibe` or the OS
keyring.

## Memory limits for commands

When systemd starts the server as a Linux user service, the server checks
whether it can enforce a memory limit in a separate scope for each
`shell_exec` call and each workflow executable provider. The default is
one quarter of physical RAM, capped at 8 GiB. Set
`SYNDATIS_SHELL_MEMORY_MIB` to a positive integer to change the limit in
MiB or to `0` to disable it. Restart the server to apply a change.

The command and its children share the limit. The scope has no swap and
systemd stops it with the server. If the command runs out of memory, the
kernel kills the scope's processes together. Other commands have separate
limits. These limits do not cover external coding CLIs or jobs that move
to another scope.

This requires a cgroup v2 memory controller and a user `systemd-run` that
supports `--expand-environment=no`. The server checks the kernel's limit
at startup. If the probe fails, it logs a warning and runs commands without
the limit. Servers started outside a systemd user service run as before.

## Authentication

Every route requires one of the following, except `POST /api/sessions`,
`GET /api/health`, the knowledge MCP bridge (a per-run bearer lease) and the
deliverable and artifact links (a signed token in the URL):

* the session cookie (`connect.sid`) set by `POST /api/sessions`;
* an `x-api-key` header holding the per-launch `SIDECAR_AUTH_TOKEN` or an
  active key from `~/.synagent/api_keys.sqlite`;
* a short-lived, path-scoped stream ticket, for browser `EventSource`
  connections, which cannot send headers.

A state-changing request authenticated by the cookie alone is refused with 403
when it comes from another site or another port on the same host (for example
`Sec-Fetch-Site: same-site`), unless its origin is a trusted one (the Tauri
shells, `CORS_ALLOWED_ORIGINS`). Such a client sends the key in `x-api-key`
instead. A request with no credential gets 401:

```json
{
  "error": "Authentication required. POST /api/sessions with a valid x-api-key header first."
}
```

## 1. Log in

* **HTTP Method:** `POST`
* **Full Path:** `/api/sessions`
* **Headers:** `x-api-key` (string, **required**): the per-launch
  `SIDECAR_AUTH_TOKEN` or an active key from `api_keys`.
* **Request Body:** none.

### Responses

* **201 Created**: the HTTP session is open. Clients without a cookie jar
  (Node `fetch` in the VS Code extension host and the CLI) cannot read
  `Set-Cookie`, so the body also carries the cookie, which they send as their
  `Cookie` header.

```json
{
  "sessionId": "a1b2c3d4-e5f6-7890-1234-567890abcdef",
  "sessionCookie": "connect.sid=s:a1b2c3d4-e5f6-7890-1234-567890abcdef.<signature>"
}
```

* **400 Bad Request**: `{ "error": "API key is required." }`
* **401 Unauthorized**: `{ "error": "Invalid API key." }`
* **500 Internal Server Error**: `{ "error": "An internal server error occurred." }`

---

## 2. Agent handlers

These routes drive the agent handlers listed in `~/.synagent/agent-handlers.json`
(or the file `AGENT_HANDLERS_CONFIG` names). They predate `/api/agent-sessions`,
and the desktop, VS Code and CLI clients no longer use them for chats or
workflows. Each handler writes its own response bodies; the shapes below are
those of the in-tree handlers.

### 2.1. List handlers

`GET /api/agents` returns the available handlers.

### 2.2. Create an agent

`POST /api/agents` with `{ "agentId": "delegatingAgent" }` creates an instance of
that handler's agent and makes it the HTTP session's active agent. Other fields
of the body go to the handler (`workflowAgent`, for one, takes a
`workflowPath`).

* **201 Created** (a core-agent handler):

```json
{
  "message": "Agent 'Delegating Agent' (instance b2c3d4e5-f6a7-8901-2345-67890abcdef1) created and associated with session.",
  "agentInstanceId": "b2c3d4e5-f6a7-8901-2345-67890abcdef1",
  "agentId": "delegatingAgent",
  "hasHandoff": false
}
```

* **400 Bad Request**: `{ "error": "agentId is required." }` or
  `{ "error": "Invalid agentId: unknownAgent." }`

### 2.3. Execute a command

`POST /api/agents/execute` sends input to the session's active agent. A handler
that supports streaming answers as Server-Sent Events when the body sets
`"stream": true` or the request accepts `text/event-stream`;
`POST /api/agents/execute/stream` always streams. The in-tree core-agent
handlers take `{ "parameters": { … }, "attachments": [ … ] }`, transcribe an
audio attachment if there is one, and answer:

```json
{
  "resultText": "Bonjour le monde!",
  "originalQueryLanguage": "en",
  "responseLanguage": "fr"
}
```

* **403 Forbidden**: `{ "error": "No active agent." }`
* **404 Not Found**: `{ "error": "Handler for agentId 'someAgent' not found." }`

### 2.4. Summary and handoff

* `GET /api/agents/:instanceId/summary` asks the handler that owns the
  instance for a short handoff summary (404 when no handler owns it).
* `POST /api/agents/handoff` with `{ "sourceInstanceId", "targetAgentId",
  "extraParams"? }` takes that summary and creates an agent of
  `targetAgentId` with it as `handoffContext`.

## Errors

A 4xx answer carries the error's message (and its `code`, when it has one). A
5xx answer is `{ "error": "An internal server error occurred." }`, except a full
disk (`SQLITE_FULL`, `ENOSPC`), which answers 507 with `code: "STORAGE_FULL"`
and a message saying so.
