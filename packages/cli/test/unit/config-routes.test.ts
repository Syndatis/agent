import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { configId } from '../../src/lib/config-ids';
import { ServerClient } from '../../src/lib/server-client';

interface Sent {
  path: string;
  method: string;
  body?: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function serve(answers: Record<string, () => Response>): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/sessions')) return jsonResponse({ sessionCookie: 'sid=1' });
    const path = url.replace('http://agent.test', '');
    const method = init?.method ?? 'GET';
    sent.push({ path, method, ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}) });
    const answer = answers[`${method} ${path}`];
    if (!answer) throw new Error(`unexpected ${method} ${path}`);
    return answer();
  }));
  return sent;
}

const client = () => new ServerClient({ baseUrl: 'http://agent.test', apiKey: 'k' });
const notFound = () => jsonResponse({ error: 'not found' }, 404);

describe('connections through the server', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('creates, updates, activates, duplicates and deletes over /api/connections', async () => {
    const connection: ConnectionConfig = { id: 'local-abc123', name: 'Local', provider: 'ollama', model: 'llama' };
    const sent = serve({
      'GET /api/connections': () => jsonResponse({ connections: [connection] }),
      'POST /api/connections': () => jsonResponse({ connection }, 201),
      'PUT /api/connections/local-abc123': () => jsonResponse({ connection: { ...connection, model: 'qwen' } }),
      'PUT /api/connections/local-abc123/active': () => jsonResponse({ connection: { ...connection, active: false } }),
      'POST /api/connections/local-abc123/duplicate': () => jsonResponse({ connection: { ...connection, id: 'copy' } }, 201),
      'DELETE /api/connections/local-abc123': () => new Response(null, { status: 204 }),
      'POST /api/connections/test': () => jsonResponse({ success: true, modalities: { image: true } }),
      'GET /api/connections/local-abc123/export': () => jsonResponse({ json: '{"id":"local-abc123"}' }),
      'POST /api/connections/import': () => jsonResponse({ connection }, 201),
    });
    const c = client();
    await expect(c.listConnectionConfigs()).resolves.toEqual([connection]);
    await c.createConnection(connection);
    await expect(c.updateConnection('local-abc123', { model: 'qwen' })).resolves.toMatchObject({ model: 'qwen' });
    await expect(c.setConnectionActive('local-abc123', false)).resolves.toMatchObject({ active: false });
    await expect(c.duplicateConnection('local-abc123', 'Copy')).resolves.toMatchObject({ id: 'copy' });
    await expect(c.deleteConnection('local-abc123')).resolves.toBe(true);
    await expect(c.testConnection(connection)).resolves.toMatchObject({ success: true });
    await expect(c.exportConnection('local-abc123')).resolves.toBe('{"id":"local-abc123"}');
    await c.importConnection('{"id":"x"}');
    expect(sent.find((s) => s.path.endsWith('/active'))?.body).toEqual({ active: false });
    expect(sent.find((s) => s.path.endsWith('/duplicate'))?.body).toEqual({ newName: 'Copy' });
    expect(sent.find((s) => s.path === '/api/connections/import')?.body).toEqual({ json: '{"id":"x"}' });
  });

  it('reads "no such connection" as null or false, not as an error', async () => {
    serve({
      'GET /api/connections/gone': notFound,
      'PUT /api/connections/gone': notFound,
      'PUT /api/connections/gone/active': notFound,
      'DELETE /api/connections/gone': notFound,
      'POST /api/connections/gone/duplicate': notFound,
    });
    const c = client();
    await expect(c.findConnection('gone')).resolves.toBeNull();
    await expect(c.updateConnection('gone', {})).resolves.toBeNull();
    await expect(c.setConnectionActive('gone', true)).resolves.toBeNull();
    await expect(c.deleteConnection('gone')).resolves.toBe(false);
    await expect(c.duplicateConnection('gone')).resolves.toBeNull();
  });

  it('still fails on other errors', async () => {
    serve({ 'GET /api/connections/x': () => jsonResponse({ error: 'disk full' }, 507) });
    await expect(client().findConnection('x')).rejects.toThrow('disk full');
  });
});

describe('personas through the server', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('creates with a prompt, edits, reads the prompt, duplicates and deletes over /api/personas', async () => {
    const persona = { id: 'reviewer-abc123', name: 'Reviewer', connectionId: '' };
    const sent = serve({
      'GET /api/personas': () => jsonResponse({ personas: [persona] }),
      'GET /api/personas/reviewer-abc123': () => jsonResponse({ persona }),
      'POST /api/personas': () => jsonResponse({ persona }, 201),
      'PUT /api/personas/reviewer-abc123': () => jsonResponse({ persona }),
      'GET /api/personas/reviewer-abc123/prompt': () => jsonResponse({ prompt: 'Review carefully.' }),
      'GET /api/personas/none/prompt': notFound,
      'POST /api/personas/reviewer-abc123/duplicate': () => jsonResponse({ persona: { ...persona, id: 'copy' } }, 201),
      'DELETE /api/personas/reviewer-abc123': () => new Response(null, { status: 204 }),
      'DELETE /api/personas/none': notFound,
    });
    const c = client();
    await expect(c.listPersonaConfigs()).resolves.toEqual([persona]);
    await expect(c.findPersona('reviewer-abc123')).resolves.toEqual(persona);
    await c.createPersona({ ...persona, systemPrompt: 'Review carefully.' });
    await c.updatePersona('reviewer-abc123', { description: '', connectionId: '' });
    await expect(c.getPersonaPrompt('reviewer-abc123')).resolves.toBe('Review carefully.');
    await expect(c.getPersonaPrompt('none')).resolves.toBeNull();
    await expect(c.duplicatePersona('reviewer-abc123')).resolves.toMatchObject({ id: 'copy' });
    await expect(c.deletePersona('reviewer-abc123')).resolves.toBe(true);
    await expect(c.deletePersona('none')).resolves.toBe(false);
    expect(sent.find((s) => s.method === 'POST' && s.path === '/api/personas')?.body).toMatchObject({ systemPrompt: 'Review carefully.' });
    // An emptied field is sent empty, so the server clears it rather than keeping the old value.
    expect(sent.find((s) => s.method === 'PUT')?.body).toEqual({ description: '', connectionId: '' });
  });
});

describe('configId', () => {
  it('makes the slug-and-hash ids core makes', () => {
    expect(configId('My Local Model!', 0)).toMatch(/^my-local-model-[0-9a-f]{6}$/);
    expect(configId('x', 1)).not.toBe(configId('x', 2));
    expect(() => configId('  ')).toThrow('name is required');
  });
});
