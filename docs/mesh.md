# The mesh: connecting Syndatis Agent instances

Syndatis Agent servers can connect to one another. Connected instances can ask
each other's knowledge bases, copy articles between them, see each other's
hardware and how busy it is, and run commands on each other.

## Connecting two instances

1. On one instance, create an API key (API Key Manager, or the tray manager).
   Give each instance its own key, so you can revoke one alone. A key opens that
   server's whole API, not only the mesh.
2. Make that server reachable. It listens on `127.0.0.1` unless `HOST` is set
   ([server.md](server.md)).
3. On the other instance, open **Mesh of instances** in the sidebar toolbar (on
   the phone: Settings > Manage > Mesh) and enter the address and the key.

One side dials; the connection then works both ways. The dialling side keeps the
address and key in `~/.synagent/mesh.json` (mode 0600), connects again whenever
the server starts, and retries a lost connection after 2 s, doubling to a
minute. After a refused key it retries every five minutes. When both sides dial
each other, one of the two connections is kept.

The others see this instance under its app title, or under the machine's host name
while the title is the default. **Name others see** sets another.

Connecting to one instance connects you to every instance it is connected to:
with A–B and B–C, A and C reach each other through B, and find another way when
B goes and one exists.

## What the others may use

Each instance decides for itself, under **What the others may use here**:

| Setting | Default | Meaning |
| --- | --- | --- |
| Global knowledge | on | Questions about, and copies of, global claims |
| Projects | none | Projects whose own knowledge is shared as well. A restricted or archived project never is |
| Hardware | on | Inventory and usage |
| Commands | ask | `ask` holds each command until you allow it, `allow` runs it, `off` refuses it |
| Hardware queues | gpu, npu, cpu | Queues a command from elsewhere may wait for |

The settings hold for the whole mesh, including instances you never connected to
yourself. An instance's card overrides the command setting for that instance, or
blocks it: its connections and requests are refused and its commands stopped.

## Knowledge

Shared are live claims: global ones, and those of the projects you chose. Task
notes, dated records, activity logs, skills and guidelines are not.

Before an article leaves, the sender takes out what only means something on its
machine: local paths, session ids, LAN addresses, `.local` and `.lan` hosts, its
own host name and e-mail addresses. A path inside a known working directory
keeps its part below that directory. An article that still names a local detail,
or holds something that looks like a credential, is withheld and counted in the
answer. This is pattern matching, not understanding: a customer's name in a
global claim is sent. Keep such claims in a project.

A question (`mesh_knowledge_query`, or **Ask**) stores nothing. A copy
(`mesh_knowledge_fetch`, or a topic's or project's button) files the articles
here, in a project or globally, with the tag `mesh` and the origin
`mesh:<instance>`. They pass the same checks as any new entry; one already
fetched, or that repeats a claim on file, is skipped.

## Hardware

Each instance advertises its processors, GPUs with their memory, NPUs, memory
and disk space, its hardware queues now, and the average CPU load and queue
occupation over the past 6 hours, 24 hours and week. It samples every 15 s,
keeps a week of five-minute sums in `~/.synagent/hardware-usage.json`, and sends
an update each minute. Averages cover the time the server was running;
`hoursMeasured` says how much that is. Paths, mounts and host names are not in
it.

## Commands

`mesh_run` (or **Run a command**) runs a shell command on another instance:

1. The command passes that instance's permission packs as a `shell_exec` call. A
   deny rule refuses it. In `ask` mode, or when a rule or the decision review
   holds it, it waits in that instance's approvals.
2. It waits for every hardware queue it named, always in the same order, and
   holds them until it ends. All commands from one instance count as one session
   in the queue, so it cannot take every turn.
3. It runs with `sh` in an empty folder of its own under
   `~/.synagent/mesh/jobs/<id>/work`, with the text files sent along. Its
   environment has the usual variables (`PATH`, `HOME`, toolkit paths) and none
   of the server's secrets. The GPU is hidden through the usual environment
   variables unless `gpu` was named. Its memory is capped as `shell_exec`'s is.

It runs as the user of that server: the folder and the environment are not a
sandbox, and `allow` trusts every instance in the mesh with that account. A
command stops after its time limit (an hour, at most a day). One that waits a
day for approval or hardware is given up. A lost connection does not stop it:
`mesh_job` reads its status and output, or cancels it. A server that stops ends
its commands. The last 100 finished commands are kept.

## Agent tools

An agent gets these once the instance has a connection:

| Tool | Ability | In read-only runs |
| --- | --- | --- |
| `mesh_status` | `mesh:read` | yes |
| `mesh_knowledge_query` | `mesh:read` | yes |
| `mesh_knowledge_fetch` | `mesh:knowledge` | no |
| `mesh_run`, `mesh_job` | `mesh:execute` | no |

Chats, persona subagents, Claude Code, Codex, Antigravity and Mistral Agents
sessions have them; a workflow state asks for the ability. A call to `mesh_run`
passes the caller's own permission packs too, and the No shell pack denies it.

## How it works

- **Connection.** An HTTP upgrade (`Upgrade: syndatis-mesh`, path
  `/api/mesh/link`) on the server's own port; a reverse proxy in front has to
  pass upgrades on. Inside it runs TLS 1.2 with a pre-shared key derived from
  the API key and an ephemeral key exchange (`ECDHE-PSK-CHACHA20-POLY1305`).
  Each side proves it holds the key and the key is never sent. The connection is
  encrypted over plain HTTP too. An outer HTTPS certificate is not checked: the
  key already identifies the other side.
- **Identity.** Each installation has an Ed25519 key pair; its id is a digest of
  the public key. The name is free text, so approvals show the start of the id.
  Copying `~/.synagent` copies the identity: delete `mesh.json` in the copy.
- **Routing.** Each instance floods a signed list of its connections and offers,
  and works out the shortest paths. A connection counts once both ends report
  it. Requests are signed by their sender and numbered, so an instance in the
  middle cannot change, invent or repeat one. **It can read what it passes on**:
  the encryption is between neighbours, not end to end.
- **Revoking.** Revoking an API key closes the connections made with it within a
  minute.
- **One server per installation** runs the mesh (`~/.synagent/mesh.lock`), since
  a desktop sidecar and a shared server have one identity between them.

`SYNDATIS_MESH_DISABLED=1` leaves the mesh out. `SYNDATIS_MESH_FILE` and
`SYNDATIS_HARDWARE_USAGE_FILE` move its two files.

## API

All under `/api/mesh`, signed in. Keys go in and are never returned.

| Route | |
| --- | --- |
| `GET /` | Status: this instance, connections, instances, settings, commands run here |
| `PUT /settings` | `{enabled?, name?, sharing?}` |
| `POST /peers`, `PUT`/`DELETE /peers/:id`, `POST /peers/:id/connect` | Connections this instance makes: `{url, apiKey, enabled}` |
| `PUT /nodes/:id` | `{execution?: off\|ask\|allow\|null, blocked?}` for one instance |
| `GET /nodes/:id/knowledge` | Topics and projects it shares |
| `POST /knowledge/query` | `{question, instance?, topic?, limit?}` |
| `POST /knowledge/fetch` | `{instance, topic \| project \| question, limit?, projectId?}` |
| `POST /nodes/:id/jobs` | Run a command there: `{command, resources?, files?, timeoutSeconds?, label?}` |
| `GET /nodes/:id/jobs/:job?wait=&offset=`, `POST …/cancel` | Follow or cancel it |
| `GET /jobs/:id`, `POST /jobs/:id/cancel` | A command run here |

Code: `packages/server/src/services/mesh/`, `packages/core/src/services/mesh.ts`,
`packages/core/src/plugins/builtin/mesh/` and
`packages/desktop/src/components/MeshPanel.tsx`.
