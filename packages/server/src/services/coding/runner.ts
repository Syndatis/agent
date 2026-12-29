import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

import { query, type HookCallback, type Options, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';
import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import type { SubagentNotice } from '@syndatis-agent/core/lib/subagent-host';
import { CLAUDE_CODE_GUIDANCE_FILES, renderProjectGuidance } from '@syndatis-agent/core/plugins/builtin/project-notes/index';
import { renderRules } from '@syndatis-agent/core/services/rules';
import { STORAGE_GUIDANCE } from '@syndatis-agent/core/services/storage-guidance';
import { todoProtocolSection, type TodoRun } from '@syndatis-agent/core/services/todo/index';
import type { ToolInvocation } from '@syndatis-agent/permissions';
import type { CodingSessionParams, HumanInputOption, SessionAttachment, SessionEvent } from '@syndatis-agent/session-view';

import { STOP_FEEDBACK_PREFIX } from '../../sessions/coding-goal.js';
import { followupPrompt, type FollowupTarget } from '../followup.js';
import { CODING_SKILL_INSTRUCTIONS, knowledgeMcpBridge, KNOWLEDGE_MCP_NAME, KNOWLEDGE_MCP_TOKEN_ENV, type KnowledgeMcpLease } from '../KnowledgeMcpBridge.js';
import { researchAreasOf, researchChatPrompt, type ResearchAreaSnapshot } from '../research/research-chat.js';
import { todoWiderListsLine } from '../TodoService.js';

import { runAntigravityAcp } from './antigravity-acp-run.js';
import { withImagesNotSent } from './attachments.js';
import { codexConfigOverrides, runCodexAppServer, type CodexGoalStart, type CodexRunControl } from './codex-app-server-run.js';
import { nextCronFire } from './cron.js';
import { DEFAULT_CODING_MODELS } from './defaults.js';
import { withClaudeKnowledge } from './knowledge.js';
import { withClaudeRepoSkillGate } from './repo-skills.js';
import { CLAUDE_AGENT_TOOLS, defaultConnectionModel, isRecord, SUBAGENT_TODO_LINE, SubagentBriefing, withClaudeSubagents } from './subagents.js';
import { CODEX_TODO_LINE, CodexPlanWatch, withClaudeTodo } from './todo.js';
import { runVibeAcp } from './vibe-acp-run.js';

export interface CodingRun extends CodingSessionParams {
  prompt: string;
  providerSessionId?: string;
  sessionId?: string;
  /**
   * The user messages of a live Claude Code run, `prompt` first. The caller
   * keeps it to send more while the run waits on background work; without
   * it the run takes `prompt` alone. Codex ignores it.
   */
  input?: CodingInput;
  /**
   * End the run when its turn has ended, no wakeup is scheduled, and only
   * watchers (Monitors) are still running — after this long with nothing
   * happening. For an unattended (delegated) run, whose caller waits for the
   * run to end: a persistent Monitor never ends on its own.
   */
  idleEndMs?: number;
  /**
   * Who this run is for the TODO (its lists, its actor, its binding when it
   * is a delegate). Named by the session that starts the run; with it the
   * run gets the `todo_*` tools over the bridge, the protocol, and its own
   * plan tools taken away.
   */
  todo?: TodoRun;
  /** Codex: the run is started to pursue this goal (set on the loaded thread), with no message of its own. */
  goal?: CodexGoalStart;
  /** The tools that end a goal the server keeps (Mistral Agents), served over the bridge while it is on. */
  goalTools?: Tool[];
  /** Images attached to `prompt`; `input` carries them with its first message. Read by a runner that takes `prompt` alone. */
  images?: SessionAttachment[];
  /** Previous session metadata when this coding chat is a followup. */
  followupOf?: FollowupTarget;
  /** The areas of the research map this chat was opened on. */
  researchAreas?: ResearchAreaSnapshot[];
  /** Folders a writable run may write in besides its own (Claude Code and Codex; the others ask). */
  grantedDirectories?: string[];
}

/**
 * One message of a live run. `priority` is how a message sent while a turn
 * runs is taken: `next` goes into that turn (steer), `later` waits for it to
 * end (queue). Claude Code takes both natively (its SDK's message priority);
 * the Codex app-server runner steers with `turn/steer` and holds a queued
 * message until the turn ends. `id` names a message the session tracks.
 */
export interface CodingInputItem {
  text: string; query: boolean; priority?: 'next' | 'later'; id?: string;
  /** Images the user attached, which each runner sends in its CLI's own input format. */
  images?: SessionAttachment[];
}

/** A change to a run's model or effort: a key left out is unchanged, `null` goes back to the default. */
export interface CodingSettingsChange { model?: string | null; effort?: string | null }

/**
 * The user messages of one live Claude Code run. It stays open while Claude
 * Code has background work in flight (a `run_in_background` subagent or
 * shell): the CLI stops that work ten minutes after its stdin closes
 * (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`), and a finished task reports back
 * by starting a turn of its own, which needs the input open to happen at all.
 */
export class CodingInput implements AsyncIterable<string> {
  private queue: CodingInputItem[] = [];
  /** Set by a live Codex run: goal requests go through the process that owns the thread. */
  codex?: CodexRunControl;
  /** Messages sent with a priority (steered or queued) that the run has not reported delivered yet, in order. */
  private outstanding: Array<{ id: string; priority: 'next' | 'later' }> = [];
  private wake?: () => void;
  private closed = false;
  private settings?: CodingSettingsChange;
  private settingsHandler?: (settings: CodingSettingsChange) => Promise<void>;
  private settingsWrites: Promise<void> = Promise.resolve();

  async updateSettings(settings: CodingSettingsChange): Promise<void> {
    this.settings = { ...this.settings, ...settings };
    if (this.settingsHandler) {
      const handler = this.settingsHandler;
      const selected = { ...this.settings };
      const next = this.settingsWrites.then(() => handler(selected));
      this.settingsWrites = next.catch(() => {});
      await next;
    }
  }

  async bindSettings(handler: (settings: CodingSettingsChange) => Promise<void>): Promise<void> {
    this.settingsHandler = handler;
    if (this.settings) await this.updateSettings(this.settings);
  }

  /** Called on every accepted push: a new message starts a turn. */
  onPush?: () => void;

  /** Queue a message; false once the run has closed its input. */
  push(text: string, options: { priority?: 'next' | 'later'; id?: string; images?: SessionAttachment[] } = {}): boolean {
    if (this.closed) return false;
    this.queue.push({
      text, query: true, ...(options.priority ? { priority: options.priority } : {}), ...(options.id ? { id: options.id } : {}),
      ...(options.images?.length ? { images: options.images } : {}),
    });
    if (options.priority && options.id) this.outstanding.push({ id: options.id, priority: options.priority });
    this.onPush?.();
    this.wake?.();
    return true;
  }

  private readonly cancelled = new Set<string>();

  /** Take back a message the run has not handed to the CLI yet. */
  cancel(id: string): void {
    this.cancelled.add(id);
    this.outstanding = this.outstanding.filter((entry) => entry.id !== id);
  }

  isCancelled(id: string | undefined): boolean {
    return id !== undefined && this.cancelled.has(id);
  }

  /** Messages sent with a priority and not yet reported delivered. */
  get outstandingCount(): number {
    return this.outstanding.length;
  }

  /** Take the outstanding messages `which` selects (all of them by default), oldest first. */
  takeOutstanding(which: (entry: { id: string; priority: 'next' | 'later' }) => boolean = () => true, limit = Infinity): string[] {
    const taken: string[] = [];
    this.outstanding = this.outstanding.filter((entry) => {
      if (taken.length >= limit || !which(entry)) return true;
      taken.push(entry.id);
      return false;
    });
    return taken;
  }

  /**
   * Queue a message that starts no turn (`shouldQuery: false`). Receiving
   * input is when Claude Code checks for a due wakeup — and fires it itself,
   * once, with its own prompt — so this is how a due wakeup is set off.
   */
  tick(text: string): boolean {
    if (this.closed) return false;
    this.queue.push({ text, query: false });
    this.wake?.();
    return true;
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Every queued message, ticks included, until the input closes. */
  async *items(): AsyncGenerator<CodingInputItem> {
    for (;;) {
      const next = this.queue.shift();
      if (next !== undefined) {
        if (!this.isCancelled(next.id)) yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => { this.wake = resolve; });
      this.wake = undefined;
    }
  }

  /** The messages that start turns. */
  async *[Symbol.asyncIterator](): AsyncGenerator<string> {
    for await (const item of this.items()) if (item.query) yield item.text;
  }
}
export type CodingEmitter = (event: SessionEvent) => void;
/**
 * Ask whether a tool call may run. With `gate`, the call goes to the user's
 * permission packs and decision review as that native call, and only a call
 * they hold for approval reaches the user; without it, the user decides.
 */
export type PermissionRequest = (tool: string, input: Record<string, unknown>, options?: { gate?: ToolInvocation }) => Promise<boolean>;
/**
 * Ask one question and resolve with the chosen option's name or typed answer,
 * or `null` if the turn was aborted/dismissed. Used to relay
 * questions from either CLI through the session's input form.
 */
export type AskQuestion = (prompt: string, options: HumanInputOption[]) => Promise<string | null>;
/**
 * Ask a question that takes any number of the options (at least one): their
 * names in the order listed, or `null` if it was aborted/dismissed.
 */
export type AskChoices = (prompt: string, options: HumanInputOption[]) => Promise<string[] | null>;
/**
 * An `AskQuestion` from a session that can also ask for several options
 * (`choose`). One without it gets a several-choice question asked as a single
 * choice; a plain function stays a valid `AskQuestion`.
 */
export type AskQuestionWithChoices = AskQuestion & { choose: AskChoices };
export type CodingRunner = (
  run: CodingRun,
  emit: CodingEmitter,
  permission: PermissionRequest,
  signal: AbortSignal,
  askQuestion?: AskQuestion,
) => Promise<void>;

/**
 * A run's lease on the knowledge bridge as a provider is handed it.
 * `developerInstructions`: fixed instructions for a CLI that has a channel of
 * its own for them (Codex), kept out of `instructions`.
 */
export type CodingLease = KnowledgeMcpLease & {
  developerInstructions?: string;
  /**
   * What each subagent Claude Code starts is told at its start: the rules and
   * the knowledge instructions, which reach the main agent through its system
   * prompt and a subagent not at all.
   */
  subagentInstructions?: string;
};

/** The `codex exec` command line (SYNDATIS_CODEX_TRANSPORT=exec): the shared overrides, then exec's own flags. */
export function codexArgs(run: CodingRun, knowledge?: CodingLease): string[] {
  const args = ['exec', ...codexConfigOverrides(run, knowledge)];
  if (run.skipGitRepoCheck) args.push('--skip-git-repo-check');
  if (run.providerSessionId) args.push('resume', run.providerSessionId);
  args.push('--json');
  args.push('--model', run.model ?? DEFAULT_CODING_MODELS.codex);
  args.push('-');
  return args;
}

const CODEX_REMOTE_INSTRUCTIONS = `Remote and network work:
This is a local Codex CLI run. Authorized SSH and network work can request sandbox escalation with sandbox_permissions="require_escalated" and a justification naming the authorized host and operation; Codex's automatic reviewer decides whether to allow it.
For an assignment that requires remote access, request that escalation for the necessary command. CODEX_SANDBOX_NETWORK_DISABLED=1, DNS/socket EPERM, or SSH reporting bad ownership of a root-owned system config inside the sandbox do not establish that the host is unreachable. Do not change system SSH file permissions to fix sandbox ownership mapping.
Read-only access still forbids changes on both machines. Escalation does not expand the assignment's authorization. Respect explicit user instructions to stay offline, stop after a failed probe, or avoid escalation. If review denies the command, report the denial and reason; do not bypass it.
Do not invent an offline-only fallback merely because the sandbox blocks the first attempt. Preserve the requested remote deliverable unless the user permits a fallback or the authorized escalation is unavailable or denied.
Desktop-managed remote connections are not automatically attached to this CLI. Use SSH for authorized SSH work. If the task specifically requires a native remote Codex protocol, establish its actual endpoint and authentication; do not substitute SSH execution or guess a listener port and claim native success.`;

// Codex's bubblewrap sandbox mounts a /dev of its own with no GPU in it, so a
// GPU command fails inside it and reads as the machine having no GPU. An
// escalated command runs outside the sandbox and reaches /dev/kfd and
// /dev/dri (codex-cli 0.163).
const CODEX_GPU_INSTRUCTIONS = `GPU work:
The sandbox has no GPU devices: /dev/kfd and /dev/dri do not exist inside it, so a ROCm/HIP or Vulkan program, rocminfo, rocprofv3 or a benchmark fails there ("No such file", "no devices found", "hipErrorNoDevice"). That is the sandbox, not the machine. Run each command that needs the GPU with sandbox_permissions="require_escalated" and a justification naming the measurement or run; building does not need it. Take the GPU with the hardware_queue tool before such a command and release it afterwards. In a read-only run, escalate only commands that run or measure, never ones that change files.`;

/**
 * Whether Codex is told how to reach the GPU: SYNDATIS_CODEX_GPU_INSTRUCTIONS
 * (`1` or `0`) decides, else whether this host has GPU device nodes at all.
 */
function wantsGpuInstructions(): boolean {
  const set = process.env.SYNDATIS_CODEX_GPU_INSTRUCTIONS;
  if (set === '1' || set === '0') return set === '1';
  return ['/dev/kfd', '/dev/dri'].some((node) => existsSync(node));
}

/** What Codex is told ahead of the first message of each run. */
function codexPreface(knowledge: CodingLease): string {
  return [knowledge.instructions, CODEX_REMOTE_INSTRUCTIONS, ...(wantsGpuInstructions() ? [CODEX_GPU_INSTRUCTIONS] : [])].join('\n\n');
}

/** All a read-only Claude Code run gets: no shell, so no command of any kind. */
export const CLAUDE_READ_ONLY_TOOLS: readonly string[] = ['Read', 'Glob', 'Grep'];

/**
 * The project's AGENTS.md / CLAUDE.md that the CLI would not read by itself,
 * as guidelines. Claude Code reads CLAUDE.md, `.claude/CLAUDE.md` and
 * CLAUDE.local.md, and only with the project's settings (`settingSources`,
 * workspace-write runs); it does not read AGENTS.md even with no CLAUDE.md
 * beside it (SDK 0.3.322, `getContextUsage`). Codex reads AGENTS.md and never
 * CLAUDE.md.
 */
export function codingGuidance(run: Pick<CodingRun, 'provider' | 'projectDirectory' | 'access'>): string {
  if (!run.projectDirectory) return '';
  // Antigravity and Mistral Agents are sent every file: whether `agy` reads any of them itself, or
  // whether Vibe treats the project as a trusted folder and reads them, is unverified, and a
  // repeat costs less than a missing rule.
  const loadedNatively = run.provider === 'codex' ? ['AGENTS.md']
    : run.provider === 'claude-code' && run.access === 'workspace-write' ? CLAUDE_CODE_GUIDANCE_FILES : [];
  return renderProjectGuidance(run.projectDirectory, { loadedNatively }).text;
}

/** One provider's run, given the lease it reaches the knowledge bridge with. */
export type CodingProviderRunner = (
  run: CodingRun,
  emit: CodingEmitter,
  permission: PermissionRequest,
  signal: AbortSignal,
  lease: CodingLease,
  askQuestion?: AskQuestion,
) => Promise<void>;

/**
 * The providers that run through a module of their own. Claude Code and Codex
 * are handled inline in `createCodingRunner`; these two never fall through to
 * it, so a new provider can never be run as Claude Code by mistake.
 */
const BUILTIN_PROVIDER_RUNNERS: Partial<Record<CodingRun['provider'], CodingProviderRunner>> = {
  antigravity: runAntigravityAcp,
  'mistral-agents': runVibeAcp,
};

/**
 * The runner: it issues the run's lease on the knowledge bridge, puts the
 * user's rules, the knowledge instructions and the TODO protocol into what
 * the agent is told, and hands over to the provider. `providers` replaces a
 * provider's CLI (tests drive the bridge as that CLI would).
 */
export function createCodingRunner(providers: Partial<Record<CodingRun['provider'], CodingProviderRunner>> = {}): CodingRunner {
  return async (run, emit, permission, signal, askQuestion) => {
    const researchAreas = researchAreasOf(run);
    const knowledge = knowledgeMcpBridge.issue({
      sessionId: run.sessionId ?? 'coding-task', provider: run.provider, projectDirectory: run.projectDirectory,
      projectId: run.projectId ?? 'general', taskId: run.taskId ?? `${run.projectId ?? 'general'}:default`,
      readOnly: run.access !== 'workspace-write',
      ...(run.todo ? { todo: run.todo } : {}),
      ...(run.followupOf ? { followupOf: run.followupOf } : {}),
      ...(researchAreas ? { researchAreas } : {}),
      ...(run.goalTools ? { goalTools: run.goalTools } : {}),
    }, signal);
    // The user's global and project rules go ahead of everything else we add:
    // into Claude Code's system prompt, and at the head of Codex's input — the
    // two places the knowledge instructions already reach.
    let rules = '';
    try { rules = renderRules(run.projectId); } catch { /* an unreadable rules file costs no run */ }
    // Where files survive the disk cleanup: fixed text, so it does not disturb the prompt cache.
    rules = rules ? `${rules}\n\n${STORAGE_GUIDANCE}` : STORAGE_GUIDANCE;
    // Then the project's own instruction files the CLI does not load itself.
    let guidance = '';
    try { guidance = codingGuidance(run); } catch { /* an unreadable file costs no run */ }
    // The TODO protocol is fixed text, so it does not disturb the prompt
    // cache; a delegate gets the short one, and what its list holds comes
    // with each input. Claude Code reads it in its system prompt, after the
    // knowledge instructions. Codex has no system prompt of ours to append
    // to, but it has developer instructions, and gets the protocol there
    // rather than as part of the user's input.
    const todo = run.todo ? [todoProtocolSection(run.todo.scope.requireBinding === true), todoWiderListsLine(run.todo)].filter(Boolean).join('\n') : '';
    const followup = run.followupOf ? followupPrompt(run.followupOf) : '';
    const research = researchAreas ? researchChatPrompt(researchAreas, run.grantedDirectories ?? [], { cli: true }) : '';
    const developerInstructions = todo && run.provider === 'codex' ? `${todo}\n${CODEX_TODO_LINE}\n\n${CODING_SKILL_INSTRUCTIONS}` : undefined;
    const instructions = [rules, guidance, followup, research, knowledge.instructions, ...(todo && !developerInstructions ? [todo] : [])].filter(Boolean).join('\n\n');
    const subagentInstructions = [rules, guidance, knowledge.instructions, ...(run.todo ? [SUBAGENT_TODO_LINE] : [])].filter(Boolean).join('\n\n');
    const lease: CodingLease = { ...knowledge, instructions, subagentInstructions, ...(developerInstructions ? { developerInstructions } : {}) };
    try {
      const provider = providers[run.provider] ?? BUILTIN_PROVIDER_RUNNERS[run.provider];
      if (provider) return await provider(run, emit, permission, signal, lease, askQuestion);
      if (run.provider !== 'codex' && run.provider !== 'claude-code') throw new Error(`No runner for the ${run.provider} provider.`);
      if (run.provider === 'codex') {
        // The app-server unless told otherwise: it is what lets a goal be
        // changed mid-run and a message steer the running turn
        // (codex-app-server-run.ts). `exec` stays for a Codex build whose
        // app-server misbehaves, and for tests that fake exec's output.
        if (process.env.SYNDATIS_CODEX_TRANSPORT === 'exec') return await runCodex(run, emit, signal, lease);
        const input = run.input ?? new CodingInput();
        if (!run.input && run.prompt) input.push(run.prompt, { images: run.images });
        return await runCodexAppServer({ ...run, input }, emit, permission, signal, lease, codexPreface(lease), askQuestion);
      }
      return await runClaude(run, emit, permission, signal, lease, askQuestion);
    } finally { await knowledge.close(); }
  };
}

export const runCodingAgent: CodingRunner = createCodingRunner();

/**
 * Relay Claude Code's `AskUserQuestion` tool as real multiple-choice
 * questions. The SDK surfaces the tool through `canUseTool`; we ask each
 * question and hand the choices back as `updatedInput.answers` — a map of
 * question text → chosen label, the exact shape the tool expects (see the
 * Agent SDK "Handle approvals and user input" docs). A `multiSelect` question
 * takes any number of its options, and its answer is the chosen labels joined
 * with ", ", as Claude Code's own prompt reports them. Returns null if the
 * user dismissed a question, so the caller denies the tool call.
 */
async function answerQuestions(
  input: Record<string, unknown>,
  askQuestion: AskQuestion,
): Promise<Record<string, unknown> | null> {
  const questions = Array.isArray(input.questions) ? input.questions : [];
  const answers: Record<string, string> = {};
  for (const raw of questions) {
    const q = isRecord(raw) ? raw : {};
    const rawOptions = Array.isArray(q.options) ? q.options : [];
    const options: HumanInputOption[] = rawOptions.map((o, oi) => ({
      name: `o${oi}`,
      label: String((isRecord(o) && o.label) || `Option ${oi + 1}`),
      description: isRecord(o) && o.description ? String(o.description) : undefined,
    }));
    if (options.length === 0) continue;
    const header = typeof q.header === 'string' && q.header ? `${q.header}: ` : '';
    const questionText = typeof q.question === 'string' ? q.question : 'Choose an option';
    const prompt = `${header}${questionText}`;
    const labelOf = (name: string) => options.find((o) => o.name === name)?.label ?? name;
    const choose = (askQuestion as Partial<AskQuestionWithChoices>).choose;
    if (q.multiSelect === true && choose) {
      const chosen = await choose(prompt, options);
      if (chosen === null) return null;
      answers[questionText] = chosen.map(labelOf).join(', ');
      continue;
    }
    const chosen = await askQuestion(prompt, options);
    if (chosen === null) return null;
    answers[questionText] = labelOf(chosen);
  }
  return { questions, answers };
}

/**
 * The run's input as SDK user messages. Streaming mode is also what keeps
 * `canUseTool` awaited for AskUserQuestion (with the PreToolUse hook below) —
 * with a plain string prompt the SDK auto-resolves the tool with empty
 * answers and the question never reaches the user.
 */
async function* userMessages(input: CodingInput): AsyncGenerator<SDKUserMessage> {
  for await (const { text, query, priority, images } of input.items()) {
    yield {
      type: 'user', message: { role: 'user', content: claudeContent(text, images) }, parent_tool_use_id: null,
      ...(query ? {} : { shouldQuery: false }), ...(priority ? { priority } : {}),
    };
  }
}

/**
 * A user message's content for Claude Code: the text alone, or the images as
 * base64 image blocks followed by the text, as the CLI's own paste sends them.
 * An empty text block is refused by the API, so an image-only message has none.
 */
export function claudeContent(text: string, images: SessionAttachment[] | undefined): SDKUserMessage['message']['content'] {
  if (!images?.length) return text;
  return [
    ...images.map((image) => ({
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: image.mimeType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp', data: image.data },
    })),
    ...(text ? [{ type: 'text' as const, text }] : []),
  ];
}

/** The tick sent when a wakeup is due; Claude Code merges it into the turn the wakeup starts. */
const WAKEUP_TICK = '[A scheduled wakeup is due.]';
/** How long to wait for the wakeup's turn after a tick before trying again. */
const WAKEUP_RETRY_MS = 15_000;
/** Ticks before giving up on Claude Code firing it and submitting the prompt ourselves. */
const WAKEUP_TICKS = 3;

/** How long a run waits for the CLI to start the turn of a message it queued before taking it as merged into the last. */
const QUEUED_TURN_WAIT_MS = 20_000;

function hasToolResult(content: unknown): boolean {
  return Array.isArray(content) && content.some((block) => isRecord(block) && block.type === 'tool_result');
}

/**
 * A finished background task always wakes the main agent with a turn of its
 * own. If every task the run waits on has reported and no turn follows within
 * this long, the run ends rather than holding the CLI open indefinitely.
 */
const BACKGROUND_SETTLE_GRACE_MS = 60_000;

interface SubagentRun {
  personaId: string;
  personaName: string;
  /** Launched with `run_in_background`: its end is a task notification, not the tool result. */
  background: boolean;
  finished: boolean;
}

/**
 * Turns the SDK's message stream into session events. Messages carrying a
 * `parent_tool_use_id` belong to the subagent that tool call started; they
 * become `subagent_*` events keyed by that id, so the transcript shows them in
 * the subagent's own box rather than as the main agent's steps.
 */
class ClaudeRelay {
  readonly runs = new Map<string, SubagentRun>();
  /** Notices for a subagent whose start this stream has not shown yet. */
  private early = new Map<string, SubagentNotice[]>();
  /** Task ids of background work the last finished turn left in flight. */
  pending = new Set<string>();
  private settled = new Set<string>();

  constructor(private readonly emit: CodingEmitter) {}

  assistant(parent: string | null, content: ReadonlyArray<Record<string, unknown>>): void {
    if (parent) {
      const run = this.ensureRun(parent);
      for (const block of content) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          this.emit({ type: 'subagent_message', data: { ...this.ids(parent, run), content: block.text } });
        } else if (block.type === 'tool_use') {
          this.noteAgentCall(block);
          this.emit({ type: 'subagent_tool_call', data: { ...this.ids(parent, run), id: block.id, name: block.name, arguments: block.input } });
        }
      }
      return;
    }
    for (const block of content) {
      if (block.type === 'text') this.emit({ type: 'message_assistant', data: { content: block.text } });
      if (block.type === 'tool_use') {
        this.emit({ type: 'tool_call', data: { id: block.id, name: block.name, arguments: block.input } });
        this.noteAgentCall(block);
      }
    }
  }

  user(parent: string | null, content: unknown): void {
    if (!Array.isArray(content)) return;
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type !== 'tool_result') continue;
      const outcome = block.is_error ? { error: block.content } : { result: block.content };
      if (parent) {
        this.emit({ type: 'subagent_tool_result', data: { ...this.ids(parent, this.ensureRun(parent)), id: block.tool_use_id, ...outcome } });
        continue;
      }
      this.emit({ type: 'tool_result', data: { id: block.tool_use_id, ...outcome } });
      // A foreground subagent ends when its tool call returns.
      const run = typeof block.tool_use_id === 'string' ? this.runs.get(block.tool_use_id) : undefined;
      if (run && !run.background) this.finish(block.tool_use_id as string, !block.is_error, block.is_error ? String(block.content) : undefined);
    }
  }

  system(message: Record<string, unknown>): void {
    const toolUseId = typeof message.tool_use_id === 'string' ? message.tool_use_id : undefined;
    const taskId = typeof message.task_id === 'string' ? message.task_id : undefined;
    if (message.subtype === 'task_started' && toolUseId && typeof message.subagent_type === 'string') {
      this.ensureRun(toolUseId, {
        personaId: message.subagent_type,
        personaName: typeof message.description === 'string' ? message.description : message.subagent_type,
        instruction: typeof message.prompt === 'string' ? message.prompt : undefined,
      });
    } else if (message.subtype === 'task_notification') {
      if (taskId) this.settled.add(taskId);
      if (toolUseId && this.runs.has(toolUseId)) {
        const ok = message.status === 'completed';
        this.finish(toolUseId, ok, ok ? undefined : String(message.summary ?? message.status));
      }
    } else if (message.subtype === 'task_updated' && taskId) {
      const status = (message.patch as { status?: string } | undefined)?.status;
      if (status === 'completed' || status === 'failed' || status === 'killed') this.settled.add(taskId);
    }
  }

  /**
   * A notice in the box of the subagent the `Agent` call `toolUseId` starts.
   * The hook that sends it runs before or after the stream shows the call;
   * held until then, it follows the box's start rather than opening one.
   */
  notice(toolUseId: string, notice: SubagentNotice): void {
    const run = this.runs.get(toolUseId);
    if (!run) {
      this.early.set(toolUseId, [...(this.early.get(toolUseId) ?? []), notice]);
      return;
    }
    this.emit({ type: 'subagent_progress', data: { ...this.ids(toolUseId, run), phase: 'notice', ...notice } });
  }

  /** End every run still open, as failed with `error` when one is given. */
  finishAll(error?: string): void {
    for (const id of this.runs.keys()) this.finish(id, !error, error);
  }

  /** Whether every task the run is waiting on has reported. */
  allPendingSettled(): boolean {
    return [...this.pending].every((id) => this.settled.has(id));
  }

  /** Background subagents still running as far as this stream has seen. */
  openBackgroundRuns(): string[] {
    return [...this.runs].filter(([, run]) => run.background && !run.finished).map(([id]) => id);
  }

  private noteAgentCall(block: Record<string, unknown>): void {
    if (!CLAUDE_AGENT_TOOLS.has(String(block.name)) || typeof block.id !== 'string') return;
    const input = isRecord(block.input) ? block.input : {};
    const personaId = typeof input.subagent_type === 'string' && input.subagent_type ? input.subagent_type : 'general-purpose';
    this.ensureRun(block.id, {
      personaId,
      personaName: typeof input.description === 'string' && input.description ? input.description : personaId,
      instruction: typeof input.prompt === 'string' ? input.prompt : undefined,
      background: input.run_in_background === true,
    });
  }

  private ensureRun(
    id: string,
    seed: { personaId: string; personaName: string; instruction?: string; background?: boolean } = {
      // Messages from a run this stream never saw start: one resumed from an
      // earlier process with SendMessage.
      personaId: 'subagent', personaName: 'Subagent', background: true,
    },
  ): SubagentRun {
    const known = this.runs.get(id);
    if (known) return known;
    const run: SubagentRun = { personaId: seed.personaId, personaName: seed.personaName, background: seed.background ?? true, finished: false };
    this.runs.set(id, run);
    this.emit({ type: 'subagent_started', data: { ...this.ids(id, run), personaName: run.personaName, instruction: seed.instruction ?? run.personaName } });
    const early = this.early.get(id);
    this.early.delete(id);
    for (const notice of early ?? []) this.notice(id, notice);
    return run;
  }

  private finish(id: string, ok: boolean, error?: string): void {
    const run = this.runs.get(id);
    if (!run || run.finished) return;
    run.finished = true;
    this.emit({ type: 'subagent_finished', data: { ...this.ids(id, run), ok, ...(error ? { error } : {}) } });
  }

  private ids(runId: string, run: SubagentRun): { runId: string; personaId: string } {
    return { runId, personaId: run.personaId };
  }
}

/**
 * `permissionMode: 'auto'` resolves approvals before `canUseTool`, so
 * AskUserQuestion would otherwise auto-resolve with empty answers and never
 * reach the user. This PreToolUse hook forces just that tool to `ask` (routing
 * it to `canUseTool`); every other tool keeps auto behaviour, and `continue`
 * keeps the streaming channel open so the callback is awaited.
 */
const askUserQuestionHook: HookCallback = async (hookInput) => {
  if ((hookInput as { tool_name?: string }).tool_name === 'AskUserQuestion') {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } };
  }
  return { continue: true };
};

/**
 * What a blocking Stop hook told the agent, from the user message Claude Code
 * sends back with it ("Stop hook feedback:\n[<hook>]: <reason>"; for a /goal
 * the hook is its condition). Without the prefix; undefined for any other message.
 */
export function stopFeedback(content: unknown): string | undefined {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content as Array<Record<string, unknown>> : [];
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.startsWith(STOP_FEEDBACK_PREFIX)) {
      return block.text.slice(STOP_FEEDBACK_PREFIX.length).trim() || undefined;
    }
  }
  return undefined;
}

/** A background task as the Stop hook reports it. */
interface BackgroundTask {
  id: string;
  /** `shell`, `subagent`, `monitor`, `workflow`. */
  type?: string;
  description?: string;
}

/** A wakeup the agent scheduled, as the Stop hook reports it. */
interface SessionCron {
  id: string;
  schedule: string;
  recurring: boolean;
  prompt: string;
}

/**
 * Fires the wakeups Claude Code schedules. Under the Agent SDK nothing else
 * does: the CLI reports them to the Stop hook and tells the model "the
 * harness re-invokes you when the wakeup fires", but no turn ever comes, so
 * a run waiting on one would wait for good. Each turn's report replaces the
 * last; a one-shot wakeup fires once, a recurring one once per slot.
 */
class WakeupSchedule {
  private timers = new Map<string, { at: Date; timer: NodeJS.Timeout }>();
  /** The slot each wakeup was last set off for. */
  private fired = new Map<string, number>();

  constructor(private readonly fire: (cron: SessionCron) => void) {}

  get size(): number {
    return this.timers.size;
  }

  set(crons: SessionCron[]): void {
    this.clear();
    const now = new Date();
    for (const cron of crons) {
      const last = this.fired.get(cron.id);
      if (!cron.recurring && last !== undefined) continue;
      // From a minute back, for one that fell due while the turn ran, but
      // never from a slot already set off: the turn a wakeup starts ends
      // within that minute, and its report names the wakeup again.
      const at = nextCronFire(cron.schedule, new Date(Math.max(now.getTime() - 60_000, last ?? 0)));
      if (!at) continue;
      // A little past the minute: Claude Code fires a wakeup only once it is due.
      const timer = setTimeout(() => {
        this.timers.delete(cron.id);
        this.fired.set(cron.id, at.getTime());
        this.fire(cron);
      }, Math.max(0, at.getTime() - now.getTime()) + 2_000);
      timer.unref?.();
      this.timers.set(cron.id, { at, timer });
    }
  }

  describe(): string[] {
    return [...this.timers.values()].map(({ at }) =>
      `scheduled wakeup at ${at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`);
  }

  clear(): void {
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

async function runClaude(run: CodingRun, emit: CodingEmitter, permission: PermissionRequest, signal: AbortSignal, knowledge: CodingLease, askQuestion?: AskQuestion): Promise<void> {
  let child: ChildProcess | undefined;
  const input = run.input ?? new CodingInput();
  if (!run.input) input.push(run.prompt, { images: run.images });
  // What the main agent left in flight when its turn ended, as Claude Code
  // reports it to Stop hooks: the authoritative "done" vs "waiting for
  // background work to wake it" — background tasks, and the wakeups it
  // scheduled (ScheduleWakeup, CronCreate), which only the host can fire.
  let stopBackground: BackgroundTask[] | undefined;
  let stopCrons: SessionCron[] | undefined;
  // Where the CLI keeps the session's transcript: a /goal's verdicts are read
  // from it (sessions/coding-goal.ts).
  let transcriptPath: string | undefined;
  const stopHook: HookCallback = async (hookInput) => {
    const reported = hookInput as { background_tasks?: BackgroundTask[]; session_crons?: SessionCron[]; transcript_path?: string };
    stopBackground = Array.isArray(reported.background_tasks) ? reported.background_tasks : [];
    stopCrons = Array.isArray(reported.session_crons) ? reported.session_crons : [];
    if (typeof reported.transcript_path === 'string' && reported.transcript_path) transcriptPath = reported.transcript_path;
    return { continue: true };
  };
  const relay = new ClaudeRelay(emit);
  const projectId = run.projectId ?? 'general';
  const subagents = new SubagentBriefing({
    context: knowledge.subagentInstructions ?? knowledge.instructions,
    scope: { projectId, taskId: run.taskId ?? `${projectId}:default` },
    sessionId: run.sessionId ?? 'coding-task',
    workingDirectory: run.projectDirectory,
    signal,
    model: defaultConnectionModel,
    notice: (toolUseId, notice) => relay.notice(toolUseId, notice),
  });
  const options: Options = withClaudeRepoSkillGate(withClaudeSubagents(withClaudeKnowledge(withClaudeTodo({
    spawnClaudeCodeProcess: (options) => {
      const command = withParentDeathSignal(options.command, options.args);
      const process = spawn(command.command, command.args, {
        cwd: options.cwd, env: options.env, signal: options.signal,
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      child = process;
      return process;
    },
    cwd: run.projectDirectory,
    ...(run.access === 'workspace-write' && run.grantedDirectories?.length ? { additionalDirectories: run.grantedDirectories } : {}),
    resume: run.providerSessionId,
    model: run.model ?? DEFAULT_CODING_MODELS['claude-code'],
    effort: run.effort as Options['effort'],
    permissionMode: 'auto',
    settingSources: run.access === 'workspace-write' ? ['user', 'project', 'local'] : [],
    tools: run.access === 'workspace-write' ? undefined : [...CLAUDE_READ_ONLY_TOOLS],
    // Subagents' text as well as their tool calls, for their transcript boxes.
    forwardSubagentText: true,
    canUseTool: async (name, input) => {
      if (signal.aborted) return { behavior: 'deny', message: 'Task stopped.' };
      if (name === 'AskUserQuestion' && askQuestion) {
        const updatedInput = await answerQuestions(input, askQuestion);
        return updatedInput
          ? { behavior: 'allow', updatedInput }
          : { behavior: 'deny', message: 'The user dismissed the question.' };
      }
      if (name.startsWith(`mcp__${KNOWLEDGE_MCP_NAME}__`)) return { behavior: 'allow', updatedInput: input };
      if (run.access !== 'workspace-write') {
        return CLAUDE_READ_ONLY_TOOLS.includes(name)
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'This is a read-only task.' };
      }
      return await permission(name, input)
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: 'The user declined this operation.' };
    },
    hooks: {
      Stop: [{ hooks: [stopHook] }],
      // Force AskUserQuestion out of auto-approval and into canUseTool, and
      // keep the streaming channel open so the callback is actually awaited.
      ...(askQuestion ? { PreToolUse: [{ hooks: [askUserQuestionHook] }] } : {}),
    },
    abortController: new AbortController(),
  }, !!run.todo), knowledge), subagents, run.access === 'workspace-write'), run);
  const abort = () => options.abortController!.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();

  // Which background tasks are Monitors. Claude Code reports a Monitor to the
  // Stop hook as type `shell`, like a real background job, so the type cannot
  // tell a watcher from work: it is recognised from the Monitor call itself.
  const toolNames = new Map<string, string>();
  const monitorTasks = new Set<string>();
  const noteToolUses = (content: unknown) => {
    if (!Array.isArray(content)) return;
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type === 'tool_use' && typeof block.id === 'string') toolNames.set(block.id, String(block.name));
    }
  };
  const noteMonitorStarts = (content: unknown) => {
    if (!Array.isArray(content)) return;
    for (const block of content as Array<Record<string, unknown>>) {
      if (block.type !== 'tool_result' || toolNames.get(String(block.tool_use_id)) !== 'Monitor') continue;
      const text = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
      const id = /Monitor started \(task ([\w-]+)/.exec(text)?.[1];
      if (id) monitorTasks.add(id);
    }
  };
  // A turn is open from a message until its result. The run ends when a turn
  // closes with nothing left in the background.
  let turnOpen = true;
  let settleTimer: NodeJS.Timeout | undefined;
  const clearSettle = () => { if (settleTimer) clearTimeout(settleTimer); settleTimer = undefined; };
  const startTurn = () => {
    clearSettle();
    if (turnOpen) return;
    turnOpen = true;
    emit({ type: 'coding_turn_start', data: {} });
  };
  // A due wakeup is set off with a tick, and Claude Code fires its own copy:
  // submitting the prompt ourselves as well ran it twice ("launch the next
  // jobs", twice). Only if no turn follows a few ticks is the prompt sent.
  let ticksInFlight = 0;
  let wakeRetry: NodeJS.Timeout | undefined;
  const clearWakeRetry = () => { if (wakeRetry) clearTimeout(wakeRetry); wakeRetry = undefined; };
  const setOff = (cron: SessionCron, attempt: number) => {
    if (input.isClosed) return;
    if (attempt > WAKEUP_TICKS) {
      emit({ type: 'notice', data: { level: 'info', message: 'The scheduled wakeup did not start a turn; sending its prompt.' } });
      input.push(cron.prompt);
      return;
    }
    if (attempt === 1) emit({ type: 'notice', data: { level: 'info', message: `Scheduled wakeup: ${cron.prompt}` } });
    ticksInFlight += 1;
    input.tick(WAKEUP_TICK);
    clearWakeRetry();
    wakeRetry = setTimeout(() => { if (!turnOpen) setOff(cron, attempt + 1); }, WAKEUP_RETRY_MS);
    wakeRetry.unref?.();
  };
  const wakeups = new WakeupSchedule((cron) => setOff(cron, 1));
  const checkSettled = () => {
    if (turnOpen || settleTimer || wakeups.size > 0 || !relay.allPendingSettled() || relay.openBackgroundRuns().length > 0) return;
    settleTimer = setTimeout(() => input.close(), BACKGROUND_SETTLE_GRACE_MS);
    settleTimer.unref?.();
  };
  let idleTimer: NodeJS.Timeout | undefined;
  const clearIdle = () => { if (idleTimer) clearTimeout(idleTimer); idleTimer = undefined; };
  let queuedWatch: NodeJS.Timeout | undefined;
  const clearQueuedWatch = () => { if (queuedWatch) clearTimeout(queuedWatch); queuedWatch = undefined; };

  const stream = query({ prompt: userMessages(input), options });
  // Only watchers left, nothing scheduled to wake the agent: an unattended
  // run would otherwise wait on a persistent Monitor for ever, and so would
  // its caller.
  const armIdleEnd = (tasks: BackgroundTask[]) => {
    clearIdle();
    const watcherOnly = tasks.every((t) => t.type === 'monitor' || monitorTasks.has(t.id));
    if (!run.idleEndMs || wakeups.size > 0 || tasks.length === 0 || !watcherOnly) return;
    idleTimer = setTimeout(() => {
      const minutes = Math.round(run.idleEndMs! / 60_000);
      emit({ type: 'notice', data: { level: 'info', message:
        `Ended this run: its turn had ended with only ${tasks.map((t) => t.description || t.id).join('; ')} still running ` +
        `and no wakeup scheduled, and nothing happened for ${minutes} minute(s).` } });
      for (const task of tasks) void stream.stopTask(task.id).catch(() => {});
      input.close();
    }, run.idleEndMs);
    idleTimer.unref?.();
  };
  const startTurnAndWake = () => { clearIdle(); clearWakeRetry(); startTurn(); };
  /**
   * A turn has ended: the run ends with nothing left in the background, and
   * otherwise waits for that work, reading as finished meanwhile. `reported`
   * is the Stop hook's list; without it, the subagents seen start and not end.
   */
  const settleTurn = (reported: BackgroundTask[] | undefined) => {
    const waitingOn = [
      ...(reported
        ? reported.map((t) => t.description || t.id)
        : relay.openBackgroundRuns().map((id) => relay.runs.get(id)!.personaName)),
      ...wakeups.describe(),
    ];
    if (waitingOn.length === 0) {
      input.close();
    } else {
      emit({ type: 'coding_turn_end', data: { background: waitingOn } });
      checkSettled();
      armIdleEnd(reported ?? []);
    }
  };
  input.onPush = startTurnAndWake;
  let failure: string | undefined;
  let pendingSettings: CodingSettingsChange | undefined;
  // A change the CLI refuses must not end the run or lose the turn's result:
  // it is already stored, so the next run starts with it, and a notice says so.
  const applySettings = async (settings: CodingSettingsChange) => {
    try {
      // No model chosen is the model a new run starts on, so both agree.
      if (settings.model !== undefined) await stream.setModel(settings.model ?? DEFAULT_CODING_MODELS['claude-code']);
      if (settings.effort !== undefined) await stream.applyFlagSettings({ effortLevel: settings.effort as Options['effort'] | null });
    } catch (err) {
      emit({ type: 'notice', data: { level: 'warning', message:
        `The running Claude Code process did not take the new model or effort (${err instanceof Error ? err.message : String(err)}). ` +
        'The change is saved and applies when this chat next starts the CLI.' } });
    }
  };
  try {
    await input.bindSettings(async (settings) => {
      if (turnOpen) pendingSettings = { ...pendingSettings, ...settings };
      else await applySettings(settings);
    });
    for await (const message of stream) {
      // Signs that the queued turn the watch waits for has begun (or a result is in).
      if (queuedWatch && (message.type === 'assistant' || message.type === 'user' || message.type === 'result'
        || (message.type === 'system' && (message as { subtype?: string }).subtype === 'thinking_tokens'))) clearQueuedWatch();
      if ('session_id' in message) emit({ type: 'provider_session', data: { id: message.session_id } });
      const parent = 'parent_tool_use_id' in message ? (message.parent_tool_use_id ?? null) : null;
      if (message.type === 'assistant') {
        // The main agent speaking after an idle stretch: a finished background
        // task woke it.
        if (!parent) { clearQueuedWatch(); startTurnAndWake(); }
        noteToolUses(message.message.content);
        relay.assistant(parent, message.message.content as unknown as Array<Record<string, unknown>>);
      }
      if (message.type === 'user') {
        noteMonitorStarts(message.message.content);
        // A message steered into the turn (priority `next`) goes to the model
        // with the next request, which follows this tool result: it is
        // delivered now, though the CLI never echoes it.
        if (!parent && hasToolResult(message.message.content)) {
          const steered = input.takeOutstanding((entry) => entry.priority === 'next');
          if (steered.length) emit({ type: 'coding_delivered', data: { ids: steered, mode: 'steer' } });
        }
        // A stop check (a /goal's, or a hook of the user's) sending the agent back to work.
        const feedback = parent ? undefined : stopFeedback(message.message.content);
        if (feedback) emit({ type: 'coding_stop_feedback', data: { text: feedback, ...(transcriptPath ? { transcriptPath } : {}) } });
        relay.user(parent, message.message.content);
      }
      if (message.type === 'system') {
        const sys = message as unknown as Record<string, unknown>;
        if (sys.subtype === 'task_started' && toolNames.get(String(sys.tool_use_id)) === 'Monitor' && typeof sys.task_id === 'string') {
          monitorTasks.add(sys.task_id);
        }
        if (sys.subtype === 'notification' && sys.key === 'stop-hook-block-cap') {
          const times = /(\d+) consecutive/.exec(String(sys.text ?? ''))?.[1] ?? 'several';
          emit({ type: 'notice', data: { level: 'warning', message:
            `Claude Code ended the turn: a stop check (a /goal's, when one is set) sent it back ${times} times in a row. ` +
            'A goal stays set: reply to carry on, or clear it.' } });
        }
        relay.system(message as unknown as Record<string, unknown>);
        checkSettled();
      }
      if (message.type === 'result') {
        // A tick's own answer: an empty result with no Stop hook, not a turn.
        if (ticksInFlight > 0 && stopBackground === undefined && message.subtype === 'success' && !message.is_error && !message.result) {
          ticksInFlight -= 1;
          continue;
        }
        if (message.subtype !== 'success' || message.is_error) {
          throw new Error('errors' in message ? message.errors.join('; ') : 'Claude Code reported an unsuccessful result.');
        }
        turnOpen = false;
        if (pendingSettings) { await applySettings(pendingSettings); pendingSettings = undefined; }
        emit({ type: 'coding_result', data: {
          text: message.result, costUsd: message.total_cost_usd, turns: message.num_turns, ...(transcriptPath ? { transcriptPath } : {}),
        } });
        // The Stop hook's list when it ran; otherwise the background subagents
        // this stream saw start and not finish.
        const reported = stopBackground;
        stopBackground = undefined;
        wakeups.set(stopCrons ?? []);
        stopCrons = undefined;
        relay.pending = new Set(reported?.map((t) => t.id) ?? []);
        // A message queued while the turn ran (priority `later`, or a steer
        // the turn ended before reading) starts the CLI's next turn: the run
        // stays open for it. Should no turn follow (the CLI took two in one),
        // the watch gives up waiting and the turn ends as any turn does.
        const queuedNext = input.takeOutstanding(() => true, 1);
        if (queuedNext.length) {
          emit({ type: 'coding_delivered', data: { ids: queuedNext, mode: 'queue' } });
          turnOpen = true;
          queuedWatch = setTimeout(() => {
            queuedWatch = undefined;
            const merged = input.takeOutstanding();
            if (merged.length) emit({ type: 'coding_delivered', data: { ids: merged, mode: 'queue' } });
            turnOpen = false;
            settleTurn(reported);
          }, QUEUED_TURN_WAIT_MS);
          queuedWatch.unref?.();
          continue;
        }
        settleTurn(reported);
      }
    }
    if (turnOpen && !signal.aborted) throw new Error('Claude Code exited without a result.');
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    // Close any subagent box still open: its work ended with the process.
    relay.finishAll(signal.aborted ? 'Stopped with the session.' : failure);
    clearSettle();
    clearIdle();
    clearQueuedWatch();
    clearWakeRetry();
    wakeups.clear();
    input.onPush = undefined;
    input.close();
    signal.removeEventListener('abort', abort);
    stream.close();
    await reapChild(child);
    await subagents.dispose();
  }
}

async function runCodex(run: CodingRun, emit: CodingEmitter, signal: AbortSignal, knowledge: CodingLease): Promise<void> {
  if (signal.aborted) return;
  const command = withParentDeathSignal(process.env.SYNDATIS_CODEX_BIN || 'codex', codexArgs(run, knowledge));
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command.command, command.args, {
      cwd: run.projectDirectory, stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', windowsHide: true,
      env: { ...process.env, [KNOWLEDGE_MCP_TOKEN_ENV]: knowledge.token },
    });
    let stderr = '';
    let buffer = '';
    let completed = false;
    let failure: Error | undefined;
    let closed = false;
    let killTimer: NodeJS.Timeout | undefined;
    // Codex's own plan, should it keep one in spite of the switch above. Only
    // for a run that has the TODO: any other run keeps its plan, relayed as
    // the step it always was, and is told nothing.
    const plan = run.todo ? new CodexPlanWatch() : undefined;
    const decoder = new StringDecoder('utf8');
    const kill = (sig: NodeJS.Signals) => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch { /* already exited */ }
    };
    const stop = () => {
      if (closed) return;
      kill('SIGTERM');
      if (!killTimer) killTimer = setTimeout(() => kill('SIGKILL'), 2000);
    };
    const fail = (error: Error) => { failure ??= error; stop(); };
    const line = (value: string) => {
      if (!value.trim()) return;
      if (value.length > 2_000_000) { fail(new Error('Codex event exceeded the 2 MB limit.')); return; }
      try {
        const event = JSON.parse(value);
        if (event.type === 'thread.started') emit({ type: 'provider_session', data: { id: event.thread_id } });
        if (event.type === 'turn.completed') completed = true;
        if (event.type === 'turn.failed') failure = new Error(event.error?.message ?? 'Codex turn failed.');
        if (event.type === 'error') emit({ type: 'progress', data: { message: event.message ?? 'Codex reported an error.' } });
        const item = event.item;
        if (!item) return;
        // In a run that has the TODO, a plan of Codex's own is not a step of
        // the work: it is noted, and reported once when the run ends, never
        // relayed as a tool call.
        if (plan?.observe(item)) return;
        if (item.type === 'agent_message' && event.type === 'item.completed') {
          emit({ type: 'message_assistant', data: { content: item.text ?? '' } });
        } else if (!['agent_message', 'reasoning'].includes(item.type)) {
          if (event.type === 'item.started') emit({ type: 'tool_call', data: { id: item.id, name: item.type, arguments: item.command ?? item } });
          if (event.type === 'item.completed') emit({ type: 'tool_result', data: {
            id: item.id, name: item.type,
            ...(item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0)
              ? { error: item.aggregated_output ?? item } : { result: item.aggregated_output ?? item }),
          } });
        }
      } catch (error) { fail(new Error(`Invalid Codex event: ${error instanceof Error ? error.message : String(error)}`)); }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      let end: number;
      while ((end = buffer.indexOf('\n')) !== -1) {
        line(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
      if (buffer.length > 2_000_000) fail(new Error('Codex event exceeded the 2 MB limit.'));
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8000); });
    child.stdin.on('error', (error) => { if (!signal.aborted) fail(error); });
    child.on('error', (error) => { failure = error; });
    child.on('close', (code) => {
      closed = true;
      signal.removeEventListener('abort', stop);
      if (killTimer) clearTimeout(killTimer);
      line(buffer + decoder.end());
      const notice = plan?.notice();
      if (notice) emit({ type: 'notice', data: { level: 'warning', message: notice } });
      if (signal.aborted) resolve();
      else if (failure) reject(failure);
      else if (code !== 0 || !completed) reject(new Error(`Codex exited ${code ?? 'by signal'}${!completed ? ' without completing the turn' : ''}. ${stderr}`));
      else resolve();
    });
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    // The only place Codex learns the knowledge protocol: it connects to the
    // MCP server but shows its `instructions` to the model nowhere (checked on
    // codex-cli 0.163.0-alpha.11.1 with a captured request). The TODO
    // protocol is not here: it goes as developer instructions (codexArgs).
    if (run.images?.length) emit({ type: 'notice', data: { level: 'warning', message: 'Codex run through `codex exec` takes no images here: they were not sent.' } });
    child.stdin.end(`${codexPreface(knowledge)}\n\n---\n\nUser assignment:\n${withImagesNotSent(run.prompt, run.images, 'Codex')}`);
  });
}
