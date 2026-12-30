# The knowledge base

Syndatis-launched coding-agent sessions (Claude Code, Codex, Antigravity,
Mistral Agents) reach the knowledge tools through the server's authenticated
[knowledge MCP bridge](workspace-coordination.md#shared-knowledge-mcp).
The bridge supplies the usage protocol automatically and enforces the
session's project and task scope over HTTPS/Streamable HTTP or legacy SSE.

The knowledge base is a shared, persistent store of what agents have
established about libraries, tools, APIs, projects and conventions. It
outlives sessions and projects. Every agent that carries the `knowledge-base`
plugin reads it, and a scheduled consolidation keeps it consistent (see
*Consolidation*).

## What is stored

An entry is a **claim**, filed by two metadata keys:

| key | meaning | examples |
|---|---|---|
| `type` | what kind of entry, from a fixed list | `library`, `tool`, `api`, `hardware`, `convention`, `project`, `dataset`, `record` |
| `topic` | the subject, free text | `ggml`, `d3`, `cmake`, a project name |

Writes map obvious variants of a type (`library/gpu`) and refuse anything
else, with the list. A new topic close to an existing one gets "did you mean
…". There used to be a third key, `subtype`: 1,059 paths for 2,685 claims by
October 2026, 749 of them holding one entry, and a query by subtype mostly
missed. It is still stored (`general` for what agents write; the
activity log keeps its project id there and a guideline its area); entries
written before then carry their old subtype as a `subtype:<x>` tag. The
owner's API still takes it. Only their own tools write the internal types
`activity-log` and `guideline`.

Keys are matched exactly and case-insensitively (stored lower-case). Besides
the keys, an entry has a `title`, the `content` (the claim in full: what is true,
for which version, with what caveats), `evidence` (how it was established),
a `confidence` (`verified` / `likely` / `unverified`), tags, who wrote it, the
directory it was learned in, a **scope**, and a version.

### Scope: where a claim is valid

Every entry has one, and it decides who can read it.

| scope | valid | `scopeId` |
|---|---|---|
| `global` | anywhere | — |
| `project` | inside one of the user's projects | that project's id |
| `task` | for one task — a PR, a feature, a research question | that task's id |

**Knowledge ABOUT a public project is global.** How llama.cpp's allocator
works is true for anyone who reads that code, so it belongs to everyone;
`project` scope is for what is only true *inside* the user's own project — its
conventions, its private decisions, and anything tied to one machine or
checkout (paths, branches and forks, runs and their numbers, CI state).

**The default is the session's project** (global in the General project); a
writer must ask for global. It used to be the other way round, and a year of
working notes went global: in October 2026 at least 270 of 1,416 global
entries named local paths, forks, sessions or particular runs, and every new
project read them. The base refuses a global entry (added, or re-filed with
`kb_update`) that names a local path (`/devel/…`, `/home/…`, `/media/…`, `/mnt/…`, `/tmp/…`,
`/root/…`, `~/…`), a session id, a LAN address (`192.168/16`,
`172.16/12`, or a `10/8` address in a URL, after `@` or before a port)
or a `.local` / `.lan` host, and says why. Install paths (`/opt`,
`/usr`) and loopback (`localhost:8080` as a tool's default) are allowed: they
hold on any machine.

### Reading only what is relevant

Every session reads the base, and it grows; no read returns all of it.

- **A question gets only relevant entries** (`kb_query` with `question`), each
  with its `relevance` (0–1; `1 − distance / 607`, roughly the cosine
  similarity, since the engine stores every vector at norm 17.42 and searches
  by squared L2). The floor is 0.74 (`minRelevance`; `SYNDATIS_KB_MIN_RELEVANCE`
  overrides it), calibrated on the live base: a question it can answer had its
  best hit at 0.77–0.88, an unrelated one (cooking, tax law, election data) at
  0.53–0.67. When nothing passes, the answer says so and names the closest
  entry. Naming a `topic` turns the floor off: the reader asked for that topic.
- **Hits are brief, and read in full with `kb_get`.** Each hit is the id, the
  path (`type/topic`), title, scope, confidence, relevance and a 160-character
  excerpt; `strong` marks relevance 0.80 or more. A question returns 6 hits by
  default (12 at most), and drops hits more than 0.05 below the best: the
  median best hit per question is 0.83, so the floor alone kept neighbouring
  subjects. `kb_get` (`ids` takes up to 10) reads entries whole;
  `full: true` returns the old 600-character excerpts with evidence and tags.
  Hits used to be those excerpts, eight by default and up to fifty: a median
  answer of 10.7 KB, and in 55% of queries the agent fetched the entries it
  relied on with `kb_get` anyway.
- **The store cannot filter by scope or type while it searches**, so the base
  asks it for more than it needs; a gated search that found too few looks wider
  (×4, up to 800) until enough visible entries pass, the candidates fall below
  the floor, or the store runs out. Before, another project's entries could
  fill the nearest 52 and leave the reader with nothing.
- **A filter that leaves a question with nothing is dropped once.** A
  question with a `type` or `topic` that finds nothing is asked again without
  it, at the floor, and `note` names the dropped filter. In the week to
  2026-11-01 a filtered question came back empty 21% of the time against 6%
  unfiltered, and an empty answer reads as "nothing on file". Hits from word
  overlap (a store without similarity search) have no relevance to hold to
  the floor, so that store is not asked again.
- **Records come back apart.** A question without a `type` also lists up to
  two records under `records`, each with the day it was filed (`updated`).
  They must pass the floor and are matched to the question alone, even when a
  topic was named, since the measurement asked about may be filed under a
  campaign's topic. They stay out of `entries` and use none of its
  `limit`: a record is
  one run's result, not a standing claim. 46% of the entries written in the
  week to 2026-11-01 were records, and no untyped question showed them.
- **Unfiltered reads are the reader's own**: `kb_query` with neither a question
  nor a filter returns this project's and task's entries; `kb_topics` without
  a type lists this project's and task's topics (40 at most) and every area —
  a type — with its size; with a type it lists that area's topics, largest
  first, 100 to a page (`page`). The topic index in the system prompt has the
  same shape.
- Callers that rank on their own (guideline matching, the owner's
  `/api/knowledge` view) set no floor and get the nearest entries as before.

### Writing: duplicates, records and size

What agents write is checked (`services/knowledge/taxonomy.ts`,
`KnowledgeBase.addChecked` / `updateChecked`); the owner's writes, the
internal writers and migrations go through `add` and skip all of it.

- **Duplicates.** `kb_add` searches the live entries the writer can see with
  the first 400 characters of title and content. At relevance 0.92 or more it
  refuses, naming the entry (`duplicateOf`) and saying to `kb_update` it; from
  0.85 it files the entry and names the close ones (`related`). Of 80 adds
  sampled in October 2026, 54% had an older entry at 0.85 or more and 18% at
  0.92 or more. An agent overrides a refusal only by naming the entry
  (`distinct_from`) and saying how its claim differs (`difference`), which is
  kept on the new entry as its `note` and a `distinct-from:<id>` tag. Only a
  close claim blocks an add: a record that close is named in `related` (each
  item says its `type`) with a hint, since the writer may never have seen it;
  11 refusals in the week to 2026-11-01 named a record. A claim that close
  still refuses a new record.
- **Records.** `type: record` is a dated measurement, a run's result or a
  decision at a commit. It is task-scoped unless the writer says otherwise.
  Like the activity log, it is left out of `kb_topics`, the topic index,
  consolidation and an untyped query's `entries` (a question lists the
  closest two apart, under `records`); asking by type returns it. A claim
  that reads like a record is filed with a hint to re-file it. A third of the
  claims added in two weeks of October carried a date.
- **Size.** Content over 4,000 characters is refused, saying to split
  it or put the long text in a file and cite the path; the protocol asks for
  1,500 or less. One session had filed a repository file by file, 2–11 KB
  each. Agent merge, conflict and guideline tools apply the same limit
  before writing or superseding any source. The owner's direct API is still
  exempt.
- **Global fields.** Local paths, session IDs and the recognised LAN-address
  pattern are checked in authored metadata and evidence as well as title and
  content. An update checks its effective scope and inherited fields even
  when `scope` is omitted; re-file older local knowledge into its project
  or replace the local evidence with a portable source. Merge/conflict checks
  include inherited evidence and tags. This pattern check cannot show that a
  claim holds everywhere or catch every customer name: the writer stays
  responsible for scope and confidentiality.

Every write answers `{ok, id, path}` plus what is particular to it (`scope`,
`supersedes`, `related`, `hint`), never the entry.

A query returns global knowledge plus the reader's own project and task, and
nothing else: one project's knowledge never reaches another. A caller outside
any session (a test, a direct tool call) sees global alone — it cannot say
where it stands, so it gets what is true everywhere.

Scopes are the user's projects and tasks, from the workspace registry
(`packages/core/src/services/workspace/`), published to each turn through an
AsyncLocalStorage (`runWithWorkspaceScope`), as the working directory is.
Deleting a task or project **destroys** the knowledge scoped to it; the
sessions filed under it are re-filed, never deleted. The purge runs before the
deletion and a failure aborts it, because ids come from names and a project
recreated under the same name would otherwise inherit the old one's entries.

Entries are never edited in place. A correction is a **new version** that
supersedes the old one, which stays on file as history. Every entry is in one
of three states:

- `active` — the current claim on its subject.
- `superseded` — replaced (by a newer version, a merge, or a resolution) or
  retired. Not returned by default.
- `conflict` — a consolidated entry carrying two positions the evidence could
  not settle. Returned by queries **with a warning**, listed for the user,
  until someone resolves it.

### Bounded lineage through `kb_get`

`kb_get({id, history: true})` appends metadata rows and labelled stored
edges. Without `history` (or with `false`), the answer is unchanged: the
full entry and its direct links. `ids` also takes the option, with the same
scope checks. Every lineage answer says **provenance, not valid-time history**:
`created_at` carries over across revisions, and a superseded object's
`updated_at` is rewritten. Neither timestamp gives a validity interval.

The read-only API underneath is
`KnowledgeBase.history(id, {maxNodes?, visibleTo?})`. It returns the starting
`id`, `note`, metadata-only `nodes` in breadth-first discovery order, stored
`edges` (`id`, `from`, `to`, `relation`, exact `properties` including `reason`),
`cycles`, `hidden`, `missing`, `counts`, `maxNodes` and `truncated`. Nodes carry
`id`, `version`, `status`, `updatedAt`, `type`, `topic`, `path`, `title`, but
no full claims or creation dates. Retired entries have the usual
`superseded` status and no replacement edge.

The walk follows `SUPERSEDES` both ways, including merge parents and
replacements of an old entry. Incoming and outgoing `CONFLICTS_WITH` rows
appear as labelled links to visible endpoint metadata, without expanding those
endpoints through the conflict. Only stored relation rows produce edges;
versions, timestamps and `supersededBy` never invent a link. Directed
SUPERSEDES back edges are reported in `cycles`; a merge's converging paths are
ordinary revisits, not cycles. Each reachable lineage node is expanded at most
once.

The default budget is **64 entry reads**, with a hard maximum of **128**
(finite values are rounded down and clamped to 1–128; nonfinite values use 64).
The November 14 audit, section 5, measured 42 ancestor nodes including the
start and 357 revisions with multiple parents, with no cycles or dangling
targets. 64 leaves room above that measured depth; successors and merge
branches can still go past it. Hidden, missing and conflict endpoints use
the same budget. Each direction consumes only `maxNodes` relation rows
plus an overflow marker, and the walk examines at most `4 * maxNodes` distinct
relation rows. The existing store adapter may fetch all incident rows before
applying its limit; this promises no server-side byte limit and adds no engine
capability.

Visibility uses the existing scope filter (global plus `visibleTo`'s project
and task). An invisible or nonexistent start gets the same unavailable error;
the tool reuses its by-id guard. Hidden and missing endpoints and their
incident edges are omitted, counted once when read, and never traversed. The
walk does not join across them. `truncated` signals an omitted endpoint,
a spent budget with work left, or relation overflow. Counts cover only the
bounded walk, not the total size of a hidden or unread graph:
`examined` counts entry reads, `expanded` lineage expansions, `relations`
distinct rows examined, `nodes` and `edges` returned items. A truncated result
with no cycle does not prove there is none elsewhere.

The tool shows one-line node and edge rows (including stored relation ids
and labels). Display paths are cut to 100 characters, titles to 160 and
properties to 240; shortened fields carry `displayShortened` and `truncated`.
The API keeps complete metadata and properties. The whole serialized answer
with history is fitted to **39,000 characters**, below the bridge's
40,000-character limit: it drops later requested entries first, then trims
lineage nodes and their edges, with a `truncated` flag and a hint to request
one node without history. A single entry whose own content cannot fit returns
a bounded error and the provenance note. Ordinary reads keep their existing
bridge behaviour. Tests include the measured 42-node depth with
4,000-character content and an adversarial fixture with long escaped fields;
they assert the budget on the real serialized tool result.

## The engine

Storage is [Grizabella](https://github.com/pwilkin/grizabella), a tri-layer
memory framework (SQLite for the relational view, LanceDB for embeddings,
Kuzu/LadybugDB for the graph), driven through its MCP server. The framework
spawns `grizabella-mcp` over stdio on first use and keeps it for the life of
the process.

The schema is created on first use. The names carry a `V2` suffix: Grizabella cannot
add a column to an existing object type, so the schema that gave entries a
scope is a type of its own.

- object type `KnowledgeEntryV2` with the fields above plus `search_text`
  (`title` + `content`, the embedding source);
- embedding `KnowledgeEntryV2_search` over `search_text`, model
  `huggingface/mixedbread-ai/mxbai-embed-large-v1` (Grizabella's default —
  changing it later invalidates every stored vector);
- relations `SUPERSEDES_V2` (newer → older, with a reason) and
  `CONFLICTS_WITH_V2` (a conflict entry → each position it holds).

**What is on file is kept in memory** (`MetadataCache.ts`): one row of
metadata per entry (type, subtype, topic, scope, status, last write), read
once and kept current by every upsert and delete the base makes, and read
again after the engine reconnects or a write fails. The topic index, the
scope summary, topic suggestions and consolidation's listing read it. Each of
them used to fetch every row whole — 36 MB over stdio and 10–16 s during which
the engine answered nobody else — and the prompt's topic index did so once a
minute per scope; one such answer crossed the MCP SDK's 10 MiB stdio cap and
took the engine down on 2026-10-23. That single read asks the engine for the seven
fields only (`find_objects` with `properties`, 0.8.1): 2 MB instead of 36.

### Installing the engine

```bash
uv tool install --python 3.13 --index https://download.pytorch.org/whl/cpu 'grizabella>=0.8.2'
```

puts `grizabella-mcp` and `grizabella-maintain` on `PATH` (drop `--index` on a
machine with an NVIDIA GPU and `useGpu: true`). Grizabella needs Python 3.12 or
3.13 and brings torch, LanceDB and Kuzu with it (several GB). The first query
downloads the embedding model.

**Use 0.8.2 or later.** 0.8.1 works, but does not repair itself after a crash
(see below). Engines before 0.8.1 appended one LanceDB fragment and
manifest per write and never compacted: after six weeks the vector table was
3.2 GB of manifests for 25 MB of vectors, a search took 184 ms, and every
tenth write stalled 30 s in Lance's auto-cleanup. 0.8.1 replaces rows in
place, compacts after 64 writes or five quiet minutes, keeps ten minutes of
versions, and builds an exact (IVF_FLAT, L2) index only past 50,000 rows, so
distances, and with them the relevance calibration, are unchanged. On a copy
of that base: 26 MB, 7 ms per search, 8 ms per write on LanceDB's side.

It also carries LadybugDB 0.20.4, which cannot replay a WAL written by the
0.17.x that earlier engines pin: it quarantines the WAL, opens the graph
without it, and rewrites the file in a format 0.17.x cannot read. So upgrading
an existing base means, with the server stopped and the database backed up:

```bash
grizabella-maintain --db-path ~/.synagent/knowledge/db compact        # once
grizabella-maintain --db-path ~/.synagent/knowledge/db rebuild-graph  # the graph tier, from SQLite
```

SQLite is authoritative for objects and relations alike: its relation table
holds every `SUPERSEDES` / `CONFLICTS_WITH` edge with its reason, and that is
what `kb_get`'s history links read, so they never depended on the graph tier,
which serves only complex-query traversals. `rebuild-graph` moves the old
graph files into `graph-backup-<time>/`.

Configuration lives in `~/.synagent/plugins/knowledge-base.json` (all keys
optional):

```json
{
  "enabled": true,
  "skillsEnabled": true,
  "command": "grizabella-mcp",
  "args": [],
  "dbPath": "~/.synagent/knowledge/db",
  "useGpu": false,
  "embeddingModel": "huggingface/mixedbread-ai/mxbai-embed-large-v1",
  "consolidation": { "nightly": true, "weekly": true, "hour": 3, "connectionId": "…" }
}
```

Environment overrides: `SYNDATIS_KB_DISABLED=1`, `SYNDATIS_KB_COMMAND`,
`SYNDATIS_KB_DB_PATH`, `SYNDATIS_KB_CONSOLIDATION_DISABLED=1`.
`SYNDATIS_DEBUG_KB=1` echoes the server's stderr.

Changing `embeddingModel` does **not** migrate an existing database. It
applies only when `KnowledgeEntryV2_search` is created; an existing definition
and its vectors keep their original model. `similarityScale` and `minRelevance` must
also be calibrated for that model and pooling method. The installed
Grizabella 0.8.1 Hugging Face adapter uses mean pooling, unnormalised vectors
and the same encoding for queries and documents. A model that needs CLS or
last-token pooling, or a query instruction, needs an adapter change as well
as a model name. The engine can hold several embedding definitions, but this
application uses the fixed `KnowledgeEntryV2_search` name.

Rehearse an embedding migration on a separate database directory:
export SQLite objects and relations, create a fresh schema with the selected
embedding definition, import objects with their IDs and properties intact,
then relations; verify object IDs, versions, scope counts, history links and
vector coverage. Run a labelled retrieval set before choosing score floors
or duplicate thresholds. Keep the original directory for rollback. Switching
the server's configured directory needs an explicitly scheduled restart;
never open a second writer on the live three-tier directory. Keep
`useGpu: false` for CPU evaluation. The November 14 audit tries alternative
models on a copied SQLite corpus, not the live base.

When the engine cannot start, every knowledge tool answers
`{ "ok": false, "error": "Knowledge base unavailable: …" }` with the install
hint, agents carry on without it, and the prompt section is left out. The
base remembers a failed start for a minute, so a burst of calls does not spawn
a Python process each.

When semantic search fails, the base falls back to keyword matching.
`kb_query` marks that answer `searchMode: "keyword"` and explains that an
empty answer does not prove absence. A new engine connection lets semantic
search and the duplicate probe recover; the fallback does not turn them off
for the rest of the application's life. Without one, the base tries a search
by meaning again every five minutes.

**The app says so.** The desktop's sidebar shows a red book beside the
notifications, and the phone's Now a red line, while semantic search is down or
the engine does not start; either opens the reason, since when, and **Check
now**. They poll `GET /api/knowledge/health`, which answers from what the last
calls met and starts no engine:
`{state: "ok" | "off" | "not-installed" | "engine-down" | "search-down", since?, error?}`.
While something fails, asking also tries again in the background every few
minutes, so the alert clears by itself. A base that is switched off, or whose
engine was never installed, shows nothing. `POST /api/knowledge/health/check`
tries the engine and one search at once. Timeouts count once they have gone on
for five minutes.

A crash or power cut can leave the vector index unreadable, or cost the graph
everything since its last checkpoint. Grizabella 0.8.2 and later repairs both
when the engine starts: it rolls the vector table back to its newest readable
version, then, in the background, writes what the graph lacks from SQLite and
embeds what has no current vector (about an hour for 2,500 entries on a CPU).
After an earlier version lost graph writes, run `grizabella-maintain
rebuild-graph` once with the server stopped, which also refreshes nodes that
are out of date. The knowledge base itself reads links from SQLite, so a gap in
the graph does not show in the app.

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
| `knowledge:read` | `kb_query` (by keys and/or a free-text `question`; brief hits), `kb_get` (entries in full with direct links; `id` or `ids`, optional `history: true` for bounded provenance), `kb_topics` (what is on file); `activity_query` (one line per entry), `activity_get` (one entry's details), `session_list`, `session_history` (see *The activity log and session history*) |
| `knowledge:write` | `kb_add`, `kb_update` (new version + reason), `kb_retire`; `activity_log` |
| `knowledge:curate` | `kb_find_conflicts`, `kb_resolve`, `kb_merge`, `kb_flag_conflict`, `kb_pending_conflicts` |

Every tool returns JSON with `ok`. A query result marks a conflict entry with
`"warning": "UNRESOLVED CONFLICT — …"`.

**Answers are bounded.** The knowledge MCP bridge cuts any answer over 40,000
characters — list items from the end first (counted in `omitted`), then the
longest strings — keeps it JSON, and marks it `truncated` with a hint on how to
narrow the request. In two weeks of October 2026, Claude Code refused 43
answers of 64–85 KB (`kb_topics`, `activity_query`, `kb_query`) outright as
too large, and the agent got nothing.

## When agents use it

The protocol (`KNOWLEDGE_PROTOCOL`, about 340 words) asks for one or two
`kb_query` questions at the start and `kb_get` for the hits used, and spends
the rest on writing: one claim per entry under 1,500 characters; what will not
be true next month without the commit hash is a record or the activity log;
one entry per campaign, written when it ends; a close match is updated, not
added to. Asking first was already the norm (the first lookup was a session's
first or second tool call in 363 of 376 sessions in October 2026); what went
wrong was what was written. It reaches agents three ways, and the third
decides whether it happens.

1. **System prompt.** Every chat and persona subagent whose tools include the
   plugin gets a "Knowledge base" section — the protocol plus a compact index
   of the topics on file (`Everywhere, by type …: library 6, tool 2; this
   project and task: library/ggml (4), tool/cmake (2)`), rendered from the
   metadata in memory.
   The first prompt after a start has no index while the metadata is read.
   A prompt that already carries the protocol does not get it twice.
   See `appendKnowledgeContext`. A Claude Code or Codex delegate reads the
   protocol once: Claude Code in its system prompt, Codex at the head of its
   input. The bridge declares no MCP `instructions` (Claude Code 2.1.294 shows
   them cut at 2,048 characters, a second copy; Codex 0.163 never shows them),
   and `run_coding_agent` adds no preface: a delegate used to read it three
   times. An agent that carries `kb_query` but not `kb_add` gets only the
   reading half (`KNOWLEDGE_READ_PROTOCOL`): told how to write with no tool to
   do it, a model spends turns on calls it cannot make. The
   `adhoc-workflow-runner` is one: it reads the base (`kb_query`, `kb_get`,
   `kb_topics`) to check how a piece of the platform behaves before reading
   its source.
   A generic appended section is not enough: Coder++ carried the
   plugin and every `kb_*` tool and never queried once, because its own prompt
   is an explicit procedure (a flowchart, a rules table, a mandatory checklist)
   that never named the base, and a model follows the procedure it was given.
   The lookup has to be a step of each persona's own method — enforced by
   `test/unit/shippedPersonas.test.ts` — and one step is enough: the rest is
   the shared protocol's (Coder++ restated it ten times).
2. **Personas.** All shipped personas carry the plugin; the read-only ones
   allow the read tools plus `kb_add` / `kb_update`, since establishing facts
   is what they do.
3. **Workflows.** Exploration states of the shipped workflows have
   `knowledge:read` and a line telling the model to check the base first;
   synthesis states (`finalize`, `compose`, `merge`, `summarize`) have
   `knowledge:write` and a line telling it to record what it verified.
   An install does not overwrite the copies under `~/.synagent/workflows` and
   `~/.synagent/personas`; run `node packages/core/scripts/install.js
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
- `kb_find_conflicts` and the duplicate sweep never group it: many entries on
  one task are a log, not a conflict.

Records (`type: record`) are kept apart the same way, except that a question
also lists the closest two under `records` (see *Reading only what is
relevant*).

`activity_log` writes one entry: a one-line summary, details, an outcome
(`done` / `partial` / `failed` / `in-progress`), the time, the session id
and kind, and the directory. `details` over 2,000 characters is refused:
long text goes in a file whose path the entry cites. `activity_query` returns
one line per entry (id, time, summary, outcome, session, project and task),
newest first, or most relevant first when given a `question`;
`activity_get` reads one entry's details. The session comes from `getSessionContext()`
(`packages/core/src/lib/session-context.ts`), which the server sets around a
chat turn, a workflow run, and every tool call a coding agent makes
through the knowledge MCP bridge. The protocol asks for one entry per piece
of work, when it ends or stops partway.

Alongside the log, `session_list` and `session_history` read the sessions
themselves — native chats, workflow runs, and the coding-agent runs
the server drives — from wherever the freshest copy is: a loaded session's
buffer, the chat store's event log, or a workflow's
`logs/<id>/transcript.jsonl`. `session_history` returns a timeline (who said
what; with `detail: steps`, tool calls with their outcome, workflow state
changes and subagents; the default), the most recent items of a time window,
with a cursor to page back. A `steps` timeline reads at most a session's
newest 20,000 stored events and says where it cut; `detail: messages` reads
the whole conversation. Core defines the contract
(`services/session-history.ts`); the server registers the implementation
(`SessionHistoryService`). Without it — the CLI, tests — the tools say so.

**Who reads what.** Claim scoping stays strict. History follows another
rule, because "what happened today" is a workspace question: a session in the
**General** project (the workspace-level view the coordinator also
uses) reads every project's log and sessions; a session inside a project reads
that project's, all of its tasks, and is refused anything else. A public PR's
session never sees a private project's activity; a recap asked for in General
sees it all.

## Talking to the base

The `knowledge-base-consultant` persona is how the user works with the base.
Start a chat with it to ask what is on file about a subject (it answers from
entries it actually read, cited by id and path, and says what is missing),
to add, correct, retire, resolve or merge entries on request (it confirms
before anything leaves circulation), to have it research a gap — quick
lookups, or the internet / file researcher workflows — and record the
findings as claims with evidence, or to run the consolidation workflow and
apply your decisions on the conflicts it reports. The orchestrator can
delegate the same questions to it.

## Consolidation

Consolidation runs on its own, in two stages, so a model only ever looks at a
short list. Until October 2026 `knowledge-consolidator` had never run, and the
base reported no conflict while 54% of new claims had a close older neighbour.

**The nightly sweep** (03:00, no model) compares every live claim written
since the last sweep with its nearest live neighbours and keeps the pairs at
relevance 0.85 or above (`kb_query`'s units) that one reader can see together:
the same scope, or one of them global. Pairs are clustered so that each
cluster is readable from one place (global plus at most one project or task).
The activity log, guidelines and records are never paired. Pairs persist
between sweeps, so a sweep probes only what changed (at most 1,000 entries; the
rest wait for the next), and a pair drops out when either side is superseded.
The state is `~/.synagent/knowledge/consolidation.json`, beside the database it
describes. A server that was down at 03:00 sweeps a few minutes after it
starts; one that has never swept does nothing at startup.

**The weekly pass** (Sunday, after the sweep) starts the
`knowledge-consolidator` workflow on the clusters no run has reviewed yet: one
run per place they belong to, filed there — global clusters under General, a
project's under that project, a task's under that task, since a run's tools
see only its own scope — titled "Knowledge consolidation: …" on the dashboard,
one after another. Stopping one stops the pass. It runs on
`consolidation.connectionId`, else the default native connection. A missing
or deactivated connection, or one that runs a CLI (Claude Code, Codex), is
refused before any run starts, and the pass is skipped with the reason.

The workflow takes the clusters as its `clusters` input. For each it reads the
entries, decides whether they are duplicates, a series of snapshots of one
piece of work, a contradiction, a misfiling or harmless overlap, and acts
once: `kb_merge`, `kb_resolve` (keeping the newest of a series), `kb_update` a
topic, `kb_retire` a narrower duplicate of a global entry, or — when the
evidence cannot decide a contradiction — `kb_flag_conflict`, which replaces
the entries with one that states both positions and carries a `conflict_note`
saying what would settle it. It reports unresolved conflicts first: that
report is how the user learns of them. Until someone resolves them
(`kb_resolve` with one position, or `kb_update` with the answer), those entries
keep showing up in queries with their warning, and `kb_pending_conflicts`
lists them. Run without `clusters` (from the Researcher persona as
`run_knowledge_consolidator`, or the knowledge-base consultant) it surveys with
`kb_find_conflicts` instead: every type/topic with more than one current entry,
plus look-alike pairs filed under different topics.

Configuration is the `consolidation` key of
`~/.synagent/plugins/knowledge-base.json` (`nightly`, `weekly`, `hour`,
`weekday`, `connectionId`, `threshold`, `maxProbesPerSweep`,
`maxClustersPerRun`). By hand: `POST /api/knowledge/duplicates/sweep`,
`GET /api/knowledge/duplicates`, `POST /api/knowledge/consolidation/run`.

## Skills

[Skills](skills.md) are durable procedures with applicability and optional text
files. They share entry scopes and version history, are picked for matching
user, assignment and state prompts without an LLM call, and offer
`skill_add`, `skill_update`, `skill_list`, `skill_read` and `skill_use`. They
stay outside claim queries and consolidation. The linked guide covers the prompt
and file budgets, measured relevance floor, lifecycle, configuration and limits.

## Guidelines

Standing instructions for delegated work are entries of type `guideline`,
kept out of claim queries, the topic index and consolidation. Every
delegation runs `withGuidelines` (`agents/delegation-guidelines.ts`). The
delegating model is asked only when some visible guideline scores
`keywordScore` 4 or more against the assignment's own words. A bar of 2
skipped nothing, since tags like `testing` appear in most assignments; 4
skipped 44 of 448 replayed delegations, 37 of which the model had answered
"none". The model then picks from at most 6 candidates: keyword ranking over
every visible guideline plus semantic hits at relevance 0.66 or more (guidelines the
models chose scored 0.58–0.86 with the engine's embedder, unrelated keyword
lists at most 0.65). A run reuses its decision for an identical assignment.
`guideline_add` is for a rule whose absence cost real time twice: one
sentence, after `guideline_search` found nothing like it. A rule that holds
only inside one project belongs in that project's scope. On equal keyword
scores a task's guideline ranks before its project's, and a project's before a
global one.

What changed after measuring 1,915 decisions (2026-11-19):

- **Keywords that tell nothing apart are dropped before ranking**
  (`pruneKeywords`): one matching more than 40% of the visible guidelines,
  once there are 6 to count (`PRUNE_MIN_GUIDELINES`), never leaving fewer than
  3. If that would leave no keyword matching any visible guideline, the rarest
  matching ones go back (up to 3), so a catalogue about one subject still has
  something to rank by. The note names the dropped ones ("too common to rank
  by"); the knowledge briefing still searches with all of them.
- **The choice is not asked when nothing is close**: no candidate scores 2
  against the model's keywords and none came from the semantic search at
  0.74 or more. Replayed, this skips about 3% of the choices that answered
  "none"; every note now carries the best keyword score and nearest relevance.
- **A choice the model did not give** is asked once more when it came back
  empty or failed, but not after a timeout. Without one, keyword matching
  takes at most 2 guidelines, each naming 2 of the keywords among its own
  `applies:` keywords; before, it took every candidate sharing two words, up to six
  (63 delegations got six on 2026-11-17/18). Replayed against the model's own
  1,532 decisions, the old rule picked 8,627 guidelines (11% of them the
  model's choice), the new one 426 (40%). The note says whether the choice
  timed out, came back empty or failed, and the result carries `fallback`.
  With no model keywords either — the keyword question failed too, and there
  is a model host to have asked — nothing is attached at all (`canFallback`):
  keyword matching only stands in for a choice when a model was never there to
  give one.
- The default-connection model that picks guidelines for Claude Code and
  Codex delegations answers within 30 s per question
  (`GUIDELINE_ASK_TIMEOUT_MS`; it was 12 s, and half its choices fell back):
  the keyword question, then the choice and its one retry, which share a second
  30 s deadline — up to 60 s inside a Claude Code subagent's 75 s briefing
  budget (`BRIEFING_BUDGET_MS`, inside the hook's 90 s).
- The appended sections say that the user's rules outrank both the
  guidelines and the assignment.
- The ad-hoc workflow validator is briefed too, with guidelines picked from
  what the workflow's states are told to do (`validatorSubject`), placed
  before its reply contract.
- Every delegation tool's `instruction` parameter carries the same short
  checklist (`ASSIGNMENT_CHECKLIST`): goal, paths, the user's instructions
  from the conversation (which the delegate cannot see), how to check the
  result, what to report; standing rules reach the delegate already.

A subagent that Claude Code starts with its own `Agent` tool is no delegation
of ours, yet it gets the same briefing (`packages/server/src/services/coding/subagents.ts`).
A `PreToolUse` hook puts its prompt through `withGuidelines` (provider
`claude-code`). The default text connection's model picks the guidelines,
since the model behind the CLI cannot be asked a side question; with no such
connection, keyword matching picks them. The skills selected for the prompt
go with them. A `SubagentStart` hook adds the rules, the knowledge protocol
and the skills catalogue, which the parent reads in its system prompt and a
subagent does not get. When a coding-agent session starts another coding
agent with `coding_agent_start` (served by the knowledge bridge), its
instruction goes through `withGuidelines` the same way, filtered for the CLI
it starts, and the start's result lists what was added. `persona_start` (a CLI
session running one of our personas) does the same as `run_subagent`: the
guidelines are not filtered for a coding agent, and the start's result lists them.

A guideline whose `applies:` keywords name a coding agent (`claude-code`,
`codex`, `antigravity` / `agy`, `mistral-agents`) goes only to delegations
to that agent (`suitsProvider`); a persona subagent gets it regardless, and the
decision cache is keyed by provider. In the week to 2026-11-01 the Claude
Code absolute-paths guideline reached 15 Codex runs and none of the 63 Claude
Code runs. Both keyword and semantic
candidate lists must obey the provider filter: semantic matches cannot bring
back a guideline excluded from the supplied candidate set.

The model's answers are read strictly. A keyword answer that is tool-call
markup, code, JSON or prose (`parseKeywords`), or a choice whose first line is
not a list of numbers (`parseChoice`), falls back to word matching, and the
decision is not cached: 24 delegations that week took markup for keywords, and
digits anywhere in a reply used to count as a choice.

**Relevant knowledge.** The same keywords then search the base once more, with
no model call: up to 3 entries, records included, at relevance 0.80 or more and
never a guideline already listed, go after the guidelines under "Relevant
knowledge", one line each (id, title, path, excerpt; a record with its day),
1,200 characters in all. The result reports them as `knowledgeAdded`. With no
guideline visible, keywords come directly from the assignment without a
model call. A store without similarity search adds no briefing. These
excerpts only point to claims; a delegate must still read any entry it relies on
with `kb_get` and check its version and evidence against the current source.

## Two views of the base

Agents reach the base through their tools, under the scope of the session they
are running in: global knowledge plus their own project's and task's, and
nothing else. That containment is the point of scoping.

The user's view is the opposite, because the base is theirs. `/api/knowledge`
is not scope-filtered: `GET /scopes` lists every scope that holds entries,
named as the user named them and flagged when the project or task behind one
has been deleted (its entries outlive it, and cleaning those up is why
someone opens this), with its conflicts and near-duplicates counted.
`GET /topics`, `GET /entries` and `GET /entries/:id` read across everything,
`GET /conflicts` lists what still needs a decision, `GET /duplicates` the
clusters the last sweep found, and
`PATCH /entries/:id` re-files or corrects an entry — a reason is required,
because the previous version is kept as history.

Deleting has two meanings and both are available. Retiring
(`DELETE /entries/:id` with a reason) keeps the entry as superseded history,
which is right when a claim stopped being true. `?hard=1` destroys it, for
something that should never have been recorded.

Every one of those answers **503 with a readable reason** when the engine is
unreachable, rather than an empty list: "nothing on file" and "could not ask"
look identical in a tree and call for opposite reactions.

Connected instances are a third reader: they get live global claims, and those
of projects you choose, with local details taken out. Entries copied from one
carry the tag `mesh` and the origin `mesh:<instance>`. See [mesh.md](mesh.md).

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
- `packages/core/src/services/knowledge/MetadataCache.ts` — what is on file,
  kept in memory between the base and its store.
- `packages/core/src/services/knowledge/taxonomy.ts` — the types, the write
  rules (records, size, topic suggestions).
- `packages/core/src/services/knowledge/consolidation.ts` — the near-duplicate
  sweep; `packages/server/src/services/KnowledgeConsolidation.ts` — its schedule
  and the weekly pass.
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
  `knowledgeScopes.test.ts` (scoping, purging),
  `knowledgeBasePlugin.test.ts`, `knowledgeMetadataCache.test.ts`,
  `knowledgeRelevance.test.ts`, `knowledgeTaxonomy.test.ts`,
  `knowledgeWriteRules.test.ts`,
  `knowledgeConsolidation.test.ts`, `workspaceRegistry.test.ts`, and
  `packages/server/test/unit/routes/workspaceRoutes.test.ts`.
