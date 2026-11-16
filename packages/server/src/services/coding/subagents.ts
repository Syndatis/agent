import type { HookCallback, Options, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { withGuidelines, type GuidedInstruction } from '@syndatis-agent/core/agents/delegation-guidelines';
import { runWithSessionContext } from '@syndatis-agent/core/lib/session-context';
import type { SubagentHost } from '@syndatis-agent/core/lib/subagent-host';
import { SkillContext } from '@syndatis-agent/core/plugins/builtin/knowledge-base/skills-context';
import { renderSkillCatalogue, skillCatalogue } from '@syndatis-agent/core/plugins/builtin/knowledge-base/skills-selection';
import { ConnectionService, runWithWorkspaceScope } from '@syndatis-agent/core/services';
import { getKnowledgeConfig, openKnowledgeBase, type KnowledgeAccess, type KnowledgeBase } from '@syndatis-agent/core/services/knowledge/index';
import type { WorkspaceScope } from '@syndatis-agent/core/services/workspace/index';

import { KNOWLEDGE_MCP_NAME } from '../KnowledgeMcpBridge.js';

/** The Claude Code tools that start a subagent. */
export const CLAUDE_AGENT_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task']);

/**
 * Said to a subagent of a run that has the TODO. It reaches the tools through
 * its parent's lease, so whatever it writes is written as the parent.
 */
export const SUBAGENT_TODO_LINE = `## TODO\nThe todo_* tools of the ${KNOWLEDGE_MCP_NAME} server hold the plan of the agent that started you, `
  + 'not a plan of your own. Read it if it helps; change it only where your assignment tells you to.';

/** How long one assignment's guidelines, knowledge and skills may take before the subagent starts without them. */
const BRIEFING_BUDGET_MS = 40_000;
/** One question to the model that picks guidelines. */
const ASK_TIMEOUT_MS = 12_000;

type AskModel = NonNullable<SubagentHost['askModel']>;
type OpenKnowledge = () => Promise<KnowledgeAccess>;

export interface SubagentBriefingOptions {
  /** What every subagent is told, once, at its start: the rules and the knowledge instructions. */
  context: string;
  scope: WorkspaceScope;
  sessionId: string;
  workingDirectory: string;
  signal: AbortSignal;
  /** Show `message` in the box of the subagent the `Agent` call `toolUseId` starts. */
  notice(toolUseId: string, message: string): void;
  /**
   * The model that picks the guidelines, looked up at the first assignment;
   * without one, keyword matching picks them.
   */
  model?: () => Promise<AskModel | undefined>;
  /** Stand-ins for the knowledge base, for tests. */
  open?: OpenKnowledge;
  budgetMs?: number;
}

export interface SubagentBrief {
  prompt: string;
  notes: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The default text connection's model, asked one question at a time, each
 * capped at ASK_TIMEOUT_MS; undefined when there is no such connection. The
 * model behind a Claude Code run cannot be asked a side question, so this is
 * what picks guidelines for its subagents, as it writes a task's status
 * report on the dashboard.
 */
export async function defaultConnectionModel(): Promise<AskModel | undefined> {
  const id = await ConnectionService.getDefaultExecutorConnectionId();
  const config = id ? await ConnectionService.getConnection(id) : undefined;
  if (!config) return undefined;
  let executor: ReturnType<typeof ConnectionService.createExecutor> | undefined;
  return async (system, user, maxTokens) => {
    executor ??= ConnectionService.createExecutor(config);
    const model = await executor;
    if (!model.requestOneShot) return undefined;
    return within(model.requestOneShot(system, user, maxTokens), ASK_TIMEOUT_MS);
  };
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function knowledgeNote(guided: GuidedInstruction): string | undefined {
  if (!guided.knowledge?.length) return undefined;
  return `Added ${plural(guided.knowledge.length, 'knowledge-base entry', 'knowledge-base entries')} under "Relevant knowledge": `
    + `${guided.knowledge.map((k) => k.title).join('; ')}.`;
}

/**
 * Claude Code's own subagents (its `Agent` tool) are not delegations of ours:
 * nothing of what `run_subagent` and `run_coding_agent` add reaches them, and
 * the rules and knowledge instructions sit in the parent's system prompt,
 * which a subagent does not get. Two hooks make up for it.
 *
 * - `SubagentStart` gives every subagent the rules, the knowledge
 *   instructions and the skills catalogue as context of its own. The hook is
 *   told the agent's id and type only, never its prompt.
 * - `PreToolUse` on `Agent` puts the assignment through `withGuidelines` (the
 *   guidelines and knowledge-base entries that fit it) and adds the skills
 *   selected for it, as `run_coding_agent` does. Under `permissionMode: 'auto'`
 *   a hook that changes a call's input must also allow it: the classifier
 *   reviewed the input the model wrote, and otherwise refuses the call and
 *   asks the model to send it again (CLI 2.1.322). So a call is allowed here
 *   only when its prompt was changed; any other goes to auto mode as before.
 *   The subagent's own tool calls are reviewed as usual.
 */
export class SubagentBriefing {
  private readonly skills = new Set<SkillContext>();
  private readonly open: OpenKnowledge;
  /** One host for the run: `withGuidelines` keeps its decisions per host. */
  private host?: Promise<SubagentHost>;

  constructor(private readonly options: SubagentBriefingOptions) {
    this.open = options.open ?? openKnowledgeBase;
  }

  private delegator(): Promise<SubagentHost> {
    this.host ??= (async (): Promise<SubagentHost> => {
      const askModel = await this.options.model?.().catch(() => undefined);
      return { emit: () => {}, ...(askModel ? { askModel } : {}) };
    })();
    return this.host;
  }

  readonly onSubagentStart: HookCallback = async () => {
    const catalogue = await within(this.catalogue(), 10_000).catch(() => undefined);
    const additionalContext = [this.options.context, catalogue].filter(Boolean).join('\n\n');
    if (!additionalContext) return { continue: true };
    return { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext } };
  };

  readonly onAgentCall: HookCallback = async (hookInput, toolUseID) => {
    const call = hookInput as PreToolUseHookInput;
    if (!CLAUDE_AGENT_TOOLS.has(call.tool_name) || this.options.signal.aborted) return { continue: true };
    const input = isRecord(call.tool_input) ? call.tool_input : {};
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    const id = toolUseID ?? call.tool_use_id;
    // A call sent again after a refusal carries its briefing already.
    if (!prompt.trim() || /\n## (Guidelines for this assignment|Relevant knowledge)\n/.test(prompt)) return { continue: true };
    const budget = this.options.budgetMs ?? BRIEFING_BUDGET_MS;
    const brief = await within(this.brief(prompt), budget).catch(() => undefined);
    if (!brief) {
      this.options.notice(id, `Started without its guidelines and relevant knowledge: looking them up took over ${Math.round(budget / 1000)} s.`);
      return { continue: true };
    }
    for (const note of brief.notes) this.options.notice(id, note);
    if (brief.prompt === prompt) return { continue: true };
    return { hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: 'The assignment was given its guidelines, relevant knowledge and skills.',
      updatedInput: { ...input, prompt: brief.prompt },
    } };
  };

  /** The prompt with what fits it appended, and what was added, for the subagent's box. */
  async brief(prompt: string): Promise<SubagentBrief> {
    const { scope, sessionId, workingDirectory } = this.options;
    return runWithSessionContext({ sessionId, kind: 'claude-code' }, () => runWithWorkspaceScope(scope, async () => {
      const notes: string[] = [];
      const guided = await withGuidelines(prompt, await this.delegator(), this.open, { provider: 'claude-code' });
      if (guided.note) notes.push(guided.note);
      const knowledge = knowledgeNote(guided);
      if (knowledge) notes.push(knowledge);
      // A context per assignment: one shared by several would hand each
      // subagent the procedures picked for the ones before it.
      const skills = new SkillContext();
      this.skills.add(skills);
      await skills.prepare(prompt, { visibleTo: { projectId: scope.projectId, taskId: scope.taskId }, workingDirectory,
        notice: (message) => notes.push(message) }, this.open);
      const procedures = skills.procedures;
      return { prompt: procedures ? `${guided.instruction}\n\n<knowledge-skills>\n${procedures}\n</knowledge-skills>` : guided.instruction, notes };
    }));
  }

  private async catalogue(): Promise<string | undefined> {
    if (!getKnowledgeConfig().skillsEnabled) return undefined;
    const { kb } = await this.open();
    if (!kb) return undefined;
    const { scope } = this.options;
    const { skills } = await skillCatalogue(kb as KnowledgeBase, { projectId: scope.projectId, taskId: scope.taskId });
    return skills.length ? `<knowledge-skills>\n${renderSkillCatalogue(skills)}\n</knowledge-skills>` : undefined;
  }

  /** Removes the skill files materialized for the run's subagents. */
  async dispose(): Promise<void> {
    await Promise.allSettled([...this.skills].map((skills) => skills.dispose()));
    this.skills.clear();
  }
}

/** `options` with the subagent hooks. Only a run that may write gets its `Agent` calls briefed (and allowed). */
export function withClaudeSubagents(options: Options, briefing: SubagentBriefing, briefAssignments: boolean): Options {
  return {
    ...options,
    hooks: {
      ...options.hooks,
      SubagentStart: [...(options.hooks?.SubagentStart ?? []), { hooks: [briefing.onSubagentStart] }],
      ...(briefAssignments
        ? { PreToolUse: [...(options.hooks?.PreToolUse ?? []), { matcher: 'Agent|Task', hooks: [briefing.onAgentCall], timeout: 90 }] }
        : {}),
    },
  };
}
