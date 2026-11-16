import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CodexAppServer } from '../../../src/services/agent/codex-app-server.js';
import { claudeAuthJson } from '../../../src/services/agent/status.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agent-process-')); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
function fake(body: string) {
  const file = join(dir, 'fake.cjs'); writeFileSync(file, '#!/usr/bin/env node\n' + body, { mode: 0o700 }); return file;
}
test('initializes once, correlates concurrent requests and forwards notifications', async () => {
  const client = new CodexAppServer(fake(`
let initialized = false;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if(m.method === 'initialize') console.log(JSON.stringify({id:m.id,result:{}}));
  else if(m.method === 'initialized') initialized = true;
  else { console.log(JSON.stringify({id:m.id,result:{method:m.method, initialized}})); console.log(JSON.stringify({method:'notice',params:{done:true}})); }
});`));
  const notice = vi.fn(); client.onNotification(notice);
  try {
    expect(await Promise.all([client.request('first'), client.request('second')])).toEqual([{ method: 'first', initialized: true }, { method: 'second', initialized: true }]);
    await vi.waitFor(() => expect(notice).toHaveBeenCalledWith('notice', { done: true }));
  } finally { await client.close(); }
  await expect(client.request('after')).rejects.toThrow('closed');
});
test('a timed-out request kills and reaps its process', async () => {
  const client = new CodexAppServer(fake(`require('node:readline').createInterface({input:process.stdin}).on('line', line => { const m=JSON.parse(line); if(m.method==='initialize') console.log(JSON.stringify({id:m.id,result:{}})); });`));
  const pid = (client as any).child.pid;
  await expect(client.request('hang', {}, { timeoutMs: 30 })).rejects.toThrow('timed out');
  await client.close();
  expect(() => process.kill(pid, 0)).toThrow();
});
test('Claude auth JSON is parsed without forwarding output', async () => {
  vi.stubEnv('SYNDATIS_CLAUDE_BIN', fake(`process.stdout.write(JSON.stringify({loggedIn:true,subscriptionType:'max'}));`));
  expect(await claudeAuthJson()).toEqual({ loggedIn: true, subscriptionType: 'max' });
});
