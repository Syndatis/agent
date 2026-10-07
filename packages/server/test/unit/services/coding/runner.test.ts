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
}

test('uses automatic approval review, explicit sandbox and stdin for initial and resumed prompts', () => {
  for (const providerSessionId of [undefined, 'abc']) {
    for (const access of ['read-only', 'workspace-write'] as const) {
      expect(codexArgs({ ...run, providerSessionId, access })).toEqual([
        'exec', '-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"', '-c', `sandbox_mode="${access}"`,
        ...(providerSessionId ? ['resume', providerSessionId] : []), '--json', '--model', 'gpt-6.1-sol', '-',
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
