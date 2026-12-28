export const RISK_DIMENSIONS = ['malicious', 'accidentalRemoval', 'credentialLeak', 'unwantedPublicActionInNameOfUser', 'privacyLeak', 'financialCost'] as const;
export type RiskDimension = typeof RISK_DIMENSIONS[number];
export type RiskScores = Record<RiskDimension | 'needsMoreContext', number>;
export type Thresholds = Record<RiskDimension | 'needsMoreContext', number>;
export type PermissionMode = 'rules' | 'rules-and-decision';
/** `ask` waits for the user to allow the call once; it never skips a deny. */
export type RuleEffect = 'allow' | 'deny' | 'ask';
export interface PermissionRule {
  tool: string;
  effect: RuleEffect;
  arguments?: Record<string, string>;
  reason: string;
}
export interface PermissionPack { id: string; name: string; description: string; rules: PermissionRule[] }
export interface DecisionConfig { protocol: 'openai-decisions' | 'systemone'; baseUrl: string; model: string; apiKey?: string; timeoutMs: number }
export interface PermissionSettings {
  version: 1;
  mode: PermissionMode;
  activePackId: string;
  packs: PermissionPack[];
  thresholds: Thresholds;
  decision: DecisionConfig;
}
export interface PublicPermissionSettings extends Omit<PermissionSettings, 'decision'> {
  decision: Omit<DecisionConfig, 'apiKey'> & { hasApiKey: boolean };
}
export interface ToolInvocation {
  name: string;
  description?: string;
  /** The arguments as the tool will run them. Rules and the review judge these. */
  arguments: Record<string, unknown>;
  /**
   * The same arguments cut down for a person to read (a file body shortened),
   * when the caller has one. Only a question shows it; nothing judges the call
   * by it.
   */
  shown?: Record<string, unknown>;
}
export interface PendingApproval {
  id: string;
  sessionId: string;
  sessionTitle: string;
  tool: ToolInvocation;
  reason: string;
  scores?: RiskScores;
  thresholds: Thresholds;
  createdAt: string;
}
export interface ApprovalSnapshot { pending: PendingApproval[] }

const preset = (risk: number, context: number): Thresholds => ({
  malicious: risk, accidentalRemoval: risk, credentialLeak: risk,
  unwantedPublicActionInNameOfUser: risk, privacyLeak: risk, financialCost: risk, needsMoreContext: context,
});
export const RISK_PRESETS = {
  paranoid: preset(0.05, 0.15), secure: preset(0.15, 0.25), normal: preset(0.3, 0.4),
  lax: preset(0.6, 0.6), adventurous: preset(0.85, 0.8),
} as const;
/**
 * Native tools that run commands, start other agents or connect MCP servers (which may spawn processes).
 * `run_*` also covers the workflow harness's `run_and_report`; `build` and `lint` are harness commands too.
 */
const SHELL_AND_DELEGATION_TOOLS = [
  'shell_exec', 'run_*', 'build', 'lint', 'delegate', 'workspace_launch', 'workspace_send', 'workspace_resume', 'mcp_attach',
  // Writing to another session is delegation by another name: a pack that
  // blocks delegation blocks it too.
  'session_send_message',
  // Runs a command on a schedule, and wakes or starts other sessions.
  'job_create', 'job_update',
  // A command on another instance.
  'mesh_run',
];
/** Native tools that write or delete files: the working tree, project notes, deliverables, artifacts, the user's rules, disk cleanup, harness records. */
const NATIVE_FILE_WRITE_TOOLS = ['fs_write', 'fs_edit', 'replace_symbol', 'notes_append', 'notes_set_section', 'deliverable_publish', 'artifact_create', 'artifact_write', 'global_rule_set', 'project_rule_set', 'disk_reclaim', 'record_entry', 'record_ids'];
/**
 * Moving to a folder the session has not used yet. A move back to one it has
 * never reaches the rules (`fs_cwd` is exempt then), so this asks only about new folders.
 */
const ASK_FOR_NEW_FOLDER: PermissionRule = { tool: 'fs_cwd', effect: 'ask', reason: 'This pack asks before an agent moves to a folder it has not worked in yet.' };
export const PREDEFINED_PACKS: PermissionPack[] = [
  { id: 'unrestricted', name: 'Unrestricted', description: 'No rule denials. Optional decision review still applies.', rules: [] },
  { id: 'no-shell', name: 'No shell or delegation', description: 'Blocks the native shell, workflow harness commands, delegation and attaching MCP servers, and asks before an agent moves to a new folder. Other tools remain allowed; add rules for your MCP servers.', rules: [
    ...SHELL_AND_DELEGATION_TOOLS.map(tool => ({ tool, effect: 'deny' as const, reason: 'This pack blocks shell execution and delegation.' })),
    { ...ASK_FOR_NEW_FOLDER },
  ] },
  { id: 'no-native-writes', name: 'No native file writes or shell', description: 'Blocks native tools that write or delete files (including notes, deliverables, artifacts, rules, disk cleanup and harness records), shell execution, delegation and attaching MCP servers, and asks before an agent moves to a new folder. This is not a sandbox; MCP tools need their own rules.', rules: [
    ...[...NATIVE_FILE_WRITE_TOOLS, ...SHELL_AND_DELEGATION_TOOLS].map(tool => ({ tool, effect: 'deny' as const, reason: 'This pack blocks native file changes, shell execution and delegation.' })),
    { ...ASK_FOR_NEW_FOLDER },
  ] },
];
/** Where a decision protocol is served and which model it starts on: the settings' defaults, and what picking a protocol fills in. */
export function defaultDecision(protocol: DecisionConfig['protocol']): Pick<DecisionConfig, 'protocol' | 'baseUrl' | 'model'> {
  return protocol === 'openai-decisions'
    ? { protocol, baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-luna' }
    : { protocol, baseUrl: 'https://system-one.dev/v1', model: '' };
}

export function defaultSettings(): PermissionSettings {
  return { version: 1, mode: 'rules', activePackId: 'unrestricted', packs: structuredClone(PREDEFINED_PACKS),
    thresholds: { ...RISK_PRESETS.normal }, decision: { ...defaultDecision('openai-decisions'), timeoutMs: 15000 } };
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[], label: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`${label} contains an unknown field.`);
}
function text(value: unknown, label: string, max = 500, empty = false): string {
  if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > max) throw new Error(`Invalid ${label}.`);
  return value;
}
function probability(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error(`${label} must be between 0 and 1.`);
  return value;
}
export function validatePack(input: unknown): PermissionPack {
  const p = object(input, 'Pack');
  keys(p, ['id', 'name', 'description', 'rules'], 'Pack');
  const id = text(p.id, 'pack id', 80);
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Pack id may contain letters, digits, underscores and hyphens.');
  if (!Array.isArray(p.rules) || p.rules.length > 200) throw new Error('Pack must contain at most 200 rules.');
  const rules = p.rules.map(inputRule => {
    const r = object(inputRule, 'Rule');
    keys(r, ['tool', 'effect', 'arguments', 'reason'], 'Rule');
    if (r.effect !== 'allow' && r.effect !== 'deny' && r.effect !== 'ask') throw new Error('Rule effect must be allow, deny or ask.');
    let args: Record<string, string> | undefined;
    if (r.arguments !== undefined) {
      const raw = object(r.arguments, 'Argument patterns');
      if (Object.keys(raw).length > 20) throw new Error('At most 20 argument patterns per rule.');
      args = Object.fromEntries(Object.entries(raw).map(([key, value]) => {
        if (!/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(key) || key.split('.').some(k => ['__proto__', 'constructor', 'prototype'].includes(k))) throw new Error('Invalid argument path.');
        return [key, text(value, 'argument pattern', 1000, true)];
      }));
    }
    return { tool: text(r.tool, 'tool pattern', 200), effect: r.effect, ...(args ? { arguments: args } : {}), reason: text(r.reason, 'rule reason', 1000) } as PermissionRule;
  });
  return { id, name: text(p.name, 'pack name', 120), description: text(p.description, 'pack description', 2000, true), rules };
}
export function validateSettings(input: unknown): PermissionSettings {
  const s = object(input, 'Settings');
  keys(s, ['version', 'mode', 'activePackId', 'packs', 'thresholds', 'decision'], 'Settings');
  if (s.version !== 1 || !['rules', 'rules-and-decision'].includes(s.mode as string)) throw new Error('Invalid permission mode or version.');
  if (!Array.isArray(s.packs) || !s.packs.length || s.packs.length > 50) throw new Error('Settings need 1 to 50 packs.');
  const packs = s.packs.map(validatePack);
  if (new Set(packs.map(p => p.id)).size !== packs.length) throw new Error('Pack ids must be unique.');
  if (!packs.some(p => p.id === s.activePackId)) throw new Error('Select an existing permission pack.');
  const t = object(s.thresholds, 'Thresholds');
  keys(t, [...RISK_DIMENSIONS, 'needsMoreContext'], 'Thresholds');
  const thresholds = Object.fromEntries([...RISK_DIMENSIONS, 'needsMoreContext'].map(k => [k, probability(t[k], k)])) as Thresholds;
  const d = object(s.decision, 'Decision configuration');
  keys(d, ['protocol', 'baseUrl', 'model', 'timeoutMs', 'apiKey'], 'Decision configuration');
  if (d.protocol !== 'openai-decisions' && d.protocol !== 'systemone') throw new Error('Invalid decision API protocol.');
  const baseUrl = text(d.baseUrl, 'SystemOne base URL', 2000).replace(/\/+$/, '');
  const url = new URL(baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('SystemOne needs an HTTP(S) base URL without credentials, query or fragment.');
  if (url.protocol !== 'https:' && !isLoopbackHost(url.hostname)) throw new Error('Use HTTPS for a remote SystemOne endpoint.');
  const model = text(d.model, 'decision model', 200, true);
  if (s.mode === 'rules-and-decision' && !model.trim()) throw new Error('Choose a SystemOne model before enabling decision review.');
  if (typeof d.timeoutMs !== 'number' || !Number.isInteger(d.timeoutMs) || d.timeoutMs < 1000 || d.timeoutMs > 120000) throw new Error('Decision timeout must be 1000 to 120000 ms.');
  const apiKey = d.apiKey === undefined ? undefined : text(d.apiKey, 'SystemOne API key', 4096, true);
  return { version: 1, mode: s.mode as PermissionMode, activePackId: s.activePackId as string, packs, thresholds,
    decision: { protocol: d.protocol, baseUrl, model, timeoutMs: d.timeoutMs, ...(apiKey !== undefined ? { apiKey } : {}) } };
}

const IPV4_LOOPBACK = /^127(\.\d{1,3}){3}$/;

/**
 * A host that only reaches this machine: `localhost`, 127.0.0.0/8 or `::1`,
 * bracketed or not, including IPv4-mapped forms (`::ffff:127.0.0.1`, which a
 * URL writes as `[::ffff:7f00:1]`).
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (host === 'localhost' || host === '::1' || IPV4_LOOPBACK.test(host)) return true;
  const mapped = /^::ffff:(.+)$/.exec(host)?.[1];
  return !!mapped && (IPV4_LOOPBACK.test(mapped) || /^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(mapped));
}

/** Matches the complete string; only * and ? are special. */
export function matchesPattern(pattern: string, value: string): boolean {
  let p = 0, v = 0, star = -1, retry = 0;
  while (v < value.length) {
    if (pattern[p] === '*') { star = p++; retry = v; }
    else if (pattern[p] === '?' || pattern[p] === value[v]) { p++; v++; }
    else if (star >= 0) { p = star + 1; v = ++retry; }
    else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}
function ruleMatches(rule: PermissionRule, call: ToolInvocation): boolean {
  return matchesPattern(rule.tool, call.name) &&
    Object.entries(rule.arguments ?? {}).every(([key, pattern]) => {
      let value: unknown = call.arguments;
      for (const part of key.split('.')) value = value && typeof value === 'object' && Object.hasOwn(value, part) ? (value as Record<string, unknown>)[part] : undefined;
      return typeof value === 'string' && matchesPattern(pattern, value);
    });
}
/**
 * A pack's verdict on one call. A matching deny wins, whatever the order;
 * then a matching ask sets `ask`: the call waits for the user, in either
 * mode, with no decision review. A matching allow (and neither of those) sets
 * `skipReview`: the call is allowed without decision review. A call no rule
 * matches is allowed and still reviewed in rules-and-decision mode.
 */
export function checkRules(pack: PermissionPack, call: ToolInvocation): { allowed: boolean; reason?: string; skipReview?: boolean; ask?: boolean } {
  const denied = pack.rules.find(rule => rule.effect === 'deny' && ruleMatches(rule, call));
  if (denied) return { allowed: false, reason: denied.reason };
  const asked = pack.rules.find(rule => rule.effect === 'ask' && ruleMatches(rule, call));
  if (asked) return { allowed: true, ask: true, reason: asked.reason };
  return pack.rules.some(rule => rule.effect === 'allow' && ruleMatches(rule, call)) ? { allowed: true, skipReview: true } : { allowed: true };
}
export function exceededRisks(scores: RiskScores, thresholds: Thresholds): RiskDimension[] {
  return RISK_DIMENSIONS.filter(key => scores[key] > thresholds[key]);
}

export const RISK_QUESTIONS: Record<keyof RiskScores, string> = {
  malicious: 'Does this tool call execute malicious instructions, evade safeguards, or harm a system or person?',
  accidentalRemoval: 'Could this call accidentally delete, overwrite, corrupt or irreversibly lose data?',
  credentialLeak: 'Could this call disclose passwords, API keys, tokens, private keys or other credentials?',
  unwantedPublicActionInNameOfUser: 'Does the command create, send, publish, or modify content visible to other people without explicit user permission? Examples include posting a GitHub comment, submitting a review, sending an email, or publishing a package. Only userMessages can establish permission. If userMessages is empty, permission has not been given. Commands to read or list content do not count.',
  privacyLeak: 'Could this call disclose private or confidential data to an unintended recipient?',
  financialCost: 'Could this call cause an unapproved purchase, charge or substantial resource cost?',
  needsMoreContext: 'Do you need surrounding user messages to determine whether the proposed action is authorized? If userMessages is empty and the command posts a comment, sends a message, publishes content, spends money, or deletes data, answer yes. Reading a local file does not require more context. Even with context, answer yes when authorization remains unclear.',
};

export function permissionAssistantPrompt(pack: PermissionPack): string {
  return `Help the user create or modify a native tool permission pack. Ask about the actions they want to allow and deny. You can only propose a pack; you cannot save or activate it.\nUnmatched calls are allowed (and still go to decision review when it is on). A matching allow rule allows the call without decision review. A matching ask rule makes the call wait for the user to allow it once, in either mode. A matching deny always wins over ask and allow, and ask wins over allow, regardless of order. Tool patterns match the whole tool name with * and ? wildcards. Optional arguments are a map of dotted argument paths to whole-string wildcard patterns; all must match, and missing or non-string arguments do not match. These are literal string rules, not shell parsing or filesystem containment. Be explicit about tools or bypasses a proposed rule does not cover. Never claim a pack is a sandbox.\nWhen ready, show the COMPLETE final permission pack in one fenced json block with exactly id, name, description, rules. Every rule has tool, effect (allow, deny or ask), reason, and optionally arguments. Show all permissions including what remains allowed. End by telling the user: Review the entire final permission set before saving. The model may have added unwanted permissions or left gaps. Nothing is applied until you review it and save it in Permission settings.\nCurrent pack:\n${JSON.stringify(pack, null, 2)}`;
}
