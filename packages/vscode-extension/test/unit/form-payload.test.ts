/**
 * What a configuration form sends. The server merges an edit into what it
 * holds, so a list the user emptied has to be sent empty, or the old one
 * stays and the form says "Saved".
 */
import { describe, expect, it } from 'vitest';

import type { Field } from '../../src/webview/forms/fields';
import { mcpServerFields } from '../../src/webview/forms/mcp-fields';
import { formPayload } from '../../src/webview/forms/payload';

const personaFields: Field[] = [
  { key: 'id', label: 'Id', type: 'text' },
  { key: 'description', label: 'Description', type: 'text' },
  { key: 'mcpServers', label: 'MCP servers', type: 'checkboxes', options: ['fs'] },
  { key: 'nativePlugins', label: 'Native plugins', type: 'checkboxes', options: ['notes'] },
  { key: 'workflows', label: 'Workflows', type: 'workflows' },
];

describe('formPayload', () => {
  it('leaves empty optionals out of a new object', () => {
    expect(formPayload('persona', 'create', { id: 'p', description: '', mcpServers: [] }, personaFields)).toEqual({ id: 'p' });
  });

  it('sends the lists an edit emptied, so the stored ones are replaced', () => {
    const body = formPayload('persona', 'edit', { id: 'p', mcpServers: [], nativePlugins: [] }, personaFields);
    expect(body).toMatchObject({ id: 'p', mcpServers: [], nativePlugins: [], workflows: [] });
  });

  it('keeps the lists an edit did not touch', () => {
    const body = formPayload('persona', 'edit', { id: 'p', mcpServers: ['fs'] }, personaFields);
    expect(body.mcpServers).toEqual(['fs']);
  });

  it('sends the arguments and environment an MCP server edit cleared', () => {
    const fields = mcpServerFields('stdio');
    const body = formPayload('mcpServer', 'edit', { name: 'fs', type: 'stdio', command: 'npx', args: [], env: {} }, fields);
    expect(body).toMatchObject({ args: [], env: {} });
  });

  it('sends a cleared field as null, which the server removes, and leaves the rest out', () => {
    const fields: Field[] = [
      { key: 'id', label: 'Id', type: 'text', lockedInEdit: true },
      { key: 'baseUrl', label: 'Base URL', type: 'text' },
      { key: 'timeout', label: 'Timeout', type: 'number' },
      { key: 'wireApi', label: 'API', type: 'select', options: ['chat', 'responses'] },
      { key: '__modalities', label: 'Input modalities', type: 'info' },
    ];
    const body = formPayload('connection', 'edit', { id: 'c', baseUrl: '', timeout: Number.NaN, wireApi: 'responses' }, fields);
    expect(body).toEqual({ id: 'c', baseUrl: null, timeout: null, wireApi: 'responses' });
  });

  it('keeps a saved key and a persona prompt file when their fields are empty', () => {
    const keyField: Field[] = [{ key: 'apiKey', label: 'API key', type: 'password' }];
    expect(formPayload('connection', 'edit', { id: 'c', apiKey: '' }, keyField)).not.toHaveProperty('apiKey');
    expect(formPayload('connection', 'edit', { id: 'c', apiKey: '********stored-key:c' }, keyField).apiKey).toBe('********stored-key:c');
    const body = formPayload('persona', 'edit', { id: 'p', systemPrompt: '', description: '' }, personaFields.concat({ key: 'systemPrompt', label: 'Prompt', type: 'textarea' }));
    expect(body).not.toHaveProperty('systemPrompt');
    expect(body.description).toBeNull();
  });

  it('removes the fields of the transport an MCP server was switched away from', () => {
    const body = formPayload('mcpServer', 'edit', { name: 'fs', type: 'http', url: 'http://mcp.test/mcp', command: 'npx', args: ['x'] }, mcpServerFields('http'));
    expect(body).toMatchObject({ type: 'http', url: 'http://mcp.test/mcp', headers: {}, command: null, args: null, env: null });
    const back = formPayload('mcpServer', 'edit', { name: 'fs', type: 'stdio', command: 'npx', url: 'http://old' }, mcpServerFields('stdio'));
    expect(back).toMatchObject({ command: 'npx', url: null, headers: null });
  });

  it('sends a cleared connection model as null, which the server removes', () => {
    const fields: Field[] = [{ key: 'model', label: 'Model', type: 'model' }];
    expect(formPayload('connection', 'edit', { id: 'c', model: '' }, fields).model).toBeNull();
    expect(formPayload('connection', 'edit', { id: 'c', model: 'm' }, fields).model).toBe('m');
    expect(formPayload('connection', 'create', { id: 'c', model: '' }, fields)).not.toHaveProperty('model');
  });
});
