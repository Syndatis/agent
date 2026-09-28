import { query } from '@anthropic-ai/claude-agent-sdk';

import { runCodingAgent } from '../../../../src/services/coding/runner.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

function stream(messages: unknown[]) {
  return Object.assign((async function* () { for (const message of messages) yield message; })(), { close: vi.fn() });
}
beforeEach(() => vi.clearAllMocks());

test('uses the SDK, records the provider session, forwards tool activity, and closes the query', async () => {
  const source = stream([
    { type: 'system', session_id: 'claude-session' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Read', input: { file_path: 'README.md' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'readme' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Review complete.' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'Review complete.', total_cost_usd: 0.01, num_turns: 1 },
  ]);
  vi.mocked(query).mockReturnValue(source as never);
  const emit = vi.fn();
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Review', access: 'read-only', providerSessionId: 'earlier', model: 'chosen-model', effort: 'xhigh' }, emit, async () => false, new AbortController().signal);
  const options = vi.mocked(query).mock.calls[0][0].options!;
  expect(options).toMatchObject({ cwd: '/tmp', resume: 'earlier', model: 'chosen-model', effort: 'xhigh', permissionMode: 'auto', tools: ['Read', 'Glob', 'Grep'], settingSources: [] });
  expect(options.mcpServers?.syndatis_knowledge).toMatchObject({ type: 'http', url: expect.stringContaining('/api/mcp/knowledge'), headers: { Authorization: expect.stringMatching(/^Bearer [A-Za-z0-9_-]{43}$/) } });
  expect(options.systemPrompt).toMatchObject({ append: expect.stringContaining('FIRST, on every new task') });
  expect(options.allowedTools).toContain('mcp__syndatis_knowledge__*');
  const allowed = await options.canUseTool!('mcp__syndatis_knowledge__kb_add', { content: 'Verified' }, { signal: new AbortController().signal, toolUseID: 'kb', requestId: 'kb-request' });
  expect(allowed?.behavior).toBe('allow');
  expect(emit).toHaveBeenCalledWith({ type: 'provider_session', data: { id: 'claude-session' } });
  expect(emit).toHaveBeenCalledWith({ type: 'tool_result', data: { id: 't', result: 'readme' } });
  expect(source.close).toHaveBeenCalled();
});

test('uses auto mode for new workspace tasks and retains the callback for escalations', async () => {
  const source = stream([{ type: 'result', subtype: 'error_during_execution', errors: ['Authentication required'] }]);
  vi.mocked(query).mockReturnValue(source as never);
  const permission = vi.fn().mockResolvedValue(false);
  await expect(runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Edit', access: 'workspace-write' }, () => {}, permission, new AbortController().signal)).rejects.toThrow('Authentication required');
  const options = vi.mocked(query).mock.calls[0][0].options!;
  expect(options).toMatchObject({ permissionMode: 'auto', model: 'opus[1m]', settingSources: ['user', 'project', 'local'] });
  expect(options.allowDangerouslySkipPermissions).toBeUndefined();
  const canUse = options.canUseTool!;
  const result = await canUse('Bash', { command: 'test' }, { signal: new AbortController().signal, toolUseID: 't', requestId: 'request-t' });
  expect(permission).toHaveBeenCalledWith('Bash', { command: 'test' });
  expect(result?.behavior).toBe('deny');
  expect(source.close).toHaveBeenCalled();
});

test('a truncated SDK stream is an error, even when it produced text', async () => {
  vi.mocked(query).mockReturnValue(stream([{ type: 'assistant', message: { content: [{ type: 'text', text: 'Partial' }] } }]) as never);
  await expect(runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Review' }, () => {}, async () => false, new AbortController().signal)).rejects.toThrow('without a result');
});

const done = () => stream([{ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0, num_turns: 1 }]);

test('relays AskUserQuestion as a real question and folds the choice back into an allow result', async () => {
  vi.mocked(query).mockReturnValue(done() as never);
  const askQuestion = vi.fn().mockResolvedValue('q0o1');
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Ask', access: 'workspace-write' }, () => {}, async () => false, new AbortController().signal, askQuestion);
  const options = vi.mocked(query).mock.calls[0][0].options! as { supportedDialogKinds?: string[]; onUserDialog?: (r: unknown) => Promise<unknown> };
  expect(options.supportedDialogKinds).toEqual(['permission_ask_user_question']);
  const result = await options.onUserDialog!({
    dialogKind: 'permission_ask_user_question',
    payload: {
      permissionResult: { behavior: 'allow' },
      questions: [{ question: 'Which lib?', header: 'Library', options: [{ label: 'date-fns', description: 'a' }, { label: 'luxon', description: 'b' }], multiSelect: false }],
    },
  });
  expect(askQuestion).toHaveBeenCalledWith('Library: Which lib?', [
    { name: 'q0o0', label: 'date-fns', description: 'a' },
    { name: 'q0o1', label: 'luxon', description: 'b' },
  ]);
  expect(result).toEqual({
    behavior: 'completed',
    result: { behavior: 'allow', updatedInput: { questions: [{ question: 'Which lib?', header: 'Library', options: [{ label: 'luxon', description: 'b' }], multiSelect: false }] } },
  });
});

test('a dismissed AskUserQuestion cancels the dialog rather than answering', async () => {
  vi.mocked(query).mockReturnValue(done() as never);
  const askQuestion = vi.fn().mockResolvedValue(null);
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Ask', access: 'workspace-write' }, () => {}, async () => false, new AbortController().signal, askQuestion);
  const options = vi.mocked(query).mock.calls[0][0].options! as { onUserDialog?: (r: unknown) => Promise<unknown> };
  const result = await options.onUserDialog!({
    dialogKind: 'permission_ask_user_question',
    payload: { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] },
  });
  expect(result).toEqual({ behavior: 'cancelled' });
});

test('without an askQuestion callback the dialog path is left unwired', async () => {
  vi.mocked(query).mockReturnValue(done() as never);
  await runCodingAgent({ provider: 'claude-code', projectDirectory: '/tmp', prompt: 'Ask', access: 'workspace-write' }, () => {}, async () => false, new AbortController().signal);
  const options = vi.mocked(query).mock.calls[0][0].options! as { supportedDialogKinds?: string[]; onUserDialog?: unknown };
  expect(options.supportedDialogKinds).toBeUndefined();
  expect(options.onUserDialog).toBeUndefined();
});
