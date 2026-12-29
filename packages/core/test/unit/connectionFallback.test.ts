/**
 * A connection's fallback: it answers from the first failure on, the main
 * connection is tested in the background, and takes over again once it answers.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => ({ path: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => home.path };
});

import type BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { StreamingChunk } from '../../src/classes/LLMExecutor.js';
import { forgetOutages } from '../../src/lib/connection-outages.js';
import { isConnectionUnavailable } from '../../src/lib/provider-errors.js';
import { ConnectionInactiveError, ConnectionService } from '../../src/services/ConnectionService.js';
import { FileService } from '../../src/services/FileService.js';
import type { ConnectionConfig } from '../../src/types/connection.js';

interface Asked { stream?: boolean; model: string; messages: Array<{ role: string; content?: unknown }>; tools?: unknown[] }
type Reply = { status: number; message?: string } | { text: string } | { tool: string } | { cutAfter: string } | 'hang';

/** An OpenAI-compatible server that answers what the test says. */
class FakeModel {
  readonly asked: Asked[] = [];
  reply: Reply | ((body: Asked) => Reply) = { text: 'ok' };
  private server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (part) => { raw += part; });
    req.on('end', () => {
      if (req.method !== 'POST') { res.writeHead(404).end('{}'); return; }
      const body = JSON.parse(raw) as Asked;
      this.asked.push(body);
      const reply = typeof this.reply === 'function' ? this.reply(body) : this.reply;
      if (reply === 'hang') return;
      if ('status' in reply) {
        res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: reply.message ?? 'refused' } }));
        return;
      }
      const message = 'tool' in reply
        ? { role: 'assistant', content: '', tool_calls: [{ index: 0, id: `call_${this.asked.length}`, type: 'function', function: { name: reply.tool, arguments: '{}' } }] }
        : { role: 'assistant', content: 'text' in reply ? reply.text : reply.cutAfter };
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`);
      if ('cutAfter' in reply) { setImmediate(() => res.destroy()); return; }
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool' in reply ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  async listen(): Promise<string> {
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }
  close(): void { this.server.closeAllConnections(); this.server.close(); }
}

let main: FakeModel;
let spare: FakeModel;
const notices: string[] = [];

const save = (id: string, baseUrl: string, over: Partial<ConnectionConfig> = {}) => FileService.saveConnectionConfig(id, {
  id, name: id === 'main' ? 'Main' : 'Spare', provider: 'openai-compatible', baseUrl, model: `${id}-model`, contextWindow: 100_000,
  metadata: { skipCapabilityProbe: true },
  retryPolicy: { maxRetries: 2, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1, useJitter: false }, ...over,
});

async function executorOn(id: string): Promise<BaseLLMExecutor> {
  const executor = (await ConnectionService.createExecutor((await ConnectionService.getConnection(id))!)) as BaseLLMExecutor;
  executor.setInstrumentation({ emit: (event) => { if (event.type === 'executor_notice') notices.push((event.data as { message: string }).message); } });
  executor.setAutoPerformTool(true);
  return executor;
}

/** Real I/O goes on while the timers are fake. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 20_000 && !check(); i++) await new Promise((done) => setImmediate(done));
  expect(check()).toBe(true);
}

beforeEach(async () => {
  home.path = fs.mkdtempSync(path.join(os.tmpdir(), 'connection-fallback-'));
  notices.length = 0;
  main = new FakeModel();
  spare = new FakeModel();
  await save('main', await main.listen(), { fallbackConnectionId: 'spare' });
  await save('spare', await spare.listen());
  spare.reply = { text: 'from the spare' };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  forgetOutages('main');
  forgetOutages('spare');
  main.close();
  spare.close();
  fs.rmSync(home.path, { recursive: true, force: true });
});

describe('answering from the fallback', () => {
  it('switches at the first failure, stays there, and keeps the history, tools and turn', async () => {
    main.reply = { status: 503 };
    spare.reply = (body) => (body.messages.some((m) => m.role === 'tool') ? { text: 'done' } : { tool: 'look' });
    const executor = await executorOn('main');
    const look = vi.fn(async () => 'seen');
    executor.addTool({ name: 'look', description: 'd', parameters: [], executor: look } as never);
    executor.setSystemPrompt('Be brief.');

    const reply = await executor.executeStreaming('go', () => {});

    expect(reply.content).toBe('done');
    expect(look).toHaveBeenCalledTimes(1);
    expect(main.asked).toHaveLength(1);
    expect(spare.asked).toHaveLength(2);
    expect(spare.asked[0].model).toBe('spare-model');
    expect(spare.asked[0].messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining('Be brief.') });
    expect(spare.asked[0].tools).toHaveLength(1);
    expect(executor.getMessages().map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);

    await executor.execute('again');
    expect(main.asked).toHaveLength(1);
    // Told once, not on every request.
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/"Main" is not available \(.*503.*\): its fallback "Spare" answers/);
  });

  it('drops the text of a reply that broke off', async () => {
    main.reply = { cutAfter: 'half an ans' };
    const executor = await executorOn('main');
    const chunks: StreamingChunk[] = [];
    expect((await executor.executeStreaming('go', (chunk) => chunks.push(chunk))).content).toBe('from the spare');
    const reset = chunks.findIndex((chunk) => (chunk as { reset?: boolean }).reset);
    expect(reset).toBeGreaterThan(0);
    expect(chunks.slice(reset).map((chunk) => chunk.delta ?? '').join('')).toBe('from the spare');
  });

  it('a chat already failing uses a fallback set meanwhile', async () => {
    await ConnectionService.updateConnection('main', { fallbackConnectionId: null });
    main.reply = { status: 402, message: 'Payment required' };
    const executor = await executorOn('main');
    await expect(executor.execute('go')).rejects.toThrow(/Payment required/);
    await ConnectionService.updateConnection('main', { fallbackConnectionId: 'spare' });
    expect((await executor.execute('go')).content).toBe('from the spare');
  });

  it('leaves a refusal of the request itself with the main connection', async () => {
    main.reply = { status: 400, message: 'tools[0].name is too long' };
    const executor = await executorOn('main');
    await expect(executor.execute('go')).rejects.toThrow(/too long/);
    expect(spare.asked).toHaveLength(0);
  });

  it('asks the main connection again when the fallback fails too, then names both failures', async () => {
    await ConnectionService.updateConnection('spare', { fallbackConnectionId: 'main' });
    main.reply = { status: 500, message: 'main broke' };
    spare.reply = { status: 429, message: 'slow down' };
    const executor = await executorOn('main');
    await expect(executor.execute('go')).rejects.toMatchObject({
      status: 500, message: expect.stringMatching(/main broke.*its fallback "Spare" failed too: .*slow down/),
    });
    // One quick try and the full policy on the main one; the policy on the spare, which names the main as its own fallback.
    expect(main.asked).toHaveLength(4);
    expect(spare.asked).toHaveLength(3);
  });

  it('Stop reaches a request the fallback is answering', async () => {
    main.reply = { status: 503 };
    spare.reply = 'hang';
    const executor = await executorOn('main');
    const turn = executor.executeStreaming('go', () => {}).then(() => 'answered', () => 'stopped');
    await until(() => spare.asked.length === 1);
    executor.interrupt();
    expect(await turn).toBe('stopped');
    expect(main.asked).toHaveLength(1);
  });

  it('compacts a history too long for the fallback, for the chat as well', async () => {
    await ConnectionService.updateConnection('spare', { contextWindow: 6_000 });
    main.reply = { status: 503 };
    const executor = await executorOn('main');
    const long = Array.from({ length: 12 }, (_, i) => [
      { role: 'user' as const, content: `question ${i} ${'words and more '.repeat(200)}` },
      { role: 'assistant' as const, content: `answer ${i}` },
    ]).flat();
    for (const message of long) executor.addMessage(message);
    expect((await executor.execute('go on')).content).toBe('from the spare');
    const kept = executor.getMessages();
    expect(kept.length).toBeLessThan(long.length);
    expect(kept[0].content).toBe(long[0].content);
    expect(kept.at(-1)?.content).toBe('from the spare');
  });

  it('answers a one-shot request', async () => {
    main.reply = { status: 401, message: 'bad key' };
    const executor = await executorOn('main');
    expect(await executor.requestOneShot('s', 'u')).toBe('from the spare');
    expect(await executor.requestOneShot('s', 'u')).toBe('from the spare');
    expect(main.asked).toHaveLength(1);
  });

  it.each(['anthropic', 'gemini', 'mistral', 'openai'] as const)('takes over from %s, streaming or not', async (provider) => {
    await FileService.saveConnectionConfig('main', { id: 'main', name: 'Main', provider, apiKey: 'k', model: 'x', wireApi: provider === 'openai' ? 'responses' : undefined, fallbackConnectionId: 'spare' });
    const executor = await executorOn('main');
    const down = vi.fn(async () => { throw Object.assign(new Error('overloaded'), { status: 529 }); });
    const inner = executor as unknown as Record<string, unknown>;
    inner.anthropicClient = { messages: { create: down, stream: down } };
    inner.geminiClient = { models: { generateContent: down, generateContentStream: down } };
    inner.mistralClient = { chat: { complete: down, stream: down }, models: { retrieve: down } };
    inner.openai = { responses: { create: down } };
    expect((await executor.executeStreaming('go', () => {})).content).toBe('from the spare');
    expect((await executor.execute('more')).content).toBe('from the spare');
    expect(executor.getMessages().map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(notices).toHaveLength(1);
  });
});

describe('going back to the main connection', () => {
  it('tests it in the background, waiting longer after each failure, and uses it again once it answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    main.reply = { status: 503 };
    const executor = await executorOn('main');
    await executor.execute('one');
    expect(main.asked).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => main.asked.length === 2);
    // The test is not part of the conversation.
    expect(JSON.stringify(main.asked[1].messages)).not.toContain('one');
    await new Promise((done) => setImmediate(done));
    await until(() => vi.getTimerCount() > 0);

    main.reply = { text: 'from the main one' };
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await executor.execute('two')).content).toBe('from the spare');
    expect(main.asked).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(30_000);
    await until(() => main.asked.length === 3);
    for (let i = 0; i < 200; i++) await new Promise((done) => setImmediate(done));
    expect((await executor.execute('three')).content).toBe('from the main one');
    expect(notices.at(-1)).toBe('"Main" answers again and is back in use.');
    // It gets the whole conversation, the spare's answers included.
    expect(main.asked.at(-1)!.messages.map((m) => m.content)).toEqual(expect.arrayContaining(['one', 'from the spare', 'two', 'three']));
  });

  it('another executor on the connection knows of the outage; saving the connection clears it', async () => {
    main.reply = { status: 503 };
    await (await executorOn('main')).execute('go');
    const other = await executorOn('main');
    await other.execute('go');
    expect(main.asked).toHaveLength(1);
    main.reply = { text: 'fixed' };
    await ConnectionService.updateConnection('main', { apiKey: 'new' });
    expect((await other.execute('go')).content).toBe('fixed');
  });
});

describe('a deactivated connection', () => {
  it('runs on its fallback and is not contacted; without a usable one it refuses', async () => {
    await ConnectionService.setConnectionActive('main', false);
    const executor = await executorOn('main');
    expect((await executor.execute('go')).content).toBe('from the spare');
    expect(main.asked).toHaveLength(0);
    expect(notices).toEqual(['"Main" is deactivated: its fallback "Spare" answers.']);
    await ConnectionService.setConnectionActive('spare', false);
    await expect(executorOn('main')).rejects.toThrow(ConnectionInactiveError);
  });

  it('a test of the connection never asks the fallback', async () => {
    main.reply = { status: 401, message: 'bad key' };
    const result = await ConnectionService.testConnection((await ConnectionService.getConnection('main'))!);
    expect(result.success).toBe(false);
    expect(spare.asked).toHaveLength(0);
  });
});

describe('choosing a fallback', () => {
  it('takes another text connection on file, and lets one deleted since stay', async () => {
    await FileService.saveConnectionConfig('cli', { id: 'cli', name: 'Claude', provider: 'claude-code' });
    const set = (fallbackConnectionId: string) => ConnectionService.updateConnection('spare', { fallbackConnectionId });
    await expect(set('spare')).rejects.toThrow(/its own fallback/);
    await expect(set('gone')).rejects.toMatchObject({ status: 400, message: expect.stringContaining("'gone' does not exist") });
    await expect(set('cli')).rejects.toThrow(/not a text connection/);
    await expect(ConnectionService.updateConnection('cli', { fallbackConnectionId: 'main' })).rejects.toThrow(/Only a text connection/);
    await ConnectionService.deleteConnection('spare');
    expect(await ConnectionService.updateConnection('main', { name: 'Renamed' })).toMatchObject({ name: 'Renamed', fallbackConnectionId: 'spare' });
  });

  it('an import drops a fallback that did not come with it', async () => {
    const imported = await ConnectionService.importConnection(JSON.stringify({ id: 'new', name: 'New', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', fallbackConnectionId: 'elsewhere', metadata: { skipCapabilityProbe: true } }));
    expect(imported).not.toHaveProperty('fallbackConnectionId');
  });
});

it('tells an unavailable connection from a refused request', () => {
  const unavailable = [
    { status: 401 }, { status: 402 }, { status: 403, message: 'Forbidden' }, { status: 404, message: 'no such model' }, { status: 429 }, { status: 500 },
    { status: 400, message: 'Your credit balance is too low to access the Anthropic API.' }, { message: 'fetch failed' }, { message: '[STREAM_STALL] timeout' },
  ];
  const refused = [
    { status: 400, message: 'invalid tool schema' }, { status: 403, message: 'flagged by moderation' }, { status: 422, message: 'bad' },
    { status: 500, message: 'Context size has been exceeded.' },
  ];
  expect(unavailable.filter((error) => !isConnectionUnavailable(error))).toEqual([]);
  expect(refused.filter((error) => isConnectionUnavailable(error))).toEqual([]);
});
