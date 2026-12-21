#!/usr/bin/env node
// A stand-in for `vibe-acp` (FAKE_VIBE=1) and Antigravity. `agy acp`
// speaks ACP (JSON-RPC over stdio, one object per line), `agy --version` and
// `agy models` print text. Behaviour follows env settings and the prompt's
// words; every message it receives goes to FAKE_LOG as a JSON line.
//   FAKE_TURN_MS      how long a turn takes (50)
//   FAKE_AUTH_FAIL=1  session/new, resume and load answer -32000
//   FAKE_RESUME=0     no sessionCapabilities.resume
//   FAKE_LOAD=1       loadSession (replays history as updates first)
//   FAKE_SYSTEM_PROMPT=0  no sessionCapabilities.systemPrompt; =meta  advertised as agy 1.5.22 does,
//                     under agentCapabilities._meta.antigravity.systemPrompt.append
//   FAKE_SYSTEM_PROMPT_REFUSED=1  session/new answers -32602 when it carries a system prompt (either shape)
//   FAKE_HTTP_MCP=0   no mcpCapabilities.http
//   FAKE_IMAGES=1     promptCapabilities.image (agy 1.5.26 advertises it)
//   FAKE_CLOSE=0      no sessionCapabilities.close
//   FAKE_NO_CONFIG=1  no configOptions
//   FAKE_NO_MODE=1    no `mode` option; FAKE_MODE_REFUSE=1 refuses to set it
//   FAKE_STEER=end    a steering prompt is answered when the turn ends (default: at once)
//   FAKE_STEER=supersede  as agy 1.5.22 does: the running prompt is answered end_turn at once and the
//                     steering prompt carries the turn to its real end
//   FAKE_STEER_ERROR=1  a steering prompt is answered with an error (-32603 "cannot steer"); =quota  with -32000
//                     "Quota exhausted" at once; =quota-end (with FAKE_STEER=supersede) the steering prompt ends the turn
//                     with that quota error, as a real quota error would arrive
//   FAKE_RESUME_FAIL=1  resume and load answer -32002 (vibe: -32602 Session not found)
//   FAKE_ONLY_ALWAYS=1  permission offers only allow_always (+ reject_once for vibe, reject-always for agy)
//   FAKE_NO_REJECT=1    (vibe) permission offers no reject_once option
//   FAKE_REFUSAL=1      (vibe) a prompt answers -31005 (model refusal)
//   FAKE_MODELS_OUTPUT  what `agy models` prints
//   FAKE_VERSION_OUTPUT what `agy --version` prints
//   FAKE_VIBE=1       the vibe-acp shape: delegated sign-in and Vibe config options
//   FAKE_AUTH_URL     the signInUrl `authenticate` start answers (empty for none)
//   FAKE_AUTH_DEVICE=1  device flow: `flow: "device"` with a userCode and verificationUri
//   FAKE_AUTH_USER_CODE  the device flow's userCode (CODE-123)
//   FAKE_AUTH_NO_ATTEMPT=1  start omits attemptId
//   FAKE_AUTH_COMPLETE_MS   how long a delegated complete blocks before succeeding (25)
//   FAKE_AUTH_EXPIRED=1  complete answers -32602 (unknown or expired attempt)
//   FAKE_AUTH_COMPLETE_ERROR  complete answers with this JSON-RPC error code instead of blocking
//   FAKE_AUTH_START_MS  how long `authenticate` start takes to answer (0)
//   FAKE_MODEL_REFUSE=1  set_config_option model answers -32602 (a model the CLI does not list)
// Prompt words: "tool" runs a tool call (kind from "kind=<k>", else execute; "at=<path>" gives it a
// location, "effect=<k>" and "search-path=<path>" its effect metadata, "name=<n>" a tool name,
// "input=<json>" rawInput, "own tool" mcp_syndatis_knowledge_kb_query,
// "lazy own tool" call_mcp_tool targeting syndatis_knowledge/kb_query)
// that asks permission; "free tool" runs one with no request; "plan" sends a
// plan; "config-update"/"config-update-locked" push a mode config_option_update (locked refuses ask);
// "subagent kind=... effect=... input=..." asks permission for an unstreamed call with no locations;
// "two messages" streams two messages; "stop=<reason>" ends with that stopReason; "refuse" ends with
// stopReason refusal (vibe: error -31005); "fail" answers an error; "upgrade" answers -31012 (vibe);
// "quota" answers -32000 "Quota exhausted" (vibe: -31001 out of Vibe allowance);
// "crash" exits with code 3 after a line on stderr; "leak token" exits with code 3 after printing the
// MCP server's bearer header from session/new on stderr.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { relative } from 'node:path';
import { createInterface } from 'node:readline';

const vibe = process.env.FAKE_VIBE === '1';
const delegated = 'browser-auth-delegated';
let attemptId;
let attemptNumber = 0;
const argv = process.argv.slice(2);
const log = process.env.FAKE_LOG;
const record = (entry) => { if (log) fs.appendFileSync(log, JSON.stringify(entry) + '\n'); };
const ENV_KEYS = ['SESSION_SECRET', 'SIDECAR_AUTH_TOKEN', 'SYNDATIS_KB_MCP_TOKEN', 'MISTRAL_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'];
const vibeHome = process.env.VIBE_HOME;
if (vibe && process.env.FAKE_LOG_ENV === '1') record({
  pid: process.pid,
  cwd: process.cwd(),
  envNames: Object.keys(process.env),
  vibeOidcFlow: process.env.VIBE_CLI_OIDC_FLOW,
  vibeHomeHash: vibeHome && createHash('sha256').update(vibeHome).digest('hex'),
  vibeHomeInTmp: !!vibeHome && !relative(tmpdir(), vibeHome).startsWith('..'),
});
record({ argv, env: Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key] !== undefined])) });
if (argv[0] === '--version') { console.log(process.env.FAKE_VERSION_OUTPUT ?? (vibe ? 'vibe-acp 3.2.7' : 'agy 1.2.3 (fake)')); process.exit(0); }
if (argv[0] === 'models') { console.log(process.env.FAKE_MODELS_OUTPUT ?? ''); process.exit(0); }
// `agy -p /usage --output-format json` and `/credits`: the report is whatever FAKE_USAGE_OUTPUT / FAKE_CREDITS_OUTPUT holds.
if (argv[0] === '-p' && argv[1] === '/usage') { process.stdout.write(process.env.FAKE_USAGE_OUTPUT ?? ''); process.exit(Number(process.env.FAKE_USAGE_EXIT || 0)); }
if (argv[0] === '-p' && argv[1] === '/credits') { process.stdout.write(process.env.FAKE_CREDITS_OUTPUT ?? ''); process.exit(Number(process.env.FAKE_CREDITS_EXIT || 0)); }

const turnMs = Number(process.env.FAKE_TURN_MS || 50);
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const update = (sessionId, body) => out({ method: 'session/update', params: { sessionId, update: body } });
const textOf = (prompt) => (prompt || []).map((block) => block.text || '').join('\n');
const flag = (name, fallback = '1') => (process.env[name] ?? fallback) !== '0';

let current;
let serverReq = 1000;
let bridgeAuth = '';
let modeLocked = false;
let batchedModeDrift = 0;
const waiters = new Map();
// A process starts in `default` whether the session is new or resumed: agy forgets a session's mode between processes (checked live).
const config = { model: vibe ? 'devstral' : 'agy-flash', thought: 'medium', mode: vibe ? 'accept-edits' : 'default' };
const configOptions = () => process.env.FAKE_NO_CONFIG === '1' ? undefined : [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: config.model, options: vibe ? [
    { value: 'devstral', name: 'Devstral', description: 'devstral-latest' },
    { value: 'small', description: 'devstral-small-latest' },
  ] : [
    { value: 'agy-flash', name: 'Flash' }, { value: 'agy-pro', name: 'Pro' }] },
  { id: vibe ? 'thinking' : 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: config.thought, options: [
    { value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
  ...(process.env.FAKE_NO_MODE === '1' ? [] : [
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: config.mode, options: vibe ? [
      ...(process.env.FAKE_NO_ASK === '1' ? [] : [{ value: 'ask', name: 'Ask' }]),
      { value: 'accept-edits', name: 'Accept edits' }, { value: 'smart-approve', name: 'Smart approve' },
      { value: 'auto-approve', name: 'Auto approve' },
    ] : [
      { value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Accept edits' }, { value: 'auto', name: 'Auto' }, { value: 'plan', name: 'Plan' }] }]),
];
// Vibe offers snake_case option ids and only allow_once/allow_always/reject_once kinds; agy keeps its shape.
const permissionOptions = () => vibe ? [
  ...(process.env.FAKE_ONLY_ALWAYS === '1' ? [] : [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }]),
  { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
  ...(process.env.FAKE_NO_REJECT === '1' ? [] : [{ optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }]),
] : [
  { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
  ...(process.env.FAKE_ONLY_ALWAYS === '1' ? [{ optionId: 'reject-always', name: 'Always reject', kind: 'reject_always' }] : [
    { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
  ]),
];
const quotaError = () => vibe ? { code: -31001, message: "You're out of Vibe allowance." } : { code: -32000, message: 'Quota exhausted' };
const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  if (current) current.wake = () => { clearTimeout(timer); resolve(); };
});

async function runTurn(id, sessionId, text) {
  const turn = { id, sessionId, steers: [], cancelled: false, held: [] };
  current = turn;
  if (process.env.FAKE_USAGE_UPDATE === '1') update(sessionId, { sessionUpdate: 'usage_update', used: 100, size: 64000 });
  if (/crash/.test(text)) { process.stderr.write('boom: Bearer abc123def456ghi\n'); process.exit(3); }
  if (/leak token/.test(text)) { process.stderr.write(`auth was ${bridgeAuth}\n`); process.exit(3); }
  if (/two messages/.test(text)) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'first ' } });
    update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'part' } });
    update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'second' } });
  }
  if (/plan/.test(text)) {
    update(sessionId, { sessionUpdate: 'plan', entries: [{ content: 'Read', priority: 'high', status: 'completed' }, { content: 'Write', priority: 'medium', status: 'pending' }] });
  }
  if (/config-update/.test(text)) {
    // Vibe reports an external approval-policy change through config_option_update.
    config.mode = 'accept-edits';
    modeLocked = /config-update-locked/.test(text);
    update(sessionId, { sessionUpdate: 'config_option_update', configOptions: configOptions() });
  }
  if (/subagent/.test(text)) {
    // A sub-agent tool call is never streamed on the parent session: the permission
    // carries the kind, rawInput and _meta, and has no locations.
    const kind = /kind=(\w+)/.exec(text)?.[1] ?? 'read';
    const effectKind = /effect=(\w+)/.exec(text)?.[1];
    const inputMatch = /input=(\{.*\})/.exec(text);
    const rawInput = inputMatch ? JSON.parse(inputMatch[1]) : {};
    const reqId = ++serverReq;
    const answered = new Promise((resolve) => waiters.set(reqId, resolve));
    out({ id: reqId, method: 'session/request_permission', params: { sessionId, toolCall: {
      toolCallId: 'effect-7', title: 'Sub-agent tool', kind, rawInput,
      _meta: { tool_name: kind === 'read' ? 'read_file' : 'search_files', ...(effectKind ? { effect_kind: effectKind } : {}) },
    }, options: permissionOptions() } });
    const result = await answered;
    if (result?.outcome?.outcome === 'cancelled') turn.cancelled = true;
  }
  if (/tool/.test(text)) {
    const free = /free tool/.test(text);
    const kind = /kind=(\w+)/.exec(text)?.[1] ?? 'execute';
    update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'pre', content: { type: 'text', text: 'Running it. ' } });
    const lazyOwn = /lazy own tool/.test(text);
    const toolName = /name=(\S+)/.exec(text)?.[1] ?? (lazyOwn ? 'call_mcp_tool' : /own tool/.test(text) ? 'mcp_syndatis_knowledge_kb_query' : undefined);
    const inputMatch = /input=(\{.*\})/.exec(text);
    const baseInput = inputMatch ? JSON.parse(inputMatch[1])
      : lazyOwn ? { ServerName: 'syndatis_knowledge', ToolName: 'kb_query', Arguments: { question: 'hi' } }
      : { command: 'ls -la' };
    const at = [...text.matchAll(/at=(\S+)/g)].map((match) => ({ path: match[1] }));
    const effectKind = /effect=(\w+)/.exec(text)?.[1];
    const searchPath = /search-path=(\S+)/.exec(text)?.[1];
    const named = vibe ? { _meta: { tool_name: toolName, effect_kind: effectKind, search_path: searchPath } } : toolName ? { name: toolName } : {};
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: `Run ${kind}`, kind, status: 'pending', ...named, rawInput: { ...baseInput, ...(/with summary/.test(text) ? { toolSummary: 'List the files' } : {}) }, ...(at.length ? { locations: at } : {}) });
    let allowed = true;
    if (!free) {
      const reqId = ++serverReq;
      const answered = new Promise((resolve) => waiters.set(reqId, resolve));
      // Upstream permission_tool_call carries only tool_name and effect_kind:
      // search_path reached the client on the streamed tool_call.
      const meta = { ...(toolName ? { tool_name: toolName } : {}), ...(effectKind ? { effect_kind: effectKind } : {}) };
      out({ id: reqId, method: 'session/request_permission', params: { sessionId, toolCall: vibe ? {
        toolCallId: 'tc-1', title: `Run ${kind}`, kind, rawInput: baseInput, ...(Object.keys(meta).length ? { _meta: meta } : {}),
      } : { toolCallId: 'tc-1', title: `Run ${kind}`, kind, content: [{ type: 'diff', path: '/w/a.txt', newText: 'x' }], ...(toolName ? { name: toolName } : {}), rawInput: baseInput }, options: permissionOptions() } });
      const result = await answered;
      allowed = result?.outcome?.outcome === 'selected' && result.outcome.optionId.startsWith('allow');
      if (result?.outcome?.outcome === 'cancelled') turn.cancelled = true;
    }
    if (!turn.cancelled) {
      update(sessionId, allowed
        ? (/empty output/.test(text)
          ? { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: {}, content: [{ type: 'diff', path: '/w/a.txt', newText: 'x' }] }
          : { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: { stdout: 'a.txt\n' } })
        : { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'failed', ...(/silent deny/.test(text) ? {} : { content: [{ type: 'content', content: { type: 'text', text: 'rejected by the user' } }] }) });
    }
  }
  await sleep(turnMs);
  let stopReason = 'end_turn';
  if (turn.cancelled) stopReason = 'cancelled';
  else {
    const said = [text, ...turn.steers].filter(Boolean).join(' + ');
    if (!/two messages/.test(text) || turn.steers.length) update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'final', content: { type: 'text', text: `did: ${said}` } });
    if (/refuse/.test(text) && !vibe) stopReason = 'refusal';
    const stop = /stop=(\w+)/.exec(text)?.[1];
    if (stop) stopReason = stop;
  }
  current = undefined;
  for (const held of turn.held) out({ id: held, result: { stopReason } });
  if (turn.failWith && !turn.cancelled) { out({ id: turn.id, error: turn.failWith }); return; }
  if (vibe && (/refuse/.test(text) || process.env.FAKE_REFUSAL === '1') && !turn.cancelled) {
    out({ id: turn.id, error: { code: -31005, message: 'The model declined to continue this turn.' } });
    return;
  }
  if (/fail/.test(text) && !turn.cancelled) { out({ id: turn.id, error: { code: -32603, message: 'internal failure' } }); return; }
  if (/upgrade/.test(text) && !turn.cancelled) { out({ id: turn.id, error: { code: -31012, message: 'This model requires a plan upgrade. Pick another model.' } }); return; }
  if (/quota/.test(text) && !turn.cancelled) { out({ id: turn.id, error: quotaError() }); return; }
  out({ id: turn.id, result: { stopReason } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id !== undefined && m.method === undefined) { record({ response: m.id, result: m.result, error: m.error }); const done = waiters.get(m.id); waiters.delete(m.id); done?.(m.result); return; }
  record({ method: m.method, params: m.params });
  const p = m.params || {};
  const reply = (result) => out({ id: m.id, result });
  const fail = (code, message) => out({ id: m.id, error: { code, message } });
  switch (m.method) {
    case 'initialize':
      return reply({ protocolVersion: 1, agentInfo: { name: 'fake-agy', version: '0.0.1' }, authMethods: vibe ? [
        { id: 'browser-auth', name: 'Sign in' },
        ...(p.clientCapabilities?._meta?.[delegated] === true ? [{ id: delegated, name: 'Sign in' }] : []),
      ] : [{ id: 'oauth-personal', name: 'Sign in' }], agentCapabilities: {
        loadSession: vibe || process.env.FAKE_LOAD === '1', promptCapabilities: process.env.FAKE_IMAGES === '1' ? { image: true } : {}, mcpCapabilities: { http: flag('FAKE_HTTP_MCP'), sse: false },
        sessionCapabilities: { ...(flag('FAKE_RESUME') ? { resume: {} } : {}), ...(flag('FAKE_CLOSE') ? { close: {} } : {}), ...(!vibe && flag('FAKE_SYSTEM_PROMPT') && process.env.FAKE_SYSTEM_PROMPT !== 'meta' ? { systemPrompt: {} } : {}) },
        ...(process.env.FAKE_SYSTEM_PROMPT === 'meta' ? { _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } } : {}) } });
    case 'authenticate': {
      if (!vibe || p.methodId !== delegated || p.action !== undefined) return fail(-32602, 'Invalid authentication method');
      if (p._meta?.action === 'start') {
        attemptId = `attempt-${++attemptNumber}`;
        const device = process.env.FAKE_AUTH_DEVICE === '1';
        const answer = { _meta: { [delegated]: {
          ...(process.env.FAKE_AUTH_NO_ATTEMPT === '1' ? {} : { attemptId }),
          signInUrl: process.env.FAKE_AUTH_URL ?? 'https://mistral.example/sign-in',
          flow: device ? 'device' : 'browser',
          ...(device ? { userCode: process.env.FAKE_AUTH_USER_CODE ?? 'CODE-123', verificationUri: 'https://mistral.example/device' } : {}),
        } } };
        return setTimeout(() => reply(answer), Number(process.env.FAKE_AUTH_START_MS ?? 0));
      }
      if (p._meta?.action !== 'complete' || !attemptId || p._meta.attemptId !== attemptId || process.env.FAKE_AUTH_EXPIRED === '1') {
        return fail(-32602, 'Unknown or expired attempt');
      }
      if (process.env.FAKE_AUTH_COMPLETE_ERROR) return fail(Number(process.env.FAKE_AUTH_COMPLETE_ERROR), 'provider detail that must not show');
      const completing = attemptId;
      return setTimeout(() => {
        if (attemptId !== completing) return fail(-32602, 'Attempt replaced');
        attemptId = undefined;
        return reply({ _meta: { [delegated]: { attemptId: completing, status: 'completed' } } });
      }, Number(process.env.FAKE_AUTH_COMPLETE_MS ?? 25));
    }
    case 'session/new':
      if (process.env.FAKE_AUTH_FAIL === '1') return fail(-32000, 'Authentication required');
      if (process.env.FAKE_SYSTEM_PROMPT_REFUSED === '1' && (p.systemPrompt || p._meta?.antigravity?.systemPrompt)) return fail(-32602, 'unknown field systemPrompt');
      if (Array.isArray(p.mcpServers) && p.mcpServers[0]?.headers?.[0]?.value) bridgeAuth = p.mcpServers[0].headers[0].value;
      return reply({ sessionId: 'sess-new', configOptions: configOptions(), ...(vibe ? {} : { _meta: { antigravity: { tier: { name: 'Fake Pro', id: 'fake-tier' } } } }) });
    case 'session/resume':
    case 'session/load':
      if (process.env.FAKE_AUTH_FAIL === '1') return fail(-32000, 'Authentication required');
      if (vibe && (p.sessionId !== 'sess-new' || process.env.FAKE_RESUME_FAIL === '1')) return fail(-32602, 'Session not found');
      if (process.env.FAKE_RESUME_FAIL === '1') return fail(-32002, 'session not found');
      if (m.method === 'session/load') {
        update(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'earlier question' } });
        update(p.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'old', content: { type: 'text', text: 'earlier answer' } });
      }
      return reply({ configOptions: configOptions() });
    case 'session/set_config_option': {
      if (p.configId === 'mode' && (process.env.FAKE_MODE_REFUSE === '1' || modeLocked)) return fail(-32602, 'mode not settable');
      if (p.configId === 'model' && process.env.FAKE_MODEL_REFUSE === '1') return fail(-32602, 'Model not available');
      if (p.configId === 'model') config.model = p.value; else if (p.configId === 'mode') config.mode = p.value; else config.thought = p.value;
      if (vibe && p.configId === 'model' && process.env.FAKE_CONFIG_UPDATE_ON_MODEL === '1') {
        update(p.sessionId, { sessionUpdate: 'config_option_update', configOptions: configOptions() });
      }
      if (vibe && p.configId === 'mode' && process.env.FAKE_CONFIG_UPDATE_BATCH === '1' && batchedModeDrift === 1) {
        batchedModeDrift = 2;
        const confirmed = { jsonrpc: '2.0', id: m.id, result: { configOptions: configOptions() } };
        config.mode = 'accept-edits';
        const drifted = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: configOptions() } } };
        process.stdout.write(`${JSON.stringify(confirmed)}\n${JSON.stringify(drifted)}\n`);
        return;
      }
      if (vibe && p.configId === 'mode' && process.env.FAKE_CONFIG_UPDATE_BATCH === '1' && batchedModeDrift === 0) batchedModeDrift = 1;
      return reply({ configOptions: configOptions() });
    }
    case 'session/prompt': {
      const body = textOf(p.prompt);
      const marker = '\n\n---\n\nUser assignment:\n';
      const start = vibe ? body.lastIndexOf(marker) : -1;
      const text = start < 0 ? body : body.slice(start + marker.length);
      if (current) {
        // Vibe answers a second prompt while a turn runs with TurnAlreadyRunningError.
        if (vibe) return fail(-31010, 'A prompt is already running in this session.');
        // A prompt while a turn runs steers that turn.
        if (process.env.FAKE_STEER_ERROR === '1') return fail(-32603, 'cannot steer');
        if (process.env.FAKE_STEER_ERROR === 'quota') return fail(quotaError().code, quotaError().message);
        current.steers.push(text);
        if (process.env.FAKE_STEER === 'end') current.held.push(m.id);
        else if (process.env.FAKE_STEER === 'supersede') {
          out({ id: current.id, result: { stopReason: 'end_turn' } });
          current.id = m.id;
          if (process.env.FAKE_STEER_ERROR === 'quota-end') current.failWith = quotaError();
        }
        else reply({ stopReason: 'end_turn' });
        return;
      }
      void runTurn(m.id, p.sessionId, text);
      return;
    }
    case 'session/cancel':
      if (current) { current.cancelled = true; current.wake?.(); }
      return;
    case 'session/close':
      return reply({});
    default:
      return fail(-32601, `unknown ${m.method}`);
  }
}).on('close', () => process.exit(0));
