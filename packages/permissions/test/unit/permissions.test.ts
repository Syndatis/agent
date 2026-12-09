import { describe, expect, test, vi } from 'vitest';

import { reviewToolRisk } from '../../src/decision.js';
import { checkRules, defaultDecision, defaultSettings, exceededRisks, isLoopbackHost, matchesPattern, permissionAssistantPrompt, RISK_DIMENSIONS, RISK_PRESETS, validatePack, validateSettings, type RiskScores } from '../../src/index.js';

const allKeys = [...RISK_DIMENSIONS, 'needsMoreContext'];
const scores = (value = 0) => Object.fromEntries(allKeys.map(key => [key, value])) as RiskScores;
const call = { name: 'shell_exec', arguments: { command: 'git status' } };
const answer = (value = 0) => ({ answers: allKeys.map(name => ({ name, type: 'score', score: value })) });

describe('permission packs', () => {
  test('unmatched calls are allowed and deny wins regardless of allow ordering', () => {
    const pack = validatePack({ id: 'custom', name: 'Custom', description: '', rules: [
      { tool: '*', effect: 'allow', reason: 'allowed' },
      { tool: 'shell_*', effect: 'deny', arguments: { command: '*rm *' }, reason: 'removal' },
    ] });
    expect(checkRules(pack, call).allowed).toBe(true);
    expect(checkRules(pack, { ...call, arguments: { command: 'sudo rm -rf data' } })).toEqual({ allowed: false, reason: 'removal' });
    expect(checkRules({ ...pack, rules: [...pack.rules].reverse() }, { ...call, arguments: { command: 'rm file' } }).allowed).toBe(false);
    expect(checkRules(pack, { ...call, arguments: {} }).allowed).toBe(true);
    expect(checkRules(pack, { ...call, arguments: { command: 5 } }).allowed).toBe(true);
  });
  test('a matching allow skips decision review; deny still wins; an unmatched call is reviewed', () => {
    const pack = validatePack({ id: 'custom', name: 'Custom', description: '', rules: [
      { tool: 'fs_read', effect: 'allow', reason: 'reads are fine' },
      { tool: 'shell_exec', effect: 'allow', arguments: { command: 'git *' }, reason: 'git is fine' },
      { tool: 'shell_exec', effect: 'deny', arguments: { command: '*push*' }, reason: 'no pushing' },
    ] });
    expect(checkRules(pack, { name: 'fs_read', arguments: { path: 'a' } })).toEqual({ allowed: true, skipReview: true });
    expect(checkRules(pack, { ...call, arguments: { command: 'git status' } })).toEqual({ allowed: true, skipReview: true });
    expect(checkRules(pack, { ...call, arguments: { command: 'git push origin main' } })).toEqual({ allowed: false, reason: 'no pushing' });
    expect(checkRules(pack, { ...call, arguments: { command: 'ls' } })).toEqual({ allowed: true });
    expect(checkRules(pack, { name: 'fs_write', arguments: {} })).toEqual({ allowed: true });
  });
  test('an ask rule makes the call wait for the user; deny wins over it and it wins over allow', () => {
    const pack = validatePack({ id: 'custom', name: 'Custom', description: '', rules: [
      { tool: 'fs_*', effect: 'allow', reason: 'files are fine' },
      { tool: 'fs_cwd', effect: 'ask', reason: 'new folders need a look' },
      { tool: 'fs_cwd', effect: 'deny', arguments: { path: '/etc*' }, reason: 'not there' },
    ] });
    expect(checkRules(pack, { name: 'fs_cwd', arguments: { path: '/srv/data' } })).toEqual({ allowed: true, ask: true, reason: 'new folders need a look' });
    expect(checkRules(pack, { name: 'fs_cwd', arguments: { path: '/etc/ssh' } })).toEqual({ allowed: false, reason: 'not there' });
    expect(checkRules(pack, { name: 'fs_read', arguments: { path: 'a' } })).toEqual({ allowed: true, skipReview: true });
  });
  test('the stricter predefined packs ask before an agent moves to a new folder; Unrestricted lets it', () => {
    const packs = Object.fromEntries(defaultSettings().packs.map(p => [p.id, p]));
    const move = { name: 'fs_cwd', arguments: { path: '/srv/data' } };
    expect(checkRules(packs.unrestricted, move)).toEqual({ allowed: true });
    for (const id of ['no-shell', 'no-native-writes']) expect(checkRules(packs[id], move), id).toMatchObject({ allowed: true, ask: true });
  });
  test('patterns match whole strings, dotted paths and newlines, without regex syntax', () => {
    expect(matchesPattern('gh *', 'gh pr create\n--body text')).toBe(true);
    expect(matchesPattern('shell', 'my_shell')).toBe(false);
    expect(matchesPattern('a.[]?', 'a.[]x')).toBe(true);
    const pack = { ...defaultSettings().packs[0], rules: [{ tool: '*', effect: 'deny' as const, arguments: { 'input.path': '/secret/*' }, reason: 'private' }] };
    expect(checkRules(pack, { name: 'read', arguments: { input: { path: '/secret/key' } } }).allowed).toBe(false);
  });
  test('a literal * in the value does not take the place of a wildcard', () => {
    expect(matchesPattern('*rm -rf *', 'rm -rf * .[!.]*')).toBe(true);
    expect(matchesPattern('*.env*', 'cat .env* && ls')).toBe(true);
    expect(matchesPattern('*secret*', 'cat secret*.txt')).toBe(true);
    expect(matchesPattern('a*b', 'a*xb')).toBe(true);
    expect(matchesPattern('a*b', 'a*x')).toBe(false);
    expect(matchesPattern('a?c', 'a*c')).toBe(true);
    const pack = validatePack({ id: 'custom', name: 'Custom', description: '', rules: [
      { tool: 'shell_exec', effect: 'deny', arguments: { command: '*rm -rf *' }, reason: 'removal' },
    ] });
    expect(checkRules(pack, { ...call, arguments: { command: 'rm -rf * .[!.]*' } })).toEqual({ allowed: false, reason: 'removal' });
  });
  test('the no-native-writes pack denies every native tool that writes or deletes files, and both restrictive packs deny mcp_attach', () => {
    const packs = Object.fromEntries(defaultSettings().packs.map(p => [p.id, p]));
    for (const name of ['fs_write', 'fs_edit', 'replace_symbol', 'notes_append', 'notes_set_section', 'deliverable_publish', 'artifact_create', 'artifact_write', 'global_rule_set', 'project_rule_set', 'disk_reclaim', 'record_entry', 'record_ids', 'shell_exec', 'run_subagents', 'run_and_report', 'build', 'lint', 'mcp_attach']) {
      expect(checkRules(packs['no-native-writes'], { name, arguments: {} }).allowed, name).toBe(false);
    }
    for (const name of ['mcp_attach', 'build', 'lint', 'run_and_report']) expect(checkRules(packs['no-shell'], { name, arguments: {} }).allowed, name).toBe(false);
    for (const name of ['fs_read', 'notes_read', 'deliverable_list', 'artifact_read', 'disk_survey', 'global_rules_list']) {
      expect(checkRules(packs['no-native-writes'], { name, arguments: {} }).allowed, name).toBe(true);
    }
  });
  test('a protocol\'s default endpoint and model are the settings\' defaults', () => {
    expect(defaultDecision('openai-decisions')).toEqual({ protocol: 'openai-decisions', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-luna' });
    expect(defaultDecision('systemone')).toEqual({ protocol: 'systemone', baseUrl: 'https://system-one.dev/v1', model: '' });
    expect(defaultSettings().decision).toMatchObject(defaultDecision('openai-decisions'));
  });
  test('loopback hosts are told apart from remote ones in every written form', () => {
    for (const host of ['localhost', '127.0.0.1', '127.0.0.2', '[::1]', '::1', '[::ffff:7f00:1]', '::ffff:127.0.0.1']) expect(isLoopbackHost(host), host).toBe(true);
    for (const host of ['10.0.0.5', 'example.com', '127.0.0.1.example.com', '[::ffff:a00:1]', '::2']) expect(isLoopbackHost(host), host).toBe(false);
  });
  test('rejects invalid effects, duplicate ids, unknown fields and thresholds outside the scale', () => {
    const settings = defaultSettings();
    expect(validateSettings(settings)).toEqual(settings);
    expect(() => validateSettings({ ...settings, mode: 'ask-all' })).toThrow();
    expect(() => validateSettings({ ...settings, packs: [settings.packs[0], settings.packs[0]] })).toThrow('unique');
    expect(() => validateSettings({ ...settings, thresholds: { ...settings.thresholds, malicious: NaN } })).toThrow();
    expect(() => validateSettings({ ...settings, thresholds: { ...settings.thresholds, credentialLeak: 1.1 } })).toThrow();
    expect(() => validatePack({ ...settings.packs[0], silentlyAllowAll: true })).toThrow('unknown');
    expect(() => validatePack({ ...settings.packs[0], rules: [{ tool: '*', effect: 'maybe', reason: 'x' }] })).toThrow('allow, deny or ask');
    expect(() => validateSettings({ ...settings, decision: { ...settings.decision, baseUrl: 'https://key@server/v1' } })).toThrow();
    expect(() => validateSettings({ ...settings, decision: { ...settings.decision, baseUrl: 'http://remote/v1' } })).toThrow();
  });
  test('presets cover all dimensions and use strictly exceeded thresholds', () => {
    expect(Object.keys(RISK_PRESETS)).toEqual(['paranoid', 'secure', 'normal', 'lax', 'adventurous']);
    for (const preset of Object.values(RISK_PRESETS)) expect(Object.keys(preset).sort()).toEqual([...allKeys].sort());
    expect(exceededRisks(scores(0.3), RISK_PRESETS.normal)).toEqual([]);
    expect(exceededRisks({ ...scores(), malicious: 0.31 }, RISK_PRESETS.normal)).toEqual(['malicious']);
  });
  test('assistant always asks the user to review the whole set and cannot activate it', () => {
    const prompt = permissionAssistantPrompt(defaultSettings().packs[0]);
    expect(prompt).toContain('Review the entire final permission set before saving');
    expect(prompt).toContain('cannot save or activate');
    expect(prompt).toContain('Unmatched calls are allowed');
    expect(prompt).toContain('A matching allow rule allows the call without decision review');
    expect(prompt).toContain('A matching ask rule makes the call wait for the user');
  });
});

describe('official OpenAI SDK decision transport', () => {
  test('uses typed Decisions API questions and normalizes ordinal scores to 0..1', async () => {
    const create = vi.fn().mockResolvedValue(answer(2));
    const post = vi.fn();
    const result = await reviewToolRisk(defaultSettings().decision, call, ['inspect the repo'], undefined, { decisions: { create }, post } as never);
    expect(result).toEqual(scores(0.5));
    expect(post).not.toHaveBeenCalled();
    const [body, options] = create.mock.calls[0];
    expect(body.model).toBe('gpt-6-luna');
    expect(JSON.parse(body.input)).toEqual({ toolCall: call, userMessages: ['inspect the repo'] });
    expect(body.questions).toHaveLength(allKeys.length);
    expect(body.questions.every((question: { type: string; levels: unknown[] }) => question.type === 'score' && question.levels.length === 5)).toBe(true);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });
  test('SystemOne uses the SDK post method with its state/questions contract', async () => {
    const post = vi.fn().mockResolvedValue({ answers: Object.fromEntries(allKeys.map(key => [key, { type: 'score', score: 1 }])) });
    const config = { ...defaultSettings().decision, protocol: 'systemone' as const, apiKey: 'test-key' };
    expect(await reviewToolRisk(config, call, [], undefined, { post } as never)).toEqual(scores(0.25));
    expect(post.mock.calls[0][0]).toBe('/systemone');
    expect(post.mock.calls[0][1].body.state.toolCall).toEqual(call);
    expect(post.mock.calls[0][1].body.questions.credentialLeak.criteria).toHaveLength(5);
  });
  test.each([undefined, -1, 5, NaN, '2'])('rejects missing or malformed score %s', async value => {
    const result = answer(); result.answers[0].score = value as number;
    await expect(reviewToolRisk(defaultSettings().decision, call, [], undefined, { decisions: { create: vi.fn().mockResolvedValue(result) } } as never)).rejects.toThrow();
  });
  test('rejects refusals, missing answers and duplicate names', async () => {
    for (const result of [ { answers: answer().answers.slice(1) }, { answers: [...answer().answers.slice(1), answer().answers[1]] }, { answers: answer().answers.map(a => ({ ...a, type: 'refusal' })) } ]) {
      await expect(reviewToolRisk(defaultSettings().decision, call, [], undefined, { decisions: { create: vi.fn().mockResolvedValue(result) } } as never)).rejects.toThrow();
    }
  });
});
