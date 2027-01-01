import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RulesStore, setRulesStore } from '@syndatis-agent/core/services';

import { codexArgs, runCodingAgent, type CodingRun } from '../../../../src/services/coding/runner.js';

let dir: string;
let run: CodingRun;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coding-runner-'));
  run = { provider: 'codex', projectDirectory: dir, access: 'read-only', prompt: 'literal $(touch unwanted) — café' };
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
function binary(script: string) {
  const file = join(dir, 'codex-test');
  writeFileSync(file, `#!/usr/bin/env node\n${script}`, { mode: 0o700 });
  vi.stubEnv('SYNDATIS_CODEX_BIN', file);
  // This fake speaks `codex exec --json`; the app-server runner has its own tests.
  vi.stubEnv('SYNDATIS_CODEX_TRANSPORT', 'exec');
}

test('uses automatic approval review, explicit sandbox and stdin for initial and resumed prompts', () => {
  for (const providerSessionId of [undefined, 'abc']) {
    for (const access of ['read-only', 'workspace-write'] as const) for (const skipGitRepoCheck of [undefined, false, true]) {
      expect(codexArgs({ ...run, providerSessionId, access, skipGitRepoCheck })).toEqual([
        'exec', '-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"', '-c', `sandbox_mode="${access}"`,
        ...(skipGitRepoCheck ? ['--skip-git-repo-check'] : []),
        ...(providerSessionId ? ['resume', providerSessionId] : []), '--json', '--model', 'gpt-6.2-sol', '-',
      ]);
    }
  }
});

test('passes model and effort to both initial and resumed Codex turns', () => {
  for (const providerSessionId of [undefined, 'continuing']) {
    const args = codexArgs({ ...run, providerSessionId, model: 'chosen-model', effort: 'high' });
    expect(args).toContain('model_reasoning_effort="high"');
    expect(args.slice(-3)).toEqual(['--model', 'chosen-model', '-']);
  }
});

test('consumes real process JSONL and preserves a split multibyte message', async () => {
  binary(`let prompt=''; process.stdin.on('data', b=>prompt+=b); process.stdin.on('end', ()=>{
    process.stdout.write(JSON.stringify({type:'thread.started',thread_id:'provider-id'})+'\\n');
    const bytes=Buffer.from(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:prompt}})+'\\n');
    for (const byte of bytes) process.stdout.write(Buffer.from([byte]));
    process.stdout.write(JSON.stringify({type:'turn.completed'})+'\\n');
  });`);
  const events: unknown[] = [];
  await runCodingAgent(run, (e) => events.push(e), async () => false, new AbortController().signal);
  expect(events).toContainEqual({ type: 'provider_session', data: { id: 'provider-id' } });
  expect(events).toContainEqual({ type: 'message_assistant', data: { content: expect.stringContaining('User assignment:\n' + run.prompt) } });
});

test.each([
  ['read-only', undefined], ['workspace-write', undefined],
  ['read-only', 'existing-thread'], ['workspace-write', 'existing-thread'],
] as const)('supplies remote escalation guidance for %s with resume=%s', async (access, providerSessionId) => {
  binary(`let prompt=''; process.stdin.on('data', b=>prompt+=b); process.stdin.on('end', ()=>{
    process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:prompt}})+'\\n');
    process.stdout.write(JSON.stringify({type:'turn.completed'})+'\\n');
  });`);
  vi.stubEnv('SYNDATIS_CODEX_GPU_INSTRUCTIONS', '1');
  const events: Array<{ type: string; data: { content?: string } }> = [];
  const prompt = 'Read the authorized host over SSH. Do not change either machine. Stop if review denies access.';
  await runCodingAgent({ ...run, access, providerSessionId, prompt }, (e) => events.push(e as never),
    async () => { throw new Error('Codex must use its own automatic reviewer'); }, new AbortController().signal);
  const input = events.find((e) => e.type === 'message_assistant')!.data.content!;
  expect(input).toContain('sandbox_permissions="require_escalated"');
  expect(input).toContain('Read-only access still forbids changes on both machines.');
  expect(input).toContain('If review denies the command, report the denial and reason; do not bypass it.');
  expect(input).toContain('Respect explicit user instructions');
  expect(input).toContain('Desktop-managed remote connections are not automatically attached');
  // The sandbox has no /dev/kfd: GPU commands escalate rather than conclude the machine has no GPU.
  expect(input).toContain('/dev/kfd and /dev/dri do not exist inside it');
  expect(input.endsWith(`User assignment:\n${prompt}`)).toBe(true);
});

test('the GPU paragraph is left out where it does not apply', async () => {
  binary(`let prompt=''; process.stdin.on('data', b=>prompt+=b); process.stdin.on('end', ()=>{
    process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:prompt}})+'\\n');
    process.stdout.write(JSON.stringify({type:'turn.completed'})+'\\n');
  });`);
  vi.stubEnv('SYNDATIS_CODEX_GPU_INSTRUCTIONS', '0');
  const events: Array<{ type: string; data: { content?: string } }> = [];
  await runCodingAgent({ ...run, prompt: 'Summarise the README.' }, (e) => events.push(e as never), async () => false, new AbortController().signal);
  const input = events.find((e) => e.type === 'message_assistant')!.data.content!;
  expect(input).toContain('Desktop-managed remote connections are not automatically attached');
  expect(input).not.toContain('/dev/kfd');
});

test("the user's rules head Codex's input, before the knowledge instructions", async () => {
  binary(`let prompt=''; process.stdin.on('data', b=>prompt+=b); process.stdin.on('end', ()=>{
    process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:prompt}})+'\\n');
    process.stdout.write(JSON.stringify({type:'turn.completed'})+'\\n');
  });`);
  const store = new RulesStore(join(dir, 'rules.json'));
  store.set({ scope: 'global' }, { id: 'tmp', text: 'No scripts in /tmp.' });
  setRulesStore(store);
  try {
    const events: Array<{ type: string; data: { content?: string } }> = [];
    await runCodingAgent(run, (e) => events.push(e as never), async () => false, new AbortController().signal);
    const input = events.find((e) => e.type === 'message_assistant')!.data.content!;
    expect(input.startsWith('<user-rules>\nGlobal rules (every session):\n- [tmp] No scripts in /tmp.')).toBe(true);
    expect(input.indexOf('User assignment:')).toBeGreaterThan(input.indexOf('</user-rules>'));
    // Codex never shows the model an MCP server's instructions: this input is
    // the protocol's one way in, and it comes once.
    expect(input.split('## Knowledge base').length - 1).toBe(1);
    // Where files survive the disk cleanup comes right after the rules, once.
    expect(input.split('<file-storage>').length - 1).toBe(1);
    expect(input.split('<connection-limits>').length - 1).toBe(1);
    expect(input.indexOf('<file-storage>')).toBeGreaterThan(input.indexOf('</user-rules>'));
    expect(input.indexOf('<file-storage>')).toBeLessThan(input.indexOf('User assignment:'));
  } finally {
    setRulesStore(null);
  }
});

test('a run is told where files survive the disk cleanup even when the user has no rules', async () => {
  binary(`let prompt=''; process.stdin.on('data', b=>prompt+=b); process.stdin.on('end', ()=>{
    process.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:prompt}})+'\\n');
    process.stdout.write(JSON.stringify({type:'turn.completed'})+'\\n');
  });`);
  setRulesStore(new RulesStore(join(dir, 'none.json')));
  try {
    const events: Array<{ type: string; data: { content?: string } }> = [];
    await runCodingAgent(run, (e) => events.push(e as never), async () => false, new AbortController().signal);
    const input = events.find((e) => e.type === 'message_assistant')!.data.content!;
    expect(input).not.toContain('<user-rules>');
    expect(input.startsWith('<file-storage>')).toBe(true);
    expect(input).toContain('.synagent/artifacts/<task>/');
  } finally {
    setRulesStore(null);
  }
});

test.each([
  ['process.stdout.write(JSON.stringify({type:"turn.failed",error:{message:"No credits"}})+"\\n");', 'No credits'],
  ['process.stderr.write("Please log in"); process.exitCode=1;', 'Please log in'],
  ['process.stdout.write(JSON.stringify({type:"thread.started",thread_id:"x"})+"\\n");', 'without completing'],
])('does not report an unsuccessful process as completed', async (script, expected) => {
  binary(`process.stdin.resume(); process.stdin.on('end',()=>{${script}});`);
  await expect(runCodingAgent(run, () => {}, async () => false, new AbortController().signal)).rejects.toThrow(expected);
});

test('terminates a process that ignores SIGTERM when interrupted', async () => {
  binary(`process.on('SIGTERM',()=>{}); process.stdout.write(JSON.stringify({type:'thread.started',thread_id:'ready'})+'\\n'); setInterval(()=>{},1000); process.stdin.resume();`);
  const controller = new AbortController();
  await runCodingAgent(run, (e) => { if (e.type === 'provider_session') controller.abort(); }, async () => false, controller.signal);
  expect(controller.signal.aborted).toBe(true);
}, 6000);
