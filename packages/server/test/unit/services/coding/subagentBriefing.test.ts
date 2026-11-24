/**
 * Claude Code's own subagents (its Agent tool) get what our delegations get:
 * the rules and knowledge instructions at their start, and the guidelines,
 * relevant knowledge and skills that fit their assignment in their prompt.
 */
import { rmSync } from 'node:fs';

import { query, type HookCallback, type HookInput, type Options } from '@anthropic-ai/claude-agent-sdk';
import { createKnowledgeBasePlugin, resetKnowledgeIndexCache } from '@syndatis-agent/core/plugins/builtin/knowledge-base/index';
import { writeSkill } from '@syndatis-agent/core/plugins/builtin/knowledge-base/skills-store';
import { ConnectionService, RulesStore, setRulesStore } from '@syndatis-agent/core/services';
import { closeKnowledgeBase, configureKnowledgeBase, openKnowledgeBase, resolveKnowledgeConfig, setKnowledgeStoreForTests } from '@syndatis-agent/core/services/knowledge/index';
import { runWithWorkspaceScope } from '@syndatis-agent/core/services/workspace/scope-context';

import { runCodingAgent } from '../../../../src/services/coding/runner.js';
import { SubagentBriefing } from '../../../../src/services/coding/subagents.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

const SCOPE = { projectId: 'general', taskId: 'general:default' };
const FILTER_OPS = {
  title: 'Filter test-backend-ops to the ops you changed',
  guideline: 'Run test-backend-ops with -o for the ops the change touches; the full suite only before the final commit.',
  applies_to: 'test-backend-ops, kernel, optimization',
  area: 'optimization',
  scope: 'global',
};
const ASSIGNMENT = 'Optimize the kernel and check it with test-backend-ops.';
const signal = new AbortController().signal;

async function addGuideline(args: Record<string, unknown>): Promise<void> {
  const tool = createKnowledgeBasePlugin().tools.find((t) => t.name === 'guideline_add')!;
  const result = await runWithWorkspaceScope(SCOPE, () => tool.executor(args));
  expect(JSON.parse(typeof result === 'string' ? result : result.content).ok).toBe(true);
}

function agentCall(prompt: string, extra: Record<string, unknown> = {}): HookInput {
  return {
    hook_event_name: 'PreToolUse', session_id: 's', transcript_path: '', cwd: process.cwd(),
    tool_name: 'Agent', tool_use_id: 'toolu_1', tool_input: { description: 'Tune', subagent_type: 'general-purpose', prompt, ...extra },
  } as HookInput;
}

const call = (hook: HookCallback, input: HookInput) => hook(input, 'toolu_1', { signal });
const output = (answer: unknown) => (answer as { hookSpecificOutput: Record<string, any> }).hookSpecificOutput;

function briefing(notice = vi.fn(), extra: Partial<ConstructorParameters<typeof SubagentBriefing>[0]> = {}) {
  return new SubagentBriefing({
    context: 'RULES AND KNOWLEDGE', scope: SCOPE, sessionId: 'sess_parent', workingDirectory: process.cwd(), signal, notice, ...extra,
  });
}

function stream(messages: unknown[]) {
  return Object.assign((async function* () { for (const message of messages) yield message; })(), { close: vi.fn() });
}

beforeEach(async () => {
  vi.clearAllMocks();
  // Never the user's connections: no default model, so keyword matching picks the guidelines.
  vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue(undefined);
  const { InMemoryKnowledgeStore } = await import(new URL('../../../../../core/test/unit/knowledgeStoreFake.ts', import.meta.url).href);
  configureKnowledgeBase(resolveKnowledgeConfig({}, {}));
  setKnowledgeStoreForTests(new InMemoryKnowledgeStore());
  resetKnowledgeIndexCache();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeKnowledgeBase();
  setKnowledgeStoreForTests(null);
});

describe('the Agent call', () => {
  test('gets the guidelines that fit it, is allowed as changed, and its box says so', async () => {
    await addGuideline(FILTER_OPS);
    const notice = vi.fn();
    const subagents = briefing(notice);
    const answer = await call(subagents.onAgentCall, agentCall(ASSIGNMENT, { run_in_background: true }));
    const changed = output(answer);
    expect(changed.permissionDecision).toBe('allow');
    expect(changed.updatedInput).toMatchObject({ description: 'Tune', subagent_type: 'general-purpose', run_in_background: true });
    expect(changed.updatedInput.prompt).toMatch(new RegExp(`^${ASSIGNMENT}`));
    expect(changed.updatedInput.prompt).toContain('## Guidelines for this assignment');
    expect(changed.updatedInput.prompt).toContain(FILTER_OPS.guideline);
    expect(notice).toHaveBeenCalledWith('toolu_1', { level: 'warning', message: expect.stringContaining(FILTER_OPS.title) });
    await subagents.dispose();
  });

  test('goes to auto mode unchanged when nothing fits, or it was briefed before, or it is no Agent call', async () => {
    const subagents = briefing();
    expect(await call(subagents.onAgentCall, agentCall(ASSIGNMENT))).toEqual({ continue: true });
    await addGuideline(FILTER_OPS);
    const briefed = `${ASSIGNMENT}\n\n---\n## Guidelines for this assignment\n1. Something.`;
    expect(await call(subagents.onAgentCall, agentCall(briefed))).toEqual({ continue: true });
    const bash = { ...agentCall(ASSIGNMENT), tool_name: 'Bash', tool_input: { command: 'ls' } } as HookInput;
    expect(await call(subagents.onAgentCall, bash)).toEqual({ continue: true });
  });

  test('starts without its briefing when looking it up takes too long', async () => {
    const notice = vi.fn();
    const subagents = briefing(notice, { open: () => new Promise(() => {}), budgetMs: 20 });
    expect(await call(subagents.onAgentCall, agentCall(ASSIGNMENT))).toEqual({ continue: true });
    expect(notice).toHaveBeenCalledWith('toolu_1', { level: 'warning', message: expect.stringMatching(/^Started without its guidelines/) });
  });

  test('gets a skill it names in its prompt, and its start the catalogue', async () => {
    await writeSkill((await openKnowledgeBase()).kb!, { name: 'review-contract', summary: 'Review an API contract.', when: 'When verifying API behavior.',
      keywords: ['contract'], body: 'Check argument types and exact wire results.', scope: 'project', scopeId: 'general' });
    const subagents = briefing();
    const answer = await call(subagents.onAgentCall, agentCall('/skill review-contract'));
    const prompt: string = output(answer).updatedInput.prompt;
    expect(prompt).toMatch(/<knowledge-skills>\n## Applied skill: review-contract[\s\S]*Check argument types and exact wire results\.\n<\/knowledge-skills>$/);
    expect(prompt).not.toContain('## Available skills');
    const start = await subagents.onSubagentStart({ hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'general-purpose' } as HookInput, undefined, { signal });
    const context: string = output(start).additionalContext;
    expect(context.startsWith('RULES AND KNOWLEDGE')).toBe(true);
    expect(context).toContain('review-contract');
    await subagents.dispose();
  });
});

describe('a Claude Code run', () => {
  const ok = { type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1 };

  test("tells each subagent the user's rules and the knowledge instructions, but not the main agent's TODO protocol", async () => {
    const rulesFile = new URL(`../../../../../../.synagent/scratch/subagent-briefing/rules-${process.pid}.json`, import.meta.url).pathname;
    const store = new RulesStore(rulesFile);
    store.set({ scope: 'global' }, { id: 'tmp', text: 'No scripts in /tmp.' });
    setRulesStore(store);
    try {
      vi.mocked(query).mockReturnValue(stream([ok]) as never);
      await runCodingAgent({ provider: 'claude-code', projectDirectory: process.cwd(), prompt: 'Go', access: 'workspace-write' }, vi.fn(), async () => false, signal);
      const hooks = vi.mocked(query).mock.calls[0][0].options!.hooks!;
      const start = await hooks.SubagentStart![0].hooks[0]({ hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'general-purpose' } as HookInput, undefined, { signal });
      const context: string = output(start).additionalContext;
      expect(context).toContain('- [tmp] No scripts in /tmp.');
      expect(context).toContain('## Knowledge base');
      expect(context.indexOf('</user-rules>')).toBeLessThan(context.indexOf('## Knowledge base'));
      expect(hooks.PreToolUse!.some((m) => m.matcher === 'Agent|Task')).toBe(true);
    } finally {
      setRulesStore(null);
      rmSync(rulesFile, { force: true });
    }
  });

  test('a read-only run briefs no Agent call (it has no Agent tool to call)', async () => {
    vi.mocked(query).mockReturnValue(stream([ok]) as never);
    await runCodingAgent({ provider: 'claude-code', projectDirectory: process.cwd(), prompt: 'Go', access: 'read-only' }, vi.fn(), async () => false, signal);
    const hooks = vi.mocked(query).mock.calls[0][0].options!.hooks!;
    expect(hooks.SubagentStart).toHaveLength(1);
    expect((hooks.PreToolUse ?? []).some((m) => m.matcher === 'Agent|Task')).toBe(false);
  });

  test("the box's notice follows its start, whichever the stream or the hook shows first", async () => {
    await addGuideline(FILTER_OPS);
    vi.mocked(query).mockImplementation(({ options }: { options?: Options }) => {
      const hook = options!.hooks!.PreToolUse!.find((m) => m.matcher === 'Agent|Task')!.hooks[0];
      return Object.assign((async function* () {
        // The hook answers before the stream shows the call.
        await hook(agentCall(ASSIGNMENT), 'toolu_1', { signal });
        yield { type: 'assistant', parent_tool_use_id: null, message: { content: [
          { type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { description: 'Tune', subagent_type: 'general-purpose', prompt: ASSIGNMENT } },
        ] } };
        yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'done' }] } };
        yield ok;
      })(), { close: vi.fn() }) as never;
    });
    const emit = vi.fn();
    await runCodingAgent({ provider: 'claude-code', projectDirectory: process.cwd(), prompt: 'Go', access: 'workspace-write' }, emit, async () => false, signal);
    const types = emit.mock.calls.map(([event]) => event).filter((e) => e.data?.runId === 'toolu_1').map((e) => e.type);
    expect(types.slice(0, 2)).toEqual(['subagent_started', 'subagent_progress']);
    const progress = emit.mock.calls.map(([event]) => event).find((e) => e.type === 'subagent_progress')!;
    expect(progress.data).toMatchObject({ runId: 'toolu_1', personaId: 'general-purpose', phase: 'notice', level: 'warning',
      message: expect.stringContaining(FILTER_OPS.title) });
  });
});
