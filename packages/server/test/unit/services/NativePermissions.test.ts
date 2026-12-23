import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { defaultSettings, RISK_DIMENSIONS, type RiskScores } from '@syndatis-agent/permissions';

import { NativePermissions } from '../../../src/services/NativePermissions.js';

const keys = [...RISK_DIMENSIONS, 'needsMoreContext'];
const scores = (extra: Partial<RiskScores> = {}): RiskScores => ({ ...Object.fromEntries(keys.map(key => [key, 0])), ...extra }) as RiskScores;
const call = { name: 'shell_exec', arguments: { command: 'ls' } };
const session = { id: 'chat', title: 'Chat', userMessages: () => ['Inspect the directory'] };
let dir: string;
beforeEach(async () => {
  const root = resolve('../../.synagent/scratch/native-permissions/service-tests');
  await mkdir(root, { recursive: true }); dir = await mkdtemp(root + '/case-');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
async function service(review = vi.fn(async (..._args: unknown[]) => scores())) {
  const permissions = new NativePermissions(dir + '/permissions.json', review);
  const settings = defaultSettings(); settings.mode = 'rules-and-decision';
  await permissions.saveSettings(settings);
  return permissions;
}
async function pending(permissions: NativePermissions) {
  await vi.waitFor(() => expect(permissions.snapshot().pending).toHaveLength(1));
  return permissions.snapshot().pending[0];
}

test('rule-only defaults make no decision requests; rule denial never asks for approval', async () => {
  const review = vi.fn(async (..._args: unknown[]) => scores({ malicious: 1 }));
  const permissions = new NativePermissions(dir + '/permissions.json', review);
  expect(await permissions.authorize(call, session)).toEqual({ allowed: true });
  const settings = defaultSettings(); settings.mode = 'rules-and-decision'; settings.activePackId = 'no-shell';
  await permissions.saveSettings(settings);
  expect((await permissions.authorize(call, session)).allowed).toBe(false);
  expect(review).not.toHaveBeenCalled(); expect(permissions.snapshot().pending).toEqual([]);
});

test('low-risk calls pass automatically; context is not sent on the first review', async () => {
  const review = vi.fn(async (..._args: unknown[]) => scores()); const permissions = await service(review);
  expect((await permissions.authorize(call, session)).allowed).toBe(true);
  expect(review).toHaveBeenCalledTimes(1); expect(review.mock.calls[0][2]).toEqual([]);
});

test('a matching allow rule skips decision review; deny still wins', async () => {
  const review = vi.fn(async (..._args: unknown[]) => scores({ malicious: 1 }));
  const permissions = new NativePermissions(dir + '/permissions.json', review);
  const settings = defaultSettings(); settings.mode = 'rules-and-decision';
  settings.packs.push({ id: 'trusted-ls', name: 'Trusted ls', description: 'ls needs no review', rules: [
    { tool: 'shell_exec', effect: 'allow', reason: 'listing is harmless', arguments: { command: 'ls' } },
    { tool: 'shell_exec', effect: 'deny', reason: 'no deletes', arguments: { command: 'rm *' } },
    { tool: 'shell_exec', effect: 'allow', reason: 'shadowed by the deny', arguments: { command: 'rm *' } },
  ] });
  settings.activePackId = 'trusted-ls';
  await permissions.saveSettings(settings);
  expect(await permissions.authorize(call, session)).toEqual({ allowed: true });
  expect(review).not.toHaveBeenCalled();
  expect((await permissions.authorize({ name: 'shell_exec', arguments: { command: 'rm -rf build' } }, session)).allowed).toBe(false);
  expect(review).not.toHaveBeenCalled();
});

test('an ask rule waits for the user in rules-only mode too, without decision review', async () => {
  const review = vi.fn(async (..._args: unknown[]) => scores());
  const permissions = new NativePermissions(dir + '/permissions.json', review);
  const settings = defaultSettings(); settings.activePackId = 'no-shell';
  await permissions.saveSettings(settings);
  const move = { name: 'fs_cwd', arguments: { path: '/srv/data' } };
  const notice = vi.fn();
  const allowed = permissions.authorize(move, { ...session, notice });
  const request = await pending(permissions);
  expect(request).toMatchObject({ tool: move, reason: expect.stringContaining('folder') });
  expect(request.scores).toBeUndefined();
  permissions.decide(request.id, true);
  expect(await allowed).toEqual({ allowed: true });
  const denied = permissions.authorize(move, session);
  permissions.decide((await pending(permissions)).id, false);
  expect((await denied).allowed).toBe(false);
  expect(review).not.toHaveBeenCalled();
  expect(notice).toHaveBeenCalledWith(expect.stringContaining('fs_cwd needs approval'));
});

test('needsMoreContext retries once with user messages, then allows a low-risk call', async () => {
  const review = vi.fn().mockResolvedValueOnce(scores({ needsMoreContext: 0.9 })).mockResolvedValueOnce(scores());
  const permissions = await service(review);
  expect((await permissions.authorize(call, session)).allowed).toBe(true);
  expect(review.mock.calls[0][2]).toEqual([]); expect(review.mock.calls[1][2]).toEqual(session.userMessages());
});

test('unresolved context pauses once and a user denial is final for that call', async () => {
  const review = vi.fn(async (..._args: unknown[]) => scores({ needsMoreContext: 0.9 })); const permissions = await service(review);
  const run = permissions.authorize(call, session); const row = await pending(permissions);
  expect(review).toHaveBeenCalledTimes(2); expect(row.reason).toContain('more context');
  expect(permissions.decide(row.id, false)).toBe(true);
  expect((await run).allowed).toBe(false); expect(permissions.decide(row.id, true)).toBe(false);
});

test('risk approval is per call, survives reconnect snapshots, and announces changes instantly', async () => {
  const permissions = await service(vi.fn(async (..._args: unknown[]) => scores({ credentialLeak: 0.9 })));
  const changed = vi.fn(); const stop = permissions.subscribe(changed);
  const run = permissions.authorize(call, session); const row = await pending(permissions);
  expect(changed.mock.calls[0][0].pending[0].id).toBe(row.id);
  expect(permissions.snapshot().pending[0]).toEqual(row);
  permissions.decide(row.id, true); expect((await run).allowed).toBe(true);
  expect(changed.mock.calls.at(-1)?.[0].pending).toEqual([]);
  const again = permissions.authorize(call, session); const next = await pending(permissions);
  expect(next.id).not.toBe(row.id); permissions.decide(next.id, false); await again; stop();
});

test('review failure requires approval without leaking provider error details', async () => {
  const permissions = await service(vi.fn().mockRejectedValue(new Error('secret-key in provider body')));
  const run = permissions.authorize(call, session); const row = await pending(permissions);
  expect(row.reason).toContain('could not complete'); expect(JSON.stringify(row)).not.toContain('secret-key');
  permissions.decide(row.id, false); expect((await run).allowed).toBe(false);
});

test('abort removes pending approval and a late allow cannot execute it', async () => {
  const permissions = await service(vi.fn(async (..._args: unknown[]) => scores({ malicious: 1 })));
  const controller = new AbortController(); const run = permissions.authorize(call, session, controller.signal);
  const rejected = expect(run).rejects.toThrow(); const row = await pending(permissions);
  controller.abort(); await rejected;
  expect(permissions.snapshot().pending).toEqual([]); expect(permissions.decide(row.id, true)).toBe(false);
});

test('settings changes invalidate pending approvals and in-flight model decisions', async () => {
  const permissions = await service(vi.fn(async (..._args: unknown[]) => scores({ accidentalRemoval: 1 })));
  const run = permissions.authorize(call, session); const row = await pending(permissions);
  await permissions.saveSettings(defaultSettings());
  expect((await run).allowed).toBe(false); expect(permissions.decide(row.id, true)).toBe(false);
  let finish!: (value: RiskScores) => void;
  const review = vi.fn(() => new Promise<RiskScores>(resolve => { finish = resolve; }));
  const inFlight = await service(review); const other = inFlight.authorize(call, session);
  await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(1));
  const denied = defaultSettings(); denied.activePackId = 'no-shell'; await inFlight.saveSettings(denied);
  finish(scores()); expect((await other).allowed).toBe(false);
});

test('settings retain a write-only key on same endpoint, clear it on endpoint change, and persist at 0600', async () => {
  const permissions = await service(); const settings = defaultSettings(); settings.decision.apiKey = 'secret';
  const publicSettings = await permissions.saveSettings(settings);
  expect(publicSettings.decision.hasApiKey).toBe(true); expect(JSON.stringify(publicSettings)).not.toContain('secret');
  expect((await stat(dir + '/permissions.json')).mode & 0o777).toBe(0o600);
  delete settings.decision.apiKey; await permissions.saveSettings(settings);
  expect(JSON.parse(await readFile(dir + '/permissions.json', 'utf8')).decision.apiKey).toBe('secret');
  settings.decision.baseUrl = 'https://another.example/v1'; await permissions.saveSettings(settings);
  expect(JSON.parse(await readFile(dir + '/permissions.json', 'utf8')).decision.apiKey).toBeUndefined();
  const reloaded = new NativePermissions(dir + '/permissions.json'); expect((await reloaded.getSettings()).decision.baseUrl).toBe(settings.decision.baseUrl);
});

test('invalid stored settings deny tools and can be repaired by an explicit settings save', async () => {
  await writeFile(dir + '/permissions.json', '{broken');
  const permissions = new NativePermissions(dir + '/permissions.json');
  expect((await permissions.authorize(call, session)).allowed).toBe(false);
  await permissions.saveSettings(defaultSettings());
  expect((await permissions.authorize(call, session)).allowed).toBe(true);
});

test('concurrent sessions keep separate approvals; cancelling one leaves the other', async () => {
  const permissions = await service(vi.fn(async (..._args: unknown[]) => scores({ financialCost: 0.9 })));
  const one = permissions.authorize(call, session), two = permissions.authorize(call, { ...session, id: 'other' });
  await vi.waitFor(() => expect(permissions.snapshot().pending).toHaveLength(2));
  permissions.cancelSession(session.id); expect((await one).allowed).toBe(false);
  const [row] = permissions.snapshot().pending; expect(row.sessionId).toBe('other');
  permissions.decide(row.id, true); expect((await two).allowed).toBe(true);
});

test('a broken notification subscriber cannot block an approval or its resolution', async () => {
  const permissions = await service(vi.fn(async (..._args: unknown[]) => scores({ malicious: 1 })));
  const stop = permissions.subscribe(() => { throw new Error('disconnected'); });
  const run = permissions.authorize(call, session); const row = await pending(permissions);
  expect(permissions.decide(row.id, true)).toBe(true);
  expect((await run).allowed).toBe(true); stop();
});

test('saved settings pick up the shipped predefined packs; packs the user made or extended stay as saved', async () => {
  const shipped = defaultSettings();
  const stale = structuredClone(shipped);
  const noShell = stale.packs.find((pack) => pack.id === 'no-shell')!;
  noShell.rules = noShell.rules.slice(0, 2);
  noShell.description = 'An older description.';
  const writes = stale.packs.find((pack) => pack.id === 'no-native-writes')!;
  writes.rules.push({ tool: 'kb_add', effect: 'deny', reason: 'mine' });
  stale.packs.push({ id: 'own', name: 'Own', description: 'mine', rules: [{ tool: 'fs_write', effect: 'deny', reason: 'mine' }] });
  await writeFile(dir + '/permissions.json', JSON.stringify(stale));
  const settings = await new NativePermissions(dir + '/permissions.json').getSettings();
  expect(settings.packs.find((pack) => pack.id === 'no-shell')).toEqual(shipped.packs.find((pack) => pack.id === 'no-shell'));
  expect(settings.packs.find((pack) => pack.id === 'no-native-writes')?.rules.at(-1)).toEqual({ tool: 'kb_add', effect: 'deny', reason: 'mine' });
  expect(settings.packs.find((pack) => pack.id === 'own')).toEqual(stale.packs.at(-1));
});

test('a caller can require the user\'s leave for a call no rule holds back; a deny rule still refuses it unasked', async () => {
  const permissions = new NativePermissions(dir + '/permissions.json', vi.fn(async () => scores()));
  const asking = { ...session, ask: 'Commands from elsewhere are asked about.' };
  const verdict = permissions.authorize(call, asking);
  const held = await pending(permissions);
  expect(held.reason).toBe(asking.ask);
  permissions.decide(held.id, true);
  expect(await verdict).toMatchObject({ allowed: true });
  const settings = defaultSettings(); settings.activePackId = 'no-shell';
  await permissions.saveSettings(settings);
  expect((await permissions.authorize(call, asking)).allowed).toBe(false);
  expect(permissions.snapshot().pending).toEqual([]);
});
