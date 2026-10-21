# The knowledge base

Syndatis-launched Claude Code and Codex sessions access these same tools through
the server's authenticated [knowledge MCP bridge](workspace-coordination.md#shared-knowledge-mcp).
It supplies the usage protocol automatically and enforces the session's project
and task scope over HTTPS/Streamable HTTP or legacy SSE.

A shared, persistent store of what agents have established about libraries,
tools, APIs, projects and conventions. It outlives sessions and projects, is
read by every agent that carries the `knowledge-base` plugin, and is kept
consistent by a consolidation workflow.

## What is stored

An entry is a **claim**, filed by three metadata keys:

| key | meaning | examples |
|---|---|---|
| `type` | broad kind | `library`, `tool`, `api`, `project`, `convention`, `hardware` |
| `subtype` | narrower kind | `ml`, `web`, `build`, `gpu` |
| `topic` | the subject | `ggml`, `d3`, `cmake`, a project name |

Keys are matched exactly and case-insensitively (stored lower-case). Beyond the
keys an entry has a `title`, the `content` (the claim in full: what is true,
for which version, with what caveats), `evidence` (how it was established),
a `confidence` (`verified` / `likely` / `unverified`), tags, who wrote it, the
directory it was learned in, a **scope**, and a version.

### Scope: where a claim is valid

Every entry carries one, and it decides who can read it.

| scope | valid | `scopeId` |
|---|---|---|
| `global` | anywhere | — |
| `project` | inside one of the user's projects | that project's id |
| `task` | for one task — a PR, a feature, a research question | that task's id |

**Knowledge ABOUT a public project is global.** How llama.cpp's allocator
works is true for anyone who reads that code, so it belongs to everyone;
`project` scope is for what is only true *inside* the user's own project — its
conventions, its private decisions, and anything tied to this machine or
checkout (paths, branches and forks, runs and their numbers, CI state).

**The default is the session's project** (global in the General project), and
global has to be said. It used to be the other way round, and a year of
working notes went global: in October 2026 at least 270 of 1,416 global
entries named local paths, forks, sessions or particular runs, and every new
project read them. A global entry (added, or re-filed with `kb_update`) that
names a local path (`/devel/…`, `/home/…`, `/media/…`, `/mnt/…`, `/tmp/…`,
`~/…`), a session id or a LAN address is refused, with the reason.

### Reading only what is relevant

The base is read by every session, and it grows; nothing an agent reads
returns all of it.

- **A question gets only relevant entries** (`kb_query` with `question`), each
  with its `relevance` (0–1; `1 − distance / 607`, roughly the cosine
  similarity, since the engine stores every vector at norm 17.42 and searches
  by squared L2). The floor is 0.74 (`minRelevance`; `SYNDATIS_KB_MIN_RELEVANCE`
  overrides it), calibrated on the live base: a question it can answer had its
  best hit at 0.77–0.88, an unrelated one (cooking, tax law, election data) at
  0.53–0.67. When nothing passes, the answer says so and names the closest
  entry. Naming a `topic` turns the floor off: the reader asked for that topic.
- **The store cannot filter by scope or type while it searches**, so it is
  asked for more than wanted; a gated search that found too few looks wider
  (×4, up to 800) until enough visible entries pass, the candidates fall below
  the floor, or the store runs out. Before, another project's entries could
  fill the nearest 52 and leave the reader with nothing.
- **Unfiltered reads are the reader's own**: `kb_query` with neither a question
  nor a filter returns this project's and task's entries; `kb_topics` without
  a type lists those topics and the rest as areas (`library/ml`, 262 entries);
  with a type it lists that area's topics (150 at most). The topic index in the
  system prompt has the same shape.
- Callers that rank on their own (guideline matching, the owner's
  `/api/knowledge` view) set no floor and get the nearest entries as before.

A query returns global knowledge plus the reader's own project and task, and
nothing else: one project's knowledge never reaches another. A caller outside
any session (a test, a direct tool call) sees global alone — it cannot say
where it stands, so it gets what is true everywhere.

Scopes are the user's projects and tasks, from the workspace registry
(`packages/core/src/services/workspace/`), published to each turn through an
AsyncLocalStorage (`runWithWorkspaceScope`) exactly as the working directory
is. Deleting a task or project **destroys** the knowledge scoped to it; the
sessions filed under it are re-filed, never deleted. The purge runs before the
deletion and a failure aborts it, because ids come from names and a project
recreated under the same name would otherwise inherit the old one's entries.

Entries written before scopes existed migrate in as `global` the first time
the scoped schema opens: Grizabella cannot add a column to an existing object
type, so the entries move to `KnowledgeEntryV2` (ids and history links
preserved, the old rows left untouched for a rollback). The migration is
idempotent, so one cut short finishes on the next start.

Entries are never edited in place. A correction is a **new version** that
supersedes the old one, which stays on file as history. Every entry is in one
of three states:

- `active` — the current claim on its subject.
- `superseded` — replaced (by a newer version, a merge, or a resolution) or
  retired. Not returned by default.
- `conflict` — a consolidated entry carrying two positions the evidence could
  not settle. Returned by queries **with a warning**, listed for the user,
  until someone resolves it.

## The engine

Storage is [Grizabella](https://github.com/pwilkin/grizabella), a tri-layer
memory framework (SQLite for the relational view, LanceDB for embeddings,
Kuzu/LadybugDB for the graph), driven through its MCP server. The framework
spawns `grizabella-mcp` over stdio on first use and keeps it for the life of
the process.

Schema, created on first use:

- object type `KnowledgeEntry` with the fields above plus `search_text`
  (`title` + `content`, the embedding source);
- embedding `KnowledgeEntry_search` over `search_text`, model
  `huggingface/mixedbread-ai/mxbai-embed-large-v1` (Grizabella's default —
  changing it later invalidates every stored vector);
- relations `SUPERSEDES` (newer → older, with a reason) and `CONFLICTS_WITH`
  (a conflict entry → each position it holds).

### Installing the engine

```bash
uv tool install --python 3.13 'grizabella>=0.8.0'
```

puts `grizabella-mcp` on `PATH`. Grizabella needs Python 3.12 or 3.13 and
brings torch, LanceDB and Kuzu with it (several GB). The first query downloads
the embedding model.

**0.8.0 is a floor, not a preference.** It carries LadybugDB 0.20.4, whose
graph storage format (version 47) is not readable by the 0.17.x that earlier
Grizabella releases pin, and the incompatibility runs both ways: an older
engine opened against a database this one wrote fails outright with "Trying to
read a database file with a different version", and the graph tier then stays
down for the whole session. Object writes keep succeeding when that happens
(SQLite is authoritative and LanceDB is independent), so the base looks healthy
while every `SUPERSEDES` edge is silently lost — recoverable only because the
retired entry also carries `superseded_by` as a plain property. Upgrading an
existing installation means recreating the graph tier; the SQLite and LanceDB
tiers carry over untouched.

Configuration lives in `~/.synagent/plugins/knowledge-base.json` (all keys
optional):

```json
{
  "enabled": true,
  "command": "grizabella-mcp",
  "args": [],
  "dbPath": "~/.synagent/knowledge/db",
  "useGpu": false,
  "embeddingModel": "huggingface/mixedbread-ai/mxbai-embed-large-v1"
}
```

Environment overrides: `SYNDATIS_KB_DISABLED=1`, `SYNDATIS_KB_COMMAND`,
`SYNDATIS_KB_DB_PATH`. `SYNDATIS_DEBUG_KB=1` echoes the server's stderr.

When the engine cannot start, every knowledge tool answers
`{ "ok": false, "error": "Knowledge base unavailable: …" }` with the install
hint, agents carry on without it, and the prompt section is left out. A
failed start is remembered for a minute so a burst of calls does not spawn a
Python process each.

Known engine quirk (Grizabella 0.6.1 with fastmcp 2.14): the `tools/list`
response cannot be serialised because `execute_complex_query`'s recursive
input schema comes out circular, and the server dies on the next request. The
framework's client never lists tools — it calls the handful it needs by name —
so it is unaffected. A generic MCP client (an IDE, `uv tool run fastmcp`)
would hang; pin the engine's lockfile versions (`fastmcp==2.13.3`) for those.

## The plugin

`knowledge-base` is a native plugin (`packages/core/src/plugins/builtin/knowledge-base`)
with three abilities:

| ability | tools |
|---|---|
| `knowledge:read` | `kb_query` (by keys and/or a free-text `question`), `kb_get` (one entry with its history links), `kb_topics` (what is on file); `activity_query`, `session_list`, `session_history` (see *The activity log and session history*) |
| `knowledge:write` | `kb_add`, `kb_update` (new version + reason), `kb_retire`; `activity_log` |
| `knowledge:curate` | `kb_find_conflicts`, `kb_resolve`, `kb_merge`, `kb_flag_conflict`, `kb_pending_conflicts` |

Every tool returns JSON with `ok`. A query result marks a conflict entry with
`"warning": "UNRESOLVED CONFLICT — …"`.

## When agents use it

The protocol is two explicit steps: **first, on every new task, `kb_query`
what the task names; last, before reporting, `kb_add` what you verified that
was not on file.** It reaches agents three ways — and the third is the one
that decides whether it happens.

1. **System prompt.** Every chat and persona subagent whose tools include the
   plugin gets a "Knowledge base" section — the protocol plus a compact index
   of the topics on file (`library/ml: ggml (4), llama.cpp (7); …`), refreshed
   in the background once a minute. See `appendKnowledgeContext`.
   A generic appended section is not enough on its own: Coder++ carried the
   plugin and every `kb_*` tool and never queried once, because its own prompt
   is an explicit procedure (a flowchart, a rules table, a mandatory checklist)
   that never named the base, and a model follows the procedure it was given.
   The lookup has to be a step of each persona's own method — enforced by
   `test/unit/shippedPersonas.test.ts`.
2. **Personas.** All shipped personas carry the plugin; the read-only ones
   allow the read tools plus `kb_add` / `kb_update`, since establishing facts
   is what they do.
3. **Workflows.** Exploration states of the shipped workflows have
   `knowledge:read` and a line telling the model to check the base first;
   synthesis states (`finalize`, `compose`, `merge`, `summarize`) have
   `knowledge:write` and a line telling it to record what it verified.
   Installed copies under `~/.synagent/workflows` and `~/.synagent/personas`
   are not overwritten on install; run `node packages/core/scripts/install.js
   --force-overwrite` to refresh them, or add the abilities by hand.

## The activity log and session history

Claims say what is true; the **activity log** says what sessions did and
when. It is a category of the same base — `type` `activity-log`, filed as
`activity-log/<projectId>/<taskId>`, task-scoped — so it shows up in the
knowledge browser and is purged with its task, but it is a record, not a
claim, and is kept apart from claims:

- an agent's `kb_query` without a `type`, `kb_topics`, and the topic index in
  the system prompt leave it out (a hundred log lines would crowd out every
  answer); asking for `type: activity-log`, or the owner's view, shows it;
- `kb_find_conflicts` never groups it: many entries on one task are a log,
  not a conflict.

`activity_log` writes one entry: a one-line summary, details, an outcome
(`done` / `partial` / `failed` / `in-progress`), the time, the session id
and kind, and the directory. The session comes from `getSessionContext()`
(`packages/core/src/lib/session-context.ts`), which the server sets around a
chat turn, a workflow run, and every tool call Claude Code or Codex makes
through the knowledge MCP bridge. The protocol asks for one entry per piece
of work, when it ends or stops partway.

Alongside the log, `session_list` and `session_history` read the sessions
themselves — native chats, workflow runs, and the Claude Code / Codex runs
the server drives — from wherever the freshest copy is: a loaded session's
buffer, the chat store's event log, or a workflow's
`logs/<id>/transcript.jsonl`. `session_history` returns a timeline (who said
what; with `detail: steps`, tool calls with their outcome, workflow state
changes and subagents), the most recent items of a time window, with a
cursor to page back. Core defines the contract
(`services/session-history.ts`); the server registers the implementation
(`SessionHistoryService`). Without it — the CLI, tests — the tools say so.

**Who reads what.** Claim scoping stays strict. History follows another
rule, because "what happened today" is a workspace question: a session in the
**General** project (the workspace-level vantage point the coordinator also
uses) reads every project's log and sessions; a session inside a project reads
that project's, all of its tasks, and is refused anything else. A public PR's
session never sees a private project's activity; a recap asked for in General
sees it all.

## Talking to the base

The `knowledge-base-consultant` persona is the human's window onto the base.
Start a chat with it to ask what is on file about a subject (it answers from
entries it actually read, cited by id and path, and says what is missing),
to add, correct, retire, resolve or merge entries on request (it confirms
before anything leaves circulation), to have it research a gap — quick
lookups, or the internet / file researcher workflows — and record the
findings as claims with evidence, or to run the consolidation workflow and
apply your decisions on the conflicts it reports. The orchestrator can
delegate the same questions to it.

## Consolidation

`knowledge-consolidator` is a shipped workflow (run it from the Researcher
persona as `run_knowledge_consolidator`, or directly). It:

1. **surveys** the base — `kb_find_conflicts` returns every type/subtype/topic
   with more than one current entry, plus look-alike pairs filed under
   different topics — and sorts the clusters into contradictions, duplicates,
   misfiled pairs and harmless overlap;
2. **investigates** each cluster against evidence of its own (documentation,
   the library's source, the project directory when one is given, or a
   reproduction), then acts once: `kb_resolve` when the evidence picks a
   winner, `kb_merge` for duplicates, `kb_update` with a new topic for a
   misfiled entry — or, when the evidence cannot decide, `kb_flag_conflict`,
   which replaces the contradicting entries with one entry that states both
   positions and carries a `conflict_note` saying what would settle it;
3. **reports**, unresolved conflicts first: that report is how the user is
   signalled. Until someone resolves them (`kb_resolve` with one position, or
   `kb_update` with the answer), those entries keep showing up in queries with
   their warning, and `kb_pending_conflicts` lists them.

## Two views of the base

Agents reach the base through their tools, under the scope of the session they
are running in: global knowledge plus their own project's and task's, and
nothing else. That containment is the point of scoping.

The user's view is the opposite, because the base is theirs. `/api/knowledge`
is not scope-filtered: `GET /scopes` lists every scope that holds entries,
named as the user named them and flagged when the project or task behind one
has been deleted (its entries outlive it, and cleaning those up is exactly why
someone opens this). `GET /topics`, `GET /entries` and `GET /entries/:id` read
across everything, `GET /conflicts` lists what still needs a decision, and
`PATCH /entries/:id` re-files or corrects an entry — a reason is required,
because the previous version is kept as history.

Deleting has two meanings and both are available. Retiring
(`DELETE /entries/:id` with a reason) keeps the entry as superseded history,
which is right when a claim stopped being true. `?hard=1` destroys it, for
something that should never have been recorded.

Every one of those answers **503 with a readable reason** when the engine is
unreachable, rather than an empty list: "nothing on file" and "could not ask"
look identical in a tree and call for opposite reactions.

## Code map

- `packages/core/src/services/knowledge/types.ts` — domain shapes and the
  store contract (the slice of Grizabella the base uses).
- `packages/core/src/services/workspace/` — the projects and tasks that scopes
  name: the registry (`~/.synagent/workspace.json`), and the per-turn scope
  context the knowledge tools read.
- `packages/core/src/services/knowledge/GrizabellaClient.ts` — the MCP stdio
  client; long handshake timeout for the Python cold start; respawns after a
  dead server.
- `packages/core/src/services/knowledge/KnowledgeBase.ts` — schema, filing,
  versions, queries, curation.
- `packages/core/src/services/knowledge/index.ts` — configuration and the
  process-wide instance (`openKnowledgeBase`).
- `packages/core/src/plugins/builtin/knowledge-base/index.ts` — the tools and
  the prompt section.
- `packages/core/workflows/knowledge-consolidator.json` — the workflow.
- `packages/server/src/routes/workspaceRoutes.ts` — projects and tasks over
  HTTP, including what deleting one does to its knowledge and its sessions.
- `packages/server/src/routes/knowledgeRoutes.ts` — the user's own view of the
  base, unscoped, behind `/api/knowledge`.
- Tests: `packages/core/test/unit/knowledgeBase.test.ts` (against an
  in-memory store with the same semantics, `knowledgeStoreFake.ts`),
  `knowledgeScopes.test.ts` (scoping, purging, the migration),
  `knowledgeBasePlugin.test.ts`, `workspaceRegistry.test.ts`, and
  `packages/server/test/unit/routes/workspaceRoutes.test.ts`.
