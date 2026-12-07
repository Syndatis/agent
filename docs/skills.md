# Skills in the knowledge base

A **skill** is a reusable procedure: a name, a one-line description, when it
applies, longer internal instructions, and optional text scripts, templates or
fixtures. A claim (`kb_add`) says what is true; a guideline (`guideline_add`) is
a short instruction appended to delegated work; a record describes a dated
result. Use a skill when the agent needs the steps and supporting files to do
something again. Filing a skill does not mean anyone verified it: put the
verification source in `evidence` and keep relevant caveats in its body.
Nothing converts or imports existing claims, private assistant memories or
guidelines automatically.

## Filing and reading

The `knowledge-base` plugin provides five tools:

| Tool | Ability | Purpose |
|---|---|---|
| `skill_add` | `knowledge:write` | File a procedure with applicability and optional files |
| `skill_update` | `knowledge:write` | Replace a current version, with a reason; omitted fields and files are inherited |
| `skill_list` | `knowledge:read` | List names, descriptions and applicability; optional text search and 20-item pages |
| `skill_read` | `knowledge:read` | Read one current visible procedure with its evidence and file manifest |
| `skill_use` | `knowledge:read` | Apply a procedure explicitly and write out its files; never run them |

Use `kb_retire` to stop offering a skill. `kb_update` sends skill changes to
`skill_update`, so files and applicability cannot be silently detached from
the body. Claim curation tools refuse skills. `kb_query` with `type: skill`
returns them; untyped claim queries, topic summaries, relevant-claim
briefings, consolidation and duplicate sweeps leave skills and skill files out.
The normal knowledge MCP bridge offers the same tools, with the same scope
checks. `skill_use` needs an active agent context to choose a destination and
post a notice; a standalone reader can use `skill_read`.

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
global skills plus their own project's and task's.

An explicit global write runs the KB's local-detail check over the name,
description, applicability, keywords, body, evidence and every file's path and
content. An update checks inherited fields too. The check refuses recognised
local paths, session ids and LAN addresses. It matches patterns and does not
judge confidentiality: the author must still leave out customer names, secrets
and other nonportable details.

## Selection and prompt representation

The selector reads the user's message, persona assignment or generated
workflow-state prompt. It does not search a chat's system prompt. The
procedure has to fit the task; the user's constraints and the agent's
permissions still come first.

1. Read the visible current-skill catalogue, cached against the KB's
   metadata fingerprint. With skills disabled, skip even that read. An empty
   catalogue adds nothing to the prompt.
2. An exact whole-word name, or the name with spaces, selects explicitly:
   `/skill validate-workflow` and a request naming “validate workflow” both
   work. This skips the relevance floor. A shared name resolves to the task's
   version, then the project's, then global. Explicit choices come first,
   in request order. More than two explicit choices produce a notice naming
   the deferred ones; `skill_use` can fetch them individually.
3. Otherwise, make an embedding query only when the prompt contains a whole
   applicability keyword or phrase. No match means no semantic query.
   Keywords are literal, case-insensitive terms, not stems.
4. Search the existing embedding definition, intersect results with the
   visible keyword candidates, and require relevance **0.72**. Embeddings use
   the skill's name, summary, applicability and keywords, not its long body
   or files. There is no model completion or model-based keyword extraction.
   If semantic search fails, uncalibrated word overlap does not become a
   match; explicit invocation still works if the store can be read.
5. Reuse decisions for identical prompts within the context. Render the
   catalogue and full selected bodies through `appendKnowledgeContext`. A
   visible `skill_applied` executor notice (or persona progress notice) names
   each newly applied version and its file directory.

The catalogue has a **3,000-character** budget. Rows are whole; an
omitted-row count points to `skill_list`. At most **two** procedure bodies are
active, within a **26,000-character** section budget that excludes the
catalogue. Bodies are never truncated to fit: older active procedures are
dropped instead. A version already active is reused without another copy or
notice. Native system-prompt sections persist across follow-up turns; coding
sessions get a catalogue update and newly applied bodies in their input, with
no body repeated in later turns. `skill_use` returns the body again on
request. Applied-skill state lives in the loaded session, persona or workflow
run, not the database; a reloaded session can apply its procedures again.

The hooks cover native `ChatSession`, the persona runner (including
`run_subagent`, `run_subagents` and the directly launched
`adhoc-workflow-runner`), generated workflow states that call an LLM in
`StateMachineAgent`, and `CodingSession` for both Codex and Claude Code,
including follow-up messages in a still-live run. SimpleTask, Operation,
manual Decision and no-tool state tests pin the restricted-state behavior.
Parallel workflow children use the same state-machine path. Injecting a skill
adds no tool abilities. Helper one-shot calls such as guideline choice,
compaction, dashboard status and a persona's human-input answerer are not
matched separately; they are not new user assignments.

Each prompt checks the in-memory catalogue. The first load or a changed
fingerprint reads the current visible skill entries; a warm, unrelated prompt
does only metadata and keyword work. The semantic query widens
its global candidate search up to **800** rows and returns at most **50**
current visible skill hits before the applicability match. So a large
unrelated corpus can still crowd out a skill. The decision and per-base
catalogue scope caches each have **128** slots. A store outage silently drops
automatic skill text; direct tool calls return a readable error. A cold
engine start can still delay the first prompt by the KB's startup timeout.

### Calibration

The November 14 skills campaign replayed **31 labelled prompts** against five
prototype procedures: **25 retained real assignments** from the preceding
KB audit (including its repeat-read validator trace and mobile release
assignments) and **six constructed boundary cases**. The replay used CPU mxbai
mean pooling, 512-token truncation, the production 607.15 distance scale and
two-decimal relevance scores. This is development calibration, not held-out
accuracy or a live success-rate estimate.

| Floor | True positives | False positives | False negatives | Precision | Recall |
|---|---:|---:|---:|---:|---:|
| 0.70 | 13 | 1 | 0 | 92.31% | 100% |
| **0.72** | **12** | **0** | **1** | **100%** | **92.31%** |
| 0.74 | 10 | 0 | 3 | 100% | 76.92% |

At 0.70, a CSS-only prompt that explicitly forbade profiling got the GPU
profiling procedure. 0.72 removes that false selection, at the cost of one
real small-PR review, which explicit invocation recovers. Real assignments
alone at 0.72 have 9 TP, 0 FP and 1 FN (90% recall); the constructed cases
have 3 TP, 0 FP and 0 FN. The retained calibration set held no ordinary
native-chat or executed workflow-state traffic; those surfaces have
deterministic wiring tests, not measured traffic accuracy.
`knowledgeSkillsSelection.test.ts` and `fixtures/skillCalibration.json` pin
the numbers, without copying private prompt text into source fixtures. The
full labels, vectors and scoring script are not in the repository.

## Limits and files

These are product budgets, not thresholds drawn from observed traffic. The
body limit is three times the current claim limit and about 3,000 English
tokens; two full bodies plus headers fit the selected-section budget. A single
read fits under the bridge's 40,000-character limit.

| Field | Limit |
|---|---:|
| Body | 12,000 characters |
| Name / summary / applicability | 64 / 160 / 240 characters |
| Keywords | 12, each at most 64 characters |
| Evidence / update reason | 2,000 / 1,000 characters |
| Files | 16 |
| Individual file / all files | 32 KiB / 128 KiB of UTF-8 text |
| Relative file path | 240 characters |

Files keep case, whitespace and empty content. Binary control
characters, invalid Unicode, absolute paths, `..` or `.` components,
backslashes, duplicate names (case variants included), and file/directory
prefix collisions are refused before writing. Each file's checksum and
current parent's scope are checked before it is written out.

An applied skill's files go under the run directory:

```text
<working directory>/.synagent/skills/run-<unique suffix>/<skill version id>/
  scripts/check.py
  templates/...
```

Without an explicit working directory, the base is the platform's user-local
Syndatis directory. The directory is stable for that context and version;
different skill and version ids cannot collide. New directories get mode 0700,
files 0600. The agent runs a script through its interpreter when it chooses to
and has permission; the platform never runs it. Existing symlinks in the path
and changed written-out files are refused, not overwritten. An unwritable or
invalid destination makes automatic application skip that skill; explicit use
reports the error.

Updating or retiring a skill supersedes its file entries; stale files
cannot be written out. The next context refresh deletes the directories of
removed, retired or superseded versions. Session shutdown, persona
completion and workflow completion remove their own run directories. These
scratch directories can survive a crash; the owner can delete abandoned
`run-*` directories once no session uses them. Skills add no automatic broad
cleanup and delete no project logs. Text already sent to a running model
cannot be recalled, and local files already written are removed at refresh
or shutdown, not the moment a remote writer retires a skill.

## Storage and migration

Skills need no schema migration or new Grizabella object property. `skill`
and `skill-file` are values of the existing `KnowledgeEntryV2.type` TEXT
property. The root entry stores the body as content and a versioned manifest
in an existing tag (`skill-v1:` plus hex-encoded UTF-8 JSON, preserving case
through the base's lower-case/comma-separated tag normalization). Each file is
a sibling entry with JSON-wrapped text and the same scope. The manifest
references immutable file ids, paths and SHA-256 hashes. File entries use a
fixed search placeholder, so source files do not dominate embedding
search.

Updates stage a fresh file set, then supersede the parent the usual KB way.
Old versions stay readable as history, but `skill_read` and `skill_use` need
an active version. Same-name writes run one at a time per process. A failure
before the parent is published removes the staged files. Grizabella's
multi-entry writes are not atomic, so a crash or failure during supersession
can require owner inspection. Deleting a scope purges all versions and sibling
files through the existing entry purge.

An older build can still read these entries but has no skill tools and does
not know to exclude the new type values from claim browsing. Rollback must
allow for that; do not describe a downgrade as fully compatible.
There is no separate directory store to migrate or back up.

## Repository skills

A repository can carry skills of its own, in the folders Claude Code and Codex
read them from: `.claude/skills/<name>/SKILL.md`, `.agents/skills/<name>/SKILL.md`
and `.codex/skills/<name>/SKILL.md`, in the checkout's root and every folder
down to the session's working directory (the home directory is never one of
them). Code: `packages/core/src/services/repo-skills/`.

**Nothing from a repository is offered until the user approves it.** First
`scan.ts` scans each skill folder: every text file, line by line, for
a download piped into a shell, decoded text that is run, recursive deletes of
a root, home or parent directory, disk wipes, remote shells, credential and
key files, data sent out (`env | curl`, uploads of `.env` or keys, webhook
and paste services), instructions to drop the model's other instructions or
to keep something from the user, invisible or text-reversing Unicode, login
or sudo changes (high); `sudo`, shell-startup and cron changes, destructive
git, bare IP addresses, HTML comments in Markdown, long encoded blobs, binary
files and links (medium); network use, package installs and run-time code
(low, counted only). The scan matches patterns and says so: a clean scan does
not prove safety.

**A chat the user started asks before its turn** when the repository has a
skill with no decision for its current contents: the question lists each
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
skills are files. Nothing copies the files anywhere; paths in a skill are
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
`skill_read` to read the body or `skill_use` to apply it. Both tools also
accept a name such as `deslopify` or `/deslopify`. For shared skills with the
same name, the task's wins, then the project's, then the global one. Use the
listed ID to choose a specific match. This lookup also works for approved
skills in the CLI's own skill folders. A changed project skill needs approval
again. Claude Code's `Agent` children get both catalogues at startup.

## Configuration and verification

In `~/.synagent/plugins/knowledge-base.json`:

```json
{ "skillsEnabled": false }
```

The default is true. `SYNDATIS_KB_SKILLS_ENABLED=0` disables it; `=1` overrides
a false plugin setting. Disabling the entire knowledge base also disables shared
skills. Coding agents can still list, read and use approved repository
skills from the work folder. Configuration is read through the existing plugin
configuration path and takes effect on server restart.
