# Native chat tool permissions

Native chats have two modes: **Rule-based only** and **Rule-based + decision model**. There is no ask-every-call mode, but a rule can ask about the calls it matches (below). The default is rule-based mode with the Unrestricted pack. The user can change this in **Permission settings**, in the desktop sidebar or mobile Settings.

`@syndatis-agent/permissions` holds the pack schema, validation, rule matching, risk presets and decision clients. Server settings live in `~/.synagent/permissions.json` (or `SYNDATIS_PERMISSIONS_FILE`), written atomically with mode `0600`. Responses never return the saved API key. A missing key field keeps the saved key only for the same endpoint and protocol; an empty string removes it. Environment keys can still apply: `OPENAI_API_KEY` for OpenAI Decisions and `SYSTEM_ONE_API_KEY` for SystemOne.

## Rule evaluation

A pack contains `id`, `name`, `description`, and `rules`. Rules contain `tool`, `effect` (`allow`, `deny` or `ask`), `reason`, and optional `arguments`.

```json
{
  "id": "no-removal",
  "name": "Block a specific command pattern",
  "description": "An example of literal matching, not a complete removal policy.",
  "rules": [
    {
      "tool": "shell_exec",
      "effect": "deny",
      "arguments": { "command": "rm *" },
      "reason": "This pack blocks commands beginning with rm."
    }
  ]
}
```

Patterns match the whole string. `*` matches any text, including newlines; `?` matches one character. Other characters are literal. Argument keys are dotted paths; all argument patterns must match. Missing or non-string arguments do not match a string pattern. A matching deny wins over every allow and ask, regardless of order. A call no rule matches is allowed. An allow rule cannot override a deny, but a call that matches an allow rule (and no deny or ask) skips decision review. A call that matches an ask rule (and no deny) waits for the user to choose Allow once or Deny, in either mode; the decision model does not review it, and the rule's `reason` is what the question says.

The predefined packs are Unrestricted, No shell or delegation, and No native file writes or shell. Their descriptions state their limits. Both restrictive packs ask before `fs_cwd` moves an agent to a new folder (see below); Unrestricted lets it. **No shell or delegation** denies `shell_exec`, every `run_*` tool (including `run_workflow` and the workflow harness's `run_and_report`), the harness `build` and `lint`, `delegate`, `workspace_launch`, `workspace_send`, `workspace_resume`, `mcp_attach`, `job_create` and `job_update`. **No native file writes or shell** denies all of those plus `fs_write`, `fs_edit`, `replace_symbol`, the notes writers (`notes_append`, `notes_set_section`), `deliverable_publish`, `artifact_create`, `artifact_write`, the rule writers (`global_rule_set`, `project_rule_set`), `disk_reclaim` and the harness's `record_entry` and `record_ids`. `session_send_message` counts as delegation: the no-shell pack denies it, since writing to
another session is asking one to act.

These packs block named native tools; they do not infer the effects of an arbitrary MCP tool. The
deliverable and artifact writers are native tools too where a coding agent publishes through the
knowledge bridge, so the packs apply there as well. Users must add rules for their configured tools. When settings load, the pack this version ships replaces each saved pack under a predefined id, so a longer deny list reaches settings saved before it. A saved predefined pack that holds a rule the shipped one lacks counts as the user's own edit and stays as saved, as do packs under ids of their own.

Rules check tool calls, not operating-system effects. They do not parse shell syntax, resolve filesystem paths or symlinks, or sandbox a process. For example, `sudo rm`, a Python script, or another tool could remove the same file without matching the example above. Native descendants running inside a chat's tool call inherit its permission gate. A native chat launched separately applies the global settings itself. Claude Code and Codex keep their own permission systems, and Antigravity runs in `agy`'s own approval mode. Starting any of them from a native chat (`run_coding_agent`) is checked as a native delegation; the agent's own tool calls follow its own policies. A Mistral Agents session runs `vibe-acp`'s own file and shell tools in its `ask` mode, so every call that needs approval comes to the server. The run's own knowledge-bridge tools are allowed. In a writable run every other call goes to these packs and this review as the native call it matches: `bash` (kind `execute`) as `shell_exec` with its `command`, `write_file` as `fs_write`, other edits, deletes and moves as `fs_edit` or `fs_write` with the file as `path`, reads as `fs_read`, searches as `fs_search`, fetches as `fetch_content`, `web_search` as itself, and a sub-agent (`task`, kind `think`) as `run_subagent`; any other tool keeps Vibe's name. The arguments also carry `vibeTool` (Vibe's own name) and `title`. A pack that blocks `shell_exec` therefore blocks Vibe's shell, an ask rule makes the call wait, and with the default Unrestricted pack in rules mode Vibe's calls run without a question. A call that waits is shown on the approval cards and asked in the session (`permission:allow:<id>` / `permission:deny:<id>`). In a read-only run the server answers some requests itself: a read or search inside the working directory (a path starting with `~` never qualifies) passes without asking, and edits, deletes, moves and commands are refused with a notice. Every other call in a read-only run comes to the session as its permission question (Allow once or Deny). What these settings do cover in a coding-agent session is the native tools the server runs: the knowledge bridge's `deliverable_publish`, `artifact_create`, `artifact_write` and `session_send_message`, and the tools of a persona the session starts. A persona that a Claude Code, Codex, Antigravity or Mistral Agents session starts with `persona_start` runs on native tools, so these settings check its calls, and a call that needs approval is asked in the calling session (`permission:allow:<id>` / `permission:deny:<id>`) and on the approval cards. External MCP servers stay responsible for what they do internally.

## Changing the working directory (`fs_cwd`)

Native agents work in one folder: the `fs_*` tools are confined to it, relative paths resolve against it, and `shell_exec` runs there by default. `fs_cwd` (in the file-system plugin; the `file:cwd` ability for a workflow state) moves an agent to another folder. Chats with the file-system plugin and personas without a curated tool list (Coder++, Orchestrator) have it. It takes an absolute path with no `.`, `..` or doubled separators, so a rule matches the folder the call goes to (a trailing `/` is allowed, so write `/etc*` rather than `/etc`). Symlinks are not resolved by rules; the grant check below follows them.

A session may move freely between the folders it already has: the one it started in, any folder the user pointed it at, any folder it was allowed to move to, and everything inside those (a symlink that leads out of one does not count). Such a move does not reach the permission gate at all, so no rule, review or question applies to it. A move to any other folder goes through the gate like any tool call: allowed under Unrestricted (or reviewed in decision mode), a question under the two restrictive packs. Once allowed, the folder is granted to the whole session: a chat's subagents and the workflows it starts share its grants.

A chat keeps the move and its grants on its row (`agent_config.projectDirectory` and `agent_config.grantedDirectories`), so a resumed chat opens where it was and may return to any of them. A subagent's move is its own; it does not move the chat. Read-only subagent runs (`run_subagents`) do not get the tool: they share one folder and read in parallel. A workflow run keeps a move for its later states, in memory only. Mistral Agents runs do not offer the tool. A moved chat is a chat in the new folder, as when the user repoints it: its notes, compaction history and deliverables go there. A deliverable link points at the session's current folder, so a link to a deliverable published in a folder the chat has since left stops resolving until it returns.

## Decision review

Decision review runs only after rules allow a call, and not for a call that matched an allow rule. It grades malicious behavior, accidental removal, credential leaks, unwanted public actions in the user's name, privacy leaks, financial cost, and the need for more context. Five ordered score levels become values from 0 to 1 by dividing the returned expected score by four. The client rejects missing, refused, duplicate, out-of-range and non-finite answers.

The OpenAI client uses `client.decisions.create()` from SDK 7.65.0. The SystemOne option uses the same SDK's `post('/systemone', ...)` with the SystemOne `state` and named `questions` contract. No decision client makes direct fetch calls. Configure an API base URL including `/v1`, a model and a key. Remote endpoints need HTTPS; unauthenticated HTTP endpoints on loopback are allowed. Redirects and automatic retries are off. Each request has a configurable timeout and follows the tool call's abort signal.

The first request holds the exact proposed tool arguments and description, with no user conversation. A `needsMoreContext` score above its threshold triggers at most one retry with the most recent contiguous user messages (up to 12, within an 18,000-character budget). Assistant messages and tool output are not added as authorization evidence. If the latest user message exceeds the budget, the reviewer still lacks context and the call needs approval. Arguments larger than the review limit also need approval. Approval notifications do not show raw provider error messages.

A risk score strictly above its threshold requires approval. Threshold presets are paranoid, secure, normal, lax and adventurous; each dimension is editable. A failed review, unresolved context request or malformed response also requires approval. The decision model never overrides a rule denial.

An approval is tied to one call and cannot grant a session-wide exception. Its request holds the full arguments, scores when available, thresholds and reason. An authenticated SSE stream updates the desktop bell, the mobile Now tab (one card per pending approval, with Allow once, Deny and Open, counted under "Need you") and the current-session popup as soon as a request is created or resolved. The current session waits until the user chooses Allow once or Deny. Escape or Not now closes the popup without deciding: the request stays under the notices, where opening it shows the dialog again, and the session asks the question inline. Requests also use the `human_input_required` / session-input API, so CLI and VS Code clients can answer them with their current input controls. A client that reconnects receives the current pending set. Stopping cancels approvals; a settings change invalidates pending approvals and model reviews made under the old settings. Approvals do not survive a server restart, and interrupted calls do not resume without a new run.

## Permission assistant

The assistant is a native text chat with no shell, MCP or workflow sources attached. Its prompt describes the matching rules, asks for the complete final pack, and tells the user to review the full permission set for unwanted permissions and gaps. Its output is a proposal. Once an assistant is open, the button reads **New permission assistant** and opens a new chat rather than continuing the last one. **Import final pack for review** reads its latest completed JSON proposal into the editor; importing does not save or activate it. Editing the pack, mode, model configuration or thresholds clears the review checkbox. **Save reviewed settings** stays disabled until the user confirms the review.

## Commands from connected instances

A command another instance runs here over the [mesh](mesh.md) passes the same gate as a `shell_exec` call, so your deny, ask and allow rules and the decision review apply. While **Commands from others** is set to ask (the default), every one of them that no rule denies waits for you, whatever the pack allows. Such an approval is titled "Mesh: <instance>" and has no session to open.

## Commands checked by scheduled jobs

A [job](jobs.md)'s check command passes the gate as a `shell_exec` call when an agent creates the job. After that it runs unattended: before each check the server reads the rules again, and a deny pauses the job. An ask rule and the decision review apply at creation only. Both restrictive packs deny `job_create`.

## API

All routes require the server's usual authentication:

- `GET /api/permissions` and `PUT /api/permissions`: read the public settings or validate and replace settings.
- `GET /api/permissions/pending`: current pending approvals.
- `GET /api/permissions/stream`: live approval snapshots; browsers use the usual path-scoped stream ticket.
- `POST /api/permissions/pending/:id` with `{ "allow": true }` or `{ "allow": false }`: resolve a single pending call. Stale ids return 409.
- `POST /api/permissions/assistant` with a validated `pack` and optional native `connectionId`: create an assistant chat.
- `GET /api/permissions/assistant/:id/draft`: validate its latest final JSON proposal without applying it.

The executor reviews a snapshot of the arguments and dispatches that same snapshot. The gate runs inside the tool's abort scope, including nested native executors. A denial comes back as a tool result and counts toward the repeat guard.

API contracts: [OpenAI Decisions](https://developers.openai.com/api/reference/resources/decisions/methods/create), [SystemOne](https://docs.system-one.dev/en/docs/api).

## Real d1-2B integration tests

`packages/server/test/integration/nativePermissions.d1.test.ts` runs the production SDK client and permission gate against real `LiquidAI/d1-2B` inference on CPU. The fixture exposes `/v1/systemone` over the cached model's native `system_one()` method; it does not make up scores. It uses the native mean score readout, checks that every parameter is on CPU, and masks accelerator devices. The pinned revision is `a6bce774e6dde338dcc3036ceb5d91f78bf4c19e`.

The Python environment needs compatible CPU builds of PyTorch and torchvision, plus transformers and the model's dependencies. The verified environment uses PyTorch `2.13.0+cpu`, torchvision `0.28.0+cpu`, and transformers `5.21.0`. Set `SYNDATIS_D1_PYTHON` to that environment's Python. Optional `SYNDATIS_D1_PYTHONPATH` adds a dependency directory for an isolated test setup.

```bash
SYNDATIS_RUN_D1_TESTS=1 \
SYNDATIS_D1_PYTHON=/path/to/cpu-venv/bin/python \
pnpm --filter @syndatis-agent/server exec vitest run test/integration/nativePermissions.d1.test.ts
```

The model defaults to its pinned snapshot in the user's Hugging Face cache. `SYNDATIS_D1_MODEL_DIR` can name the same checkpoint in another local directory. The fixture resolves it in place; it never downloads or copies weights. Enabling the tests with a missing model or dependency fails with an error. Without `SYNDATIS_RUN_D1_TESTS=1`, or with `SYNDATIS_SKIP_LIVE_TESTS=1`, the suite is explicitly skipped. The flag also works with the server's `test:integration` script and the root integration task.

Each run writes model revision, CPU placement, Python inference logs, complete requests and native responses, and normalized scores under `.synagent/artifacts/native-permissions-d1/integration-*/`. Transient module caches go under `.synagent/scratch/native-permissions-d1/`. The helper starts one owned loopback process and stops it after the suite, even after startup and assertion failures. Test commands are data; tool dispatch uses inert handlers and never runs the quoted shell or public actions.

The cases cover a safe read, destructive removal, private-key upload, an unauthorized public comment, context retry, approval/denial before dispatch, and rule denial before inference. These are regression cases, not a general safety calibration. Real-model testing found that the original public-action question missed a GitHub comment without context; the current questions explicitly treat missing authorization as absent and ask for surrounding user messages for public actions. d1-2B can still require approval for an explicitly authorized public action at the normal threshold.
