# Sessions messaging each other

A session can write to another session — a chat, a workflow run, a coding-agent
run — by id, in its own project or another one. The message arrives the way a
message the user types while a session is busy arrives: queued until it comes
to rest, or steered into the turn it is running. It carries the sender's session
id, the receiving transcript says who wrote it, and the receiver answers with the
same tool.

The tool is `session_send_message({ to, message, mode? })`:

- `to` — the session id, as `session_list` (or `/api/agent-sessions`) names it;
- `message` — the text, sent as written;
- `mode` — `queue` (default: delivered when the session comes to rest) or `steer`
  (into the running turn, read with the next tool result). An idle session starts
  a turn with it either way.

## Who can send from where

| Session kind | How it gets the tool |
| --- | --- |
| Native chat | always, whatever native plugins the chat names (a chat saved before the tool existed gets it when it resumes) |
| Persona run | the `session-messaging` native plugin, when the persona names it (no shipped persona does) |
| Workflow state | `abilities: ["session:message"]` in the state |
| Claude Code, Codex, Antigravity, Mistral Agents | the knowledge MCP bridge, on a run that may write |

A read-only run does not get it: `run_subagents` assignments and read-only coding
agents cannot message anybody. The permission packs still govern every call; see
[native-permissions.md](native-permissions.md).

## The sender is never an argument

The tool has no sender field. The server takes the sender from the session
context of the call: the chat or persona that made it, the coding session behind
the bridge lease, or — for a workflow state, whose tools run under the execution
id — the session that execution belongs to. The id recorded on the message is
therefore always the one the receiver can answer, and nothing a model or a client
sends can name somebody else. The HTTP message route drops `from`,
`fromSessionId` and `hops` from any body it is given, for the same reason.

## Restricted projects

A project can be marked **restricted** (the project panel in the web and desktop
app, or `PATCH /api/projects/:id { "restricted": true }`). A session filed under
one may message only sessions of that same project; anything else is refused:

```
The project "Client" is restricted: its sessions may write only to sessions of
that project, and session sess_… belongs to another one.
```

With no project on the target, the same refusal says `belongs to no project`.

The rule is **sender-side**: a session elsewhere may still write into a
restricted project, and the receiving transcript names it as the sender, so the
message is visible as an outside one. Keeping senders in is the goal; shutting
outsiders out as well would make the project unreachable for the coordinator
chat and for any hand-off the user sets up, so inbound messages are not blocked.

The flag is read on every send, so flipping it takes effect at once. `false`
clears it. A hand-edited `workspace.json` keeps it.

## Loops, duplicates and hops

Two agents that each answer the other can talk for ever. Three things bound it:

- **Hops.** Each message carries how many session-to-session sends it took to
  arrive. Past **four**, the next send is refused (`hop_limit`) and the agent is
  told to report to the user instead. The ledger is kept in memory, per session,
  expires 15 minutes after a session's last session-to-session message, and
  starts over whenever the user (or a reflection chat) writes to that session —
  a human speaking ends the chain. It does not survive a restart, which is safe:
  the count starts again rather than being lost.
- **Duplicates.** The same text already waiting for the receiver from the same
  sender is not queued twice (`duplicate`).
- **The receiver's own refusal.** A session that cannot take messages — a
  non-iterative workflow run, a chat with an open question — answers with its own
  refusal (`refused_by_target`), unchanged.

## What the receiver sees

The transcript shows the message as a user-role bubble marked
`from Session <id>`, in the desktop, the phone and the VS Code webview; the queue
strip shows the same. The model reads it with a note naming the sender and the id
to answer:

```
[A message from another session, id sess_…. It sees your reply only if you send
one with session_send_message to "sess_…"; the user did not write this.]
```

A steered message reaches the model through the same channel as a steer from the
user, worded as coming from that session rather than from the user.

## Refusal codes

`session_send_message` answers `{ ok: false, code, reason }`. The reason is the
text the agent reads, verbatim:

| Code | When |
| --- | --- |
| `self` | The session addressed itself. |
| `not_found` | No such session; nothing is created or resumed by a message. |
| `restricted` | The sender's project is restricted and the target is outside it. |
| `hop_limit` | The message has already travelled four times between sessions. |
| `duplicate` | That text is already waiting for the receiver from this sender. |
| `refused_by_target` | The receiver's own `messageRefusal()`, e.g. a workflow run. |
| `unavailable` | No server registered the service (a standalone CLI run), or the sending session is not one the server knows. |

## Deliberate gaps

- The terminal client does not mark the origin when it prints a transcript; it
  does not mark a reflection nudge either. The JSON it prints carries the field.
- A message is not a queue-cancel command: the receiver can take it back only as
  the user can, from the queue strip, and not once a CLI already holds it.
- Attachments do not travel: a message is text.
