# Hardware queue

## Agents within one session

Grants are fair across sessions, but a session id does not tell its agents apart: a chat's persona subagents run under the chat's id, and every state and parallel branch of a workflow run under its execution id. So each native tool call also carries the chain of agents it runs under (`lib/tool-caller.ts`), and the queue uses it:

- An agent that asks for a resource it already holds gets that grant back at once (`reused` in the answer's note), instead of waiting behind itself.
- A subagent whose caller, or a caller further up, holds the resource gets a grant nested in that one (`nestedIn`, no slot of its own). Releasing it leaves the outer grant held; releasing the outer grant drops it.
- An agent that asks for a resource its finished subagent left held takes that grant over.
- Agents that are not in one another's chain, such as two parallel branches of a workflow, still take turns. Release by resource frees only the caller's grants and those its subagents left, never a sibling branch's.

Coding agents reaching the queue through the knowledge bridge carry no chain and keep the session-level behaviour.

Commands from a connected instance ([mesh.md](mesh.md)) wait in the same queue. All of one instance's commands share the session id `mesh:<instance id>`, so they take turns with local sessions as one session would.

# Hardware workload lifetime

`hardware_queue` releases ordinary grants when their session's turn ends. A detached job needs a protected grant so cancellation, session deletion, reservation expiry or shutdown cannot give its hardware to another session before it stops.

On Linux, start a paused systemd user scope before acquiring. Name it `syndatis-hw-<owner>-<unique-name>.scope`, where `owner` is the first 16 hexadecimal characters of SHA256 of the session ID. The scope must be beside the server's service and have both `BindsTo` and `After` set to that service. Keep the queue controller outside the workload scope. Its paused child and all hardware processes belong inside the scope.

Pass the scope's unit name in the acquire call's `scope` argument. Use the same name on every retry and for every resource the workload needs. The server checks the owner, service binding and kernel cgroup identity before exposing a grant. Start the child only once every required resource is granted. A failed or timed-out acquire does not authorize hardware work.

Release requests stop the registered scope. If it is still populated, the response has `released: 0` and `releasePending: true`; the queue keeps the slots taken and checks for termination. A failed termination check keeps the grant. An empty cgroup or the removal of its pinned kernel directory allows release. The same check applies to automatic session cleanup and parked reservation expiry. Session deletion does not remove this protection.

At startup, the server scans the user's kernel cgroup tree and pins surviving protected scopes. New acquisitions wait while any of these cgroups remain populated, including scopes that systemd reports as failed. Status lists these in `recoveryWorkloads`. Recovery waits without stopping these scopes because another live server instance may own them. An unreadable cgroup keeps startup grants blocked; a failed scan prevents queue initialization. Start a new workload scope after the queue server is ready.

This registration protects the scope, not processes moved outside it. All workload descendants must stay inside. The service binding stops the scope when systemd stops the server. Platforms without this Linux systemd setup can use ordinary grants for synchronous work, but cannot register protected scopes.
