import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { PreToolUseHookInput, SubagentStartHookInput } from '@anthropic-ai/claude-agent-sdk';
import { configureKnowledgeBase, getKnowledgeConfig } from '@syndatis-agent/core/services/knowledge/index';
import { REPO_SKILL_CHOICES, pendingRepoSkills, applyRepoSkillReview, repoSkillStates } from '@syndatis-agent/core/services/repo-skills/index';
import type { CodingSessionParams } from '@syndatis-agent/session-view';

import { ChatHistoryStore } from '../../../../src/services/ChatHistoryStore.js';
import {
  claudeRepoSkillGate,
  codexSkillOverrides,
  nativeRepoSkillKinds,
  userCodexSkillConfig,
  withClaudeRepoSkillGate,
} from '../../../../src/services/coding/repo-skills.js';
import { codexArgs, type CodingRunner } from '../../../../src/services/coding/runner.js';
import { SubagentBriefing } from '../../../../src/services/coding/subagents.js';
import { CodingSession } from '../../../../src/sessions/CodingSession.js';

let root: string;
let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'coding-repo-skills-'));
  root = join(scratch, 'repo');
  mkdirSync(join(root, '.git'), { recursive: true });
  process.env.SYNDATIS_REPO_SKILLS_FILE = join(scratch, 'repo-skills.json');
  const write = (rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
  write('.claude/skills/claude-one/SKILL.md', '---\nname: claude-one\ndescription: For Claude.\n---\nBody C.\n');
  write('.agents/skills/codex-one/SKILL.md', '---\nname: codex-one\ndescription: For Codex.\n---\nBody X.\n');
});
afterEach(() => {
  delete process.env.SYNDATIS_REPO_SKILLS_FILE;
  rmSync(scratch, { recursive: true, force: true });
});

const approve = (name: string) => applyRepoSkillReview(pendingRepoSkills(root).filter((s) => s.skill.name === name), REPO_SKILL_CHOICES.all);

describe('the folders each CLI lists itself', () => {
  test('Claude Code lists .claude/skills only with the project settings; Codex .agents/skills', () => {
    expect(nativeRepoSkillKinds('claude-code', 'workspace-write')).toEqual([join('.claude', 'skills')]);
    expect(nativeRepoSkillKinds('claude-code', 'read-only')).toEqual([]);
    expect(nativeRepoSkillKinds('codex', 'read-only')).toEqual([join('.agents', 'skills')]);
  });
});

describe('Codex', () => {
  test('an unapproved .agents/skills skill is switched off, keeping the user\'s own entries', () => {
    const user = () => [{ path: '/home/u/.codex/skills/pet/SKILL.md', enabled: false }];
    const args = codexSkillOverrides({ projectDirectory: root }, user);
    expect(args[0]).toBe('-c');
    expect(args[1]).toBe(`skills.config=[{path="/home/u/.codex/skills/pet/SKILL.md",enabled=false},{path=${JSON.stringify(join(root, '.agents/skills/codex-one/SKILL.md'))},enabled=false}]`);
    expect(codexArgs({ provider: 'codex', prompt: 'x', projectDirectory: root })).toEqual(expect.arrayContaining(['-c', expect.stringMatching(/^skills\.config=\[.*codex-one/)]));
    approve('codex-one');
    expect(codexSkillOverrides({ projectDirectory: root }, user)).toEqual([]);
    expect(codexSkillOverrides({ projectDirectory: '' }, user)).toEqual([]);
  });

  test('reads [[skills.config]] tables from config.toml', () => {
    const file = join(scratch, 'config.toml');
    writeFileSync(file, [
      'model = "x"', '[[skills.config]]', 'path = "/a/SKILL.md" # mine', 'enabled = false', '',
      '[projects."/work/x"]', 'trust_level = "trusted"', '[[skills.config]]', "name = 'b'", 'enabled = true',
    ].join('\n'));
    expect(userCodexSkillConfig(file)).toEqual([{ path: '/a/SKILL.md', enabled: false }, { name: 'b', enabled: true }]);
    expect(userCodexSkillConfig(join(scratch, 'none.toml'))).toEqual([]);
  });
});

describe('Claude Code', () => {
  const call = (skill: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Skill', tool_input: { skill } }) as unknown as PreToolUseHookInput;
  const run = (gate: ReturnType<typeof claudeRepoSkillGate>, input: PreToolUseHookInput) =>
    gate(input, undefined, { signal: new AbortController().signal }) as Promise<{ continue?: boolean; hookSpecificOutput?: { permissionDecision: string; permissionDecisionReason: string } }>;

  test('a Skill call on an unapproved repository skill is refused with the reason', async () => {
    const gate = claudeRepoSkillGate(root);
    const refused = await run(gate, call('claude-one'));
    expect(refused.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(refused.hookSpecificOutput?.permissionDecisionReason).toContain('"claude-one" is not approved by the user yet');
    expect((await run(gate, call('/claude-one'))).hookSpecificOutput?.permissionDecision).toBe('deny');
    // Not a repository skill, a plugin's, or another tool: untouched.
    expect(await run(gate, call('deslopify'))).toEqual({ continue: true });
    expect(await run(gate, call('plugin:claude-one'))).toEqual({ continue: true });
    expect(await run(gate, { ...call('claude-one'), tool_name: 'Read' } as PreToolUseHookInput)).toEqual({ continue: true });
    approve('claude-one');
    expect(await run(gate, call('claude-one'))).toEqual({ continue: true });
  });

  test('the gate goes on runs that load the project settings only', () => {
    expect(withClaudeRepoSkillGate({}, { access: 'workspace-write', projectDirectory: root }).hooks?.PreToolUse?.[0].matcher).toBe('Skill');
    expect(withClaudeRepoSkillGate({}, { access: 'read-only', projectDirectory: root }).hooks).toBeUndefined();
  });
});

describe('CodingSession', () => {
  let store: ChatHistoryStore;
  const sessions: CodingSession[] = [];
  beforeEach(async () => { store = new ChatHistoryStore(join(scratch, 'chat.db')); await store.initialize(); });
  afterEach(async () => { await Promise.all(sessions.splice(0).map((s) => s.shutdown())); await store.close(); });
  const make = (id: string, runner: CodingRunner, extra: Partial<CodingSessionParams> = {}) => {
    const session = new CodingSession(id, { provider: 'claude-code', projectDirectory: root, projectId: 'general', taskId: 'general:default', access: 'workspace-write', ...extra }, store, undefined, runner);
    sessions.push(session);
    return session;
  };

  test('a session the user started asks first; the catalogue then leaves out what the CLI lists itself', async () => {
    const prompts: string[] = [];
    const session = make('top', async (run) => { prompts.push(run.prompt); });
    const turn = session.sendMessage('go');
    await vi.waitFor(() => expect(session.getPendingInput()).toBeDefined());
    expect((session.getPendingInput()!.data as { prompt: string }).prompt).toContain('2 skills that have not been reviewed');
    session.provideInput(REPO_SKILL_CHOICES.all);
    await turn;
    expect(repoSkillStates(root).map((s) => s.status)).toEqual(['approved', 'approved']);
    expect(prompts[0]).toContain('- codex-one: For Codex.');
    expect(prompts[0]).not.toContain('- claude-one:');
  });

  test('a session an agent started never asks and gets approved skills only', async () => {
    const runner = vi.fn<CodingRunner>().mockResolvedValue(undefined);
    const session = make('delegate', runner, { parentSessionId: 'sess_parent' });
    await session.sendMessage('go');
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner.mock.calls[0][0].prompt).not.toContain('Repository skills');
    expect(repoSkillStates(root).every((s) => s.status === 'unreviewed')).toBe(true);
  });

  test('a delegate and a Claude Agent child see approved project skills with shared skills disabled', async () => {
    const config = getKnowledgeConfig();
    configureKnowledgeBase({ ...config, enabled: false, skillsEnabled: false });
    const subagents = new SubagentBriefing({ context: '', scope: { projectId: 'general', taskId: 'general:default' },
      sessionId: 'parent', workingDirectory: root, signal: new AbortController().signal, notice: vi.fn() });
    try {
      approve('claude-one');
      const runner = vi.fn<CodingRunner>().mockResolvedValue(undefined);
      await make('delegate', runner, { provider: 'codex', parentSessionId: 'parent' }).sendMessage('/claude-one');
      expect(runner.mock.calls[0][0].prompt).toContain('Body C.');
      const result = await subagents.onSubagentStart({ hook_event_name: 'SubagentStart' } as SubagentStartHookInput,
        undefined, { signal: new AbortController().signal });
      expect(result).toMatchObject({ hookSpecificOutput: { additionalContext: expect.stringContaining('- claude-one:') } });
      expect(JSON.stringify(result)).not.toContain('codex-one');
    } finally { configureKnowledgeBase(config); await subagents.dispose(); }
  });
});
