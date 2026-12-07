# Skills in the knowledge base

A **skill** is a reusable procedure: a name, a one-line description, when it
applies, longer internal instructions, and optional text scripts, templates or
fixtures. A claim (`kb_add`) says what is true; a guideline (`guideline_add`) is
a short instruction appended to delegated work; a record describes a dated
result. Use a skill when the agent needs the steps and supporting files to do
something again. Filing a skill does not establish that it has been verified:
put the verification source in `evidence` and retain appropriate caveats in
its body. Existing claims, private assistant memories and guidelines are not
converted or imported automatically.

## Filing and reading

The `knowledge-base` plugin provides five tools:

| Tool | Ability | Purpose |
|---|---|---|
| `skill_add` | `knowledge:write` | File a procedure with applicability and optional files |
| `skill_update` | `knowledge:write` | Replace a current version, with a reason; omitted fields and files are inherited |
| `skill_list` | `knowledge:read` | List names, descriptions and applicability; optional text search and 20-item pages |
| `skill_read` | `knowledge:read` | Read one current visible procedure, evidence and file manifest |
| `skill_use` | `knowledge:read` | Pull in a procedure explicitly and materialize its files; never execute them |

Use `kb_retire` to stop offering a skill. `kb_update` directs skill changes to
`skill_update`, so files and applicability cannot be silently detached from
the body. Claim curation tools refuse skills. `kb_query` with `type: skill`
returns them, but untyped claim queries, topic summaries, relevant-claim
briefings, consolidation and duplicate sweeps exclude skills and skill files.
The normal knowledge MCP bridge exposes the same tools, with the same scope
checks. `skill_use` needs an active agent context to choose a destination and
emit a notice; a standalone reader can use `skill_read`.

Example arguments to `skill_add`:

```json
{
  "name": "validate-workflow",
  "summary": "Validate a workflow against the platform contract.",
  "when": "When validating or repairing an ad-hoc workflow definition.",
  "keywords": "workflow,StateGraphConfig,parameterMappings",
  "scope": "project",
  "body": "Check the declared inputs, outputs and transitions. Compare Operation parameterMappings with the harness result. Run python3 scripts/check.py from the materialized files directory when execution is permitted. Report mismatches before running the workflow.",
  "files": "[{\"path\":\"scripts/check.py\",\"text\":\"print('fixture check')\\n\"}]",
  "evidence": "A pointer to the verified procedure and its acceptance checks."
}
```

Names are lower-case words separated by hyphens. The default scope is the
session's **project**, including General. Outside a scoped session the writer
must choose global explicitly. Reuse alone does not make a procedure portable:
scripts often carry the same private paths and hosts as working notes. Project
and task ids come from the session, never from tool arguments. Readers see
global skills plus their own project's and task's skills.

An explicit global write checks the name, description, applicability,
keywords, body, evidence and every file's path and content with the existing
KB local-detail detector. An update checks inherited fields too. It refuses
recognised local paths, session ids and LAN addresses. This is a syntactic
guard, not a confidentiality classifier: the author must still exclude
customer names, secrets and other nonportable details.

## Selection and prompt representation

The selector uses the actual user message, persona assignment or generated
workflow-state prompt. It does not search a chat's system prompt. The
procedure has to fit the task; user constraints and the agent's permissions
continue to take precedence.

1. Read the visible current-skill catalogue, cached against the KB's metadata
   fingerprint. With skills disabled, skip even that access. An empty
   catalogue adds nothing to the prompt.
2. An exact bounded name or its space-separated form selects explicitly:
   `/skill validate-workflow` and a request naming “validate workflow” both
   work. This bypasses the relevance floor. A shared name resolves to the
   task version before project before global. Explicit choices come first,
   in request order. More than two explicit choices produces a notice naming
   the deferred ones; `skill_use` can fetch them individually.
3. Otherwise require a whole applicability keyword or phrase somewhere in
   the supplied prompt before making an embedding query. No match means no
   semantic query. Keywords are literal, case-insensitive terms, not stems.
4. Search the existing embedding definition, intersect results with those
   visible keyword candidates, and require relevance **0.72**. Embeddings use
   the skill's name, summary, applicability and keywords, not its long body
   or files. There is no model completion or model-based keyword extraction.
   Semantic failure does not turn uncalibrated word overlap into a match;
   explicit invocation remains available if the store can still be read.
5. Reuse identical prompt decisions within the context. Render the catalogue
   and full selected bodies through `appendKnowledgeContext`. A visible
   `skill_applied` executor notice (or persona progress notice) names each
   newly applied version and its file directory.

The catalogue has a **3,000-character** budget. Rows are complete; an omitted
count points to `skill_list`. At most **two** procedure bodies occupy the
active context, with a **26,000-character** combined section budget excluding
the catalogue. Bodies are never truncated to fit: older active procedures
are displaced when needed. A version already active is reused without
another copy or notice. Native system sections persist across follow-up turns;
coding sessions receive a catalogue update and newly applied bodies in their
input, with no repeated body in subsequent turns. Explicit `skill_use`
returns the body again by request. Application state belongs to a loaded
session/persona/workflow run, not the database; a reloaded session can apply
its procedures again.

The hooks cover native `ChatSession`, the persona runner (including
`run_subagent`, `run_subagents` and the directly launched
`adhoc-workflow-runner`), generated LLM-bearing workflow states in
`StateMachineAgent`, and `CodingSession` for both Codex and Claude Code,
including follow-up messages in a still-live run. SimpleTask, Operation,
manual Decision and no-tool state tests pin the restricted-state behavior.
Parallel workflow children use the same state-machine path. No tool abilities
are added by skill injection. Auxiliary one-shot calls such as guideline
choice, compaction, dashboard status and a persona's human-input answerer
are not independently matched; they are not new user assignments.

The in-memory catalogue is checked on each prompt. Initial load or a changed
fingerprint reads current visible skill entries; a warm unrelated prompt does
only metadata/keyword work. The existing semantic query widens its global
candidate search up to **800** rows and returns at most **50** current visible
skill hits before the applicability intersection. A large unrelated corpus
can therefore still crowd out a skill. Decisions and per-base catalogue
scope caches each have **128** slots. Store outages silently leave automatic
skill text out; direct tool calls return a readable error. Cold engine start
can still delay the first prompt by the existing KB startup timeout.

### Calibration

The November 14 skills campaign replayed **31 labelled prompts** against five
prototype procedures: **25 retained real assignments** from the preceding
KB audit (including its repeat-read validator trace and mobile release
assignments) and **six constructed boundary cases**. CPU mxbai mean pooling,
512-token truncation, the production 607.15 distance scale and two-decimal
relevance scores were used. This is development calibration, not held-out
accuracy or a live success-rate estimate.

| Floor | True positives | False positives | False negatives | Precision | Recall |
|---|---:|---:|---:|---:|---:|
| 0.70 | 13 | 1 | 0 | 92.31% | 100% |
| **0.72** | **12** | **0** | **1** | **100%** | **92.31%** |
| 0.74 | 10 | 0 | 3 | 100% | 76.92% |

At 0.70, a CSS-only prompt explicitly forbidding profiling received the GPU
profiling procedure. At 0.72 that false selection is removed, at the cost of
one real small-PR review. Explicit invocation is the recovery path. Real
assignments alone at 0.72 have 9 TP, 0 FP and 1 FN (90% recall); the constructed
cases have 3 TP, 0 FP and 0 FN. Ordinary native-chat and executed workflow-state
traffic was not available in the retained calibration set; those surfaces
have deterministic wiring tests, not measured traffic accuracy. The numerical
matrix is pinned in `knowledgeSkillsSelection.test.ts` and
`fixtures/skillCalibration.json`, without copying private prompt text into
source fixtures. The full labels, vectors and scoring script are not part of
the repository.

## Limits and files

These are product budgets, not thresholds inferred from observed traffic.
The body ceiling is three times the current claim ceiling and about 3,000
English tokens; two full bodies plus headers fit the selected-section budget.
A read-one answer fits below the bridge's 40,000-character transport bound.

| Field | Limit |
|---|---:|
| Body | 12,000 characters |
| Name / summary / applicability | 64 / 160 / 240 characters |
| Keywords | 12, each at most 64 characters |
| Evidence / update reason | 2,000 / 1,000 characters |
| Files | 16 |
| Individual file / all files | 32 KiB / 128 KiB of UTF-8 text |
| Relative file path | 240 characters |

Files preserve case, whitespace and empty content. Binary controls, invalid
Unicode, absolute paths, `..` or `.` components, backslashes, duplicate names
(including case variants), and file/directory prefix collisions are refused
before writing. Files are checksummed and checked against their current
parent's scope before materialization.

An applied skill's files go under the run directory:

```text
<working directory>/.synagent/skills/run-<unique suffix>/<skill version id>/
  scripts/check.py
  templates/...
```

Without an explicit working directory, the platform's user-local Syndatis
directory is the base. The directory is stable for that context and version;
different skill/version ids cannot collide. New directories have mode 0700,
files 0600. A script is run through its interpreter when the agent chooses to
run it and has permission. The platform never executes it. Existing symlink
components and changed materialized files are refused, not overwritten.
An unwritable or invalid destination makes automatic application skip that
skill; explicit use reports the error.

Updating or retiring a skill supersedes its file entries; stale files cannot
be materialized. On the next context refresh, removed/retired/superseded
versions' materialized directories are removed. Session shutdown, persona
completion and workflow completion remove their owned run directories.
The scratch directories can survive a crash; the owner can remove abandoned
`run-*` directories once no session is using them. No automatic broad cleanup
or deletion of project logs is introduced. Text already sent to a running
model cannot be recalled, and already-written local files are removed at
refresh/shutdown, not instantaneously when a remote writer retires a skill.

## Storage and migration

No schema migration or new Grizabella object property is needed. `skill` and
`skill-file` are values of the existing `KnowledgeEntryV2.type` TEXT property.
The root entry stores the body as content and a versioned manifest in an
existing tag (`skill-v1:` plus hex-encoded UTF-8 JSON, preserving case through
the base's lower-case/comma-separated tag normalization). Each file is a
sibling entry with JSON-wrapped text content and the identical scope. The
manifest references immutable file ids, paths and SHA-256 hashes. File
entries use a nonsemantic search sentinel, so source files do not dominate
embedding search.

Updates stage a fresh file set, then use ordinary KB supersession for the
parent. Historical versions remain readable as history but `skill_read` and
`skill_use` require an active version. Same-name writes are serialized within
one process. A failure before parent publication removes staged files;
Grizabella's multi-entry writes are not an atomic transaction, so a crash or
failure during supersession can require owner inspection. Scope deletion
purges all versions and sibling files through the existing entry purge.

An older build can still read these entries but has no skill tools and does
not know to exclude the new type values from claim browsing. Rollback needs
to account for that behavior; do not describe downgrade as full semantic
compatibility. There is no separate directory store to migrate or back up.

## Repository skills

A repository can carry skills of its own, in the folders Claude Code and Codex
read them from: `.claude/skills/<name>/SKILL.md`, `.agents/skills/<name>/SKILL.md`
and `.codex/skills/<name>/SKILL.md`, in the checkout's root and every folder
down to the session's working directory (the home directory is never one of
them). Code: `packages/core/src/services/repo-skills/`.

**Nothing from a repository is offered until the user approves it.** Each
skill folder is scanned first (`scan.ts`): every text file, line by line, for
a download piped into a shell, decoded text that is run, recursive deletes of
a root, home or parent directory, disk wipes, remote shells, credential and
key files, data sent out (`env | curl`, uploads of `.env` or keys, webhook
and paste services), instructions to drop the model's other instructions or
to keep something from the user, invisible or text-reversing Unicode, login
or sudo changes (high); `sudo`, shell-startup and cron changes, destructive
git, bare IP addresses, HTML comments in Markdown, long encoded blobs, binary
files and links (medium); network use, package installs and run-time code
(low, counted only). It is pattern matching and says so: a clean scan is not
a proof of safety.

**A chat the user started asks before its turn** when the repository has a
skill with no decision at its current contents: the question lists each
skill, its `SKILL.md`, its description and the medium and high findings with
file and line, and offers *Don't load* (first, so anything that answers a
question automatically loads nothing), *Load the N without warnings*,
*Load all* and *Not now* (nothing recorded; asked again in the next chat).
A goal reminder does not ask. Stop withdraws the question and records
nothing. A coding-agent session (Claude Code, Codex, Antigravity, Mistral
Agents) the user started asks the same way; one an agent started never asks.

Decisions are stored in `~/.synagent/repo-skills.json`
(`SYNDATIS_REPO_SKILLS_FILE` overrides it), keyed by the skill folder's real
path and bound to a SHA-256 of every path and byte in the folder: a skill
whose files change is asked about again and is not offered meanwhile. To
change your mind about a skill, delete its entry from that file.

**What an approved skill does.** It is listed in the skill catalogue under
"Repository skills" with its `SKILL.md` path, for chats, personas, workflow
states and coding sessions alike. It is applied (its body in the prompt, as
a knowledge-base skill is) on `/skill <name>`, `/<name>`, or `skill_use`
with its name or id; naming it in passing does not apply it, since repository
skill names are often plain words. `skill_list` and `skill_read` include
approved repository skills. None of this needs the knowledge base: the
skills are files. Files are not copied anywhere; paths in a skill are
relative to its own folder, and the platform never runs them. A workflow
with no working directory of its own sees none.

**The CLIs' own loading is held to the same decisions.** Claude Code lists
`.claude/skills` by itself on runs that load the project's settings
(workspace-write): a `PreToolUse` hook on `Skill` refuses an unapproved one,
telling the model why. Codex lists `.agents/skills` by itself: each
unapproved one is switched off with `-c skills.config=[{path=…,enabled=false}]`,
which keeps the user's own `[[skills.config]]` entries from
`~/.codex/config.toml` (checked on codex-cli 0.169 with `skills/list`). The
shared catalogue leaves out the folder each CLI lists itself.
`SYNDATIS_REPO_SKILLS_DISABLED=1` switches repository skills off.

**To verify a skill from a Codex or Claude Code delegate**, call
`syndatis_knowledge.skill_list` with `{"query":"deslopify"}` (or the project
skill's name). The response lists shared matches under `skills` and approved
work-folder matches under `repositorySkills`. Pass the returned `id` to
`skill_read` to inspect the body or `skill_use` to apply it. Both tools also
accept a name such as `deslopify` or `/deslopify`. For shared skills with the
same name, the task takes precedence over the project, then the global scope.
Use the listed ID to choose a specific match. This lookup also
works for approved skills in the CLI's own skill folders. A changed project
skill needs approval again. Claude Code's `Agent` children receive both
catalogues at startup.

## Configuration and verification

In `~/.synagent/plugins/knowledge-base.json`:

```json
{ "skillsEnabled": false }
```

The default is true. `SYNDATIS_KB_SKILLS_ENABLED=0` disables it; `=1` overrides
a false plugin setting. Disabling the entire knowledge base also disables
shared skills. Coding agents can still list, read and use approved repository
skills from the work folder. Configuration is loaded through
the existing plugin configuration path and takes effect on server restart.
