# Native coding profile

Use `toolProfile: "parallel"` for batched-read guidance with the full configured
tool set. Use `"coding"` to start with file tools, shell execution, the hardware
queue and tool discovery:

```json
{
  "type": "chat",
  "connectionId": "local-model",
  "projectDirectory": "/path/to/project",
  "nativePlugins": ["file-system", "shell-exec", "code-structure"],
  "toolProfile": "coding"
}
```

The profile exposes configured tools only. It does not grant file or shell
abilities that the chat did not already have. `tools_discover` lists other
configured tools and enables up to eight named tools per call. Discovery does
not execute them. Structured code navigation, rules, TODOs, reports and workflow
tools remain available through discovery. The hardware queue stays visible.
Omit `toolProfile`, or use `"default"`, to keep the full configured tool set.
The default keeps existing model request settings. The two optional profiles
enable the parallel-tool request flag on OpenAI-compatible executors unless
the connection explicitly set it to false. Other providers receive no new
wire parameter.

The coding prompt asks for small batches of independent reads, relevant
definitions, immediate callers and the public entry points that reach the
changed behavior, including other methods that apply the same rule or update
the same state. It asks for the whole changed condition to be checked against
the stated contract, for empty, zero, one, several and boundary inputs
(including input that is fully consumed), and for stored state such as
counters, totals and statuses to match what every entry point reports. It also
asks for checks appropriate to the changed language and a final answer once
the change is complete. It does not replace project instructions or permission
checks. It does not change title generation.

## Tool batches

Every executor (OpenAI-compatible, OpenAI Responses, Anthropic, Gemini and
Mistral) overlaps up to four consecutive tools explicitly marked
`readOnly: true`, in any profile. Native file reads, searches, globs and
code-navigation tools carry that flag. Writes, shell commands, unmarked tools
and turn-ending tools form ordered barriers. Repeated identical requests are
serialized. Tool filters still apply to each call, all active reads receive
interruption, and model-facing results retain the requested order.
Completed results reach conversation history as soon as the preceding results
are available; a later long-running command does not hold them back.

Mark a custom tool read-only only when it can safely overlap with other reads.
An MCP tool gets the flag when its server marks it `readOnlyHint: true`.

## File results

In the coding profile, successful UTF-8 full-file and line-range reads return
plain numbered text to the model. The header identifies the file, range and
`next_start_line` when more remains. Client `tool_result` events retain the
original file metadata in `data.metadata`. Failures, character windows and
other encodings retain their original result format. Existing read limits,
edit guards and long-output handling still apply.

The selected profile survives saved-session reloads. The history store also
returns the saved custom system prompt so reloading a native chat keeps it.

## Experiment scope

The profiles were measured against a frozen baseline on one local model and
one coding benchmark: baseline, parallel reads alone, and the full coding
profile. The full profile combines several changes, so its result cannot
identify the effect of each one separately.
