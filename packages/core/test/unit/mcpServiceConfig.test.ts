import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { McpService } from '../../src/services/McpService';

const server = { name: 'files', type: 'stdio' as const, command: 'npx', args: ['-y', 'x'], env: { TOKEN: 'secret' } };

describe('McpService config file', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-config-'));
    file = path.join(dir, 'mcp.json');
    // Never the real ~/.synagent/mcp.json.
    vi.spyOn(McpService, 'getMcpConfigPath').mockReturnValue(file);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a save is private (0600), round-trips, and leaves no temp file behind', async () => {
    fs.writeFileSync(file, JSON.stringify({ servers: [] }), { mode: 0o644 });
    await McpService.saveConfig({ servers: [server] });
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(await McpService.loadConfig()).toEqual({ servers: [server] });
    expect(fs.readdirSync(dir)).toEqual(['mcp.json']);
  });

  test('concurrent saves each publish a complete private file without sharing temporary files', async () => {
    const configs = Array.from({ length: 12 }, (_, i) => ({ servers: [{ ...server, name: `files-${i}` }] }));
    const results = await Promise.allSettled(configs.map((config) => McpService.saveConfig(config)));
    expect(results.map((result) => result.status)).toEqual(configs.map(() => 'fulfilled'));
    expect(configs).toContainEqual(await McpService.loadConfig());
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['mcp.json']);
  });

  test('a config without a "servers" array is refused and left as it was', async () => {
    const cursorStyle = JSON.stringify({ mcpServers: { files: { command: 'npx' } } });
    fs.writeFileSync(file, cursorStyle);
    await expect(McpService.loadConfig()).rejects.toThrow(/no "servers" array \(found keys mcpServers\).*left untouched/);
    await expect(McpService.listServers()).rejects.toThrow(/no "servers" array/);
    expect(fs.readFileSync(file, 'utf8')).toBe(cursorStyle);

    fs.writeFileSync(file, '{"servers": {"files": {}}}');
    await expect(McpService.createServer(server)).rejects.toThrow(/no "servers" array/);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"servers": {"files": {}}}');
  });

  test('a file with nothing in it reads as empty, and a missing one is created', async () => {
    fs.writeFileSync(file, '{}');
    expect(await McpService.loadConfig()).toEqual({ servers: [] });
    fs.writeFileSync(file, 'null');
    expect(await McpService.loadConfig()).toEqual({ servers: [] });
    fs.rmSync(file);
    expect(await McpService.loadConfig()).toEqual({ servers: [] });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ servers: [] });
  });

  test('a failed write leaves the previous config byte for byte', async () => {
    await McpService.saveConfig({ servers: [server] });
    const before = fs.readFileSync(file, 'utf8');
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
    await expect(McpService.saveConfig({ servers: [] })).rejects.toThrow(/Failed to save MCP configuration: ENOSPC/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.readdirSync(dir)).toEqual(['mcp.json']);
  });

  test('a failure while writing the temp file preserves the original and cleans up', async () => {
    await McpService.saveConfig({ servers: [server] });
    const before = fs.readFileSync(file, 'utf8');
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, 'writeFile').mockRejectedValueOnce(new Error('ENOSPC during write'));
      return handle;
    });
    await expect(McpService.saveConfig({ servers: [] })).rejects.toThrow(/ENOSPC during write/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.readdirSync(dir)).toEqual(['mcp.json']);
  });

  test.skipIf(process.platform === 'win32')('a symlinked config keeps its link; the target is replaced', async () => {
    const real = path.join(dir, 'dotfiles-mcp.json');
    fs.writeFileSync(real, JSON.stringify({ servers: [] }));
    fs.symlinkSync(real, file);
    await McpService.createServer(server);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, 'utf8')).servers).toEqual([server]);
  });
  test('an update keeps the fields it leaves out and removes the ones it sends as null', async () => {
    await McpService.saveConfig({ servers: [{ ...server, abilities: { 'file:read': ['read'] } }] });
    const updated = await McpService.updateServer('files', { args: ['-y', 'y'], env: null });
    expect(updated).toEqual({ name: 'files', type: 'stdio', command: 'npx', args: ['-y', 'y'], abilities: { 'file:read': ['read'] } });
    expect((await McpService.getServer('files'))).not.toHaveProperty('env');
  });

  test('a switch between stdio and a remote transport drops the old transport\'s fields', async () => {
    await McpService.saveConfig({ servers: [server] });
    const remote = await McpService.updateServer('files', { type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } });
    expect(remote).toEqual({ name: 'files', type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } });

    // http -> sse is still remote: url and headers stay.
    expect(await McpService.updateServer('files', { type: 'sse' })).toMatchObject({ type: 'sse', url: 'https://mcp.example.com/mcp' });

    const local = await McpService.updateServer('files', { type: 'stdio', command: 'node', args: ['server.js'] });
    expect(local).toEqual({ name: 'files', type: 'stdio', command: 'node', args: ['server.js'] });
    expect(await McpService.getServer('files')).toEqual(local);
  });
});
