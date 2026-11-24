/**
 * What a chat asked a coding agent to run on — "an Astra xHigh session" —
 * resolved against the models the CLI reports. The catalog below is the
 * Codex listing as the server discovered it on 2026-09-29.
 */
import type { ExecutorModelCatalog } from '@syndatis-agent/session-view';

import { resolveCodingModel, resolveDelegateModel } from '../../../src/services/coding/models.js';

const all = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const codex: ExecutorModelCatalog = {
  defaultModel: 'gpt-6-sol',
  efforts: all,
  models: [
    { id: 'gpt-6-astra', name: 'GPT-6-Astra', efforts: all },
    { id: 'gpt-6-sol', name: 'GPT-6-Sol', efforts: all },
    { id: 'gpt-6-luna', name: 'GPT-6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', efforts: all },
  ],
};
const resolve = (model?: string, effort?: string, catalog = codex) => resolveCodingModel('codex', model, effort, async () => catalog);

test('a short name, a display name or an id finds the model, and the effort is spelled the CLI\'s way', async () => {
  expect(await resolve('astra', 'xHigh')).toEqual({ ok: true, model: 'gpt-6-astra', effort: 'xhigh' });
  expect(await resolve('GPT-6-Astra', 'x-high')).toEqual({ ok: true, model: 'gpt-6-astra', effort: 'xhigh' });
  expect(await resolve('gpt-6-luna')).toEqual({ ok: true, model: 'gpt-6-luna' });
});

test('several matches take the CLI\'s first (its newest) and say so', async () => {
  expect(await resolve('sol')).toEqual({ ok: true, model: 'gpt-6-sol', note: expect.stringContaining('gpt-5.6-sol') });
});

test('an unknown model goes through as a custom id with a note; a delegation, which relays a model\'s wording, refuses it naming the choices', async () => {
  expect(await resolve('nova')).toEqual({ ok: true, model: 'nova', note: expect.stringContaining('custom model id') });
  // Its effort is still checked, against the CLI's general levels.
  expect(await resolve('nova', 'bogus')).toMatchObject({ ok: false });
  expect(await resolveCodingModel('codex', 'nova', undefined, async () => codex, { unknownModel: 'refuse' }))
    .toEqual({ ok: false, error: expect.stringContaining('gpt-6-astra, gpt-6-sol') });
});

test('an effort the model lacks is refused, naming the choices', async () => {
  expect(await resolve('luna', 'ultra')).toEqual({ ok: false, error: expect.stringContaining('low, medium, high, xhigh, max') });
});

test('an effort alone is checked against the default model; nothing asked, nothing resolved', async () => {
  expect(await resolve(undefined, 'MAX')).toEqual({ ok: true, effort: 'max' });
  expect(await resolve()).toEqual({ ok: true });
});

test('without a catalog, a name passes through as a custom id', async () => {
  expect(await resolve('my-model', 'high', { models: [], efforts: [] })).toEqual({ ok: true, model: 'my-model', effort: 'high' });
});

/** The Codex listing on 2026-11-17, newest first, with the server's default. */
const codex62: ExecutorModelCatalog = {
  defaultModel: 'gpt-6.2-sol',
  efforts: all,
  models: [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts: all },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', efforts: all },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', efforts: all },
    { id: 'gpt-6-astra', name: 'GPT-6-Astra', efforts: all },
    { id: 'gpt-6-luna', name: 'GPT-6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ],
};
const delegate = (model?: string, effort?: string, catalog = codex62) => resolveDelegateModel('codex', model, effort, async () => catalog);

test('a delegation that names nothing runs the default model at high; "astra" is the newest Astra, also at high', async () => {
  expect(await delegate()).toEqual({ ok: true, effort: 'high' });
  expect(await delegate('astra')).toEqual({ ok: true, model: 'gpt-6.2-astra', effort: 'high', note: expect.stringContaining('gpt-6-astra') });
  expect(await delegate('astra', 'xHigh')).toMatchObject({ ok: true, model: 'gpt-6.2-astra', effort: 'xhigh' });
});

test('the delegate default never refuses a run, and a named effort or model still can', async () => {
  const lowOnly: ExecutorModelCatalog = { ...codex62, models: [{ id: 'gpt-6-mini', name: 'GPT-6-Mini', efforts: ['low'] }] };
  expect(await delegate('mini', undefined, lowOnly)).toEqual({ ok: true, model: 'gpt-6-mini' });
  expect(await delegate('mini', 'high', lowOnly)).toMatchObject({ ok: false });
  expect(await delegate('nova')).toEqual({ ok: false, error: expect.stringContaining('gpt-6.2-sol, gpt-6.2-astra') });
  // Claude Code has no delegate default: its own default effort runs.
  expect(await resolveDelegateModel('claude-code', undefined, undefined, async () => codex62)).toEqual({ ok: true });
});
