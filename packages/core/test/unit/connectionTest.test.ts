import { afterEach, expect, it, vi } from 'vitest';

import { ConnectionService } from '../../src/services/ConnectionService.js';
import type { ConnectionConfig } from '../../src/types/connection.js';

afterEach(() => vi.unstubAllGlobals());

const anthropic = {
  name: 'My Anthropic',
  provider: 'anthropic',
  baseUrl: 'https://anthropic.example.test',
  apiKey: 'test-key',
  model: 'test-model',
} as const;

it.each([
  { label: 'a blank ID', fields: { id: '' } },
  { label: 'no ID', fields: {} },
  { label: 'a saved ID', fields: { id: 'my-anthropic' } },
])('tests an Anthropic connection with $label', async ({ fields }) => {
  const fetch = vi.fn(async () => new Response(
    'event: content_block_delta\n' +
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  ));
  vi.stubGlobal('fetch', fetch);
  const config = { ...anthropic, ...fields } as ConnectionConfig;

  await expect(ConnectionService.testConnection(config, { probeModalities: false }))
    .resolves.toEqual({ success: true, response: 'OK' });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`${anthropic.baseUrl}/v1/messages`, expect.objectContaining({ method: 'POST' }));
  expect(config.id).toBe(fields.id);
});

it('rejects an invalid explicit ID before contacting the provider', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);

  const result = await ConnectionService.testConnection({ ...anthropic, id: 'invalid id' });
  expect(result).toMatchObject({ success: false, error: expect.stringContaining('Connection ID must start') });
  expect(fetch).not.toHaveBeenCalled();
});
