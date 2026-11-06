import * as fs from 'fs';
import { randomUUID } from 'node:crypto';
import * as path from 'path';

import { redactUrl, TRANSPORT_NAMES, transportKindOf } from '../lib/mcp-transport.js';
import type { McpConfig, McpServerConfig, McpServerValidation } from '../types/mcp.js';

import { FileService } from './FileService.js';

/**
 * Service for managing MCP server configurations stored in
 * ~/.synagent/mcp.json (standard Cursor format).
 *
 * Ported from the electron-app ipcHandlers.ts inline implementation
 * as part of the Phase 1b server-parity work — lives in core so the
 * HTTP server, CLI, and any other consumer can share one implementation.
 */
export class McpService {
  static getMcpConfigPath(): string {
    return path.join(FileService.getSynagentDir(), 'mcp.json');
  }

  // ===== config file I/O =====

  static async loadConfig(): Promise<McpConfig> {
    const configPath = this.getMcpConfigPath();

    if (!fs.existsSync(configPath)) {
      const defaultConfig: McpConfig = { servers: [] };
      await this.saveConfig(defaultConfig);
      return defaultConfig;
    }

    let parsed: McpConfig | null;
    try {
      const content = await fs.promises.readFile(configPath, 'utf-8');
      parsed = JSON.parse(content) as McpConfig | null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to load MCP configuration: ${message}`);
    }
    // Nothing in it to lose: read as empty, written properly by the next save.
    if (parsed === null || (typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 0)) {
      return { servers: [] };
    }
    // Anything else without a `servers` array is refused like a syntax error,
    // and left as it is: this used to overwrite it with an empty config, so one
    // bad edit (a Cursor-style `mcpServers` map, say) lost every server and env.
    if (typeof parsed !== 'object' || !Array.isArray(parsed.servers)) {
      const found = typeof parsed !== 'object' || Array.isArray(parsed)
        ? (Array.isArray(parsed) ? 'an array' : typeof parsed)
        : `keys ${Object.keys(parsed).join(', ')}`;
      throw new Error(
        `Failed to load MCP configuration: ${configPath} has no "servers" array (found ${found}). ` +
        'It was left untouched; fix it, or move it away to start from an empty configuration.',
      );
    }
    return parsed;
  }

  /**
   * Written to a private temp file beside the config and renamed over it, so a
   * crash or a full disk leaves the previous config whole, and the file is
   * 0600 like every other registry here (it carries each server's `env`).
   * Through a symlink, the link's target is replaced, not the link.
   */
  static async saveConfig(config: McpConfig): Promise<void> {
    const configPath = this.getMcpConfigPath();
    const dir = path.dirname(configPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const target = await fs.promises.realpath(configPath).catch(() => configPath);
    const tmp = `${target}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.promises.open(tmp, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(config, null, 2), 'utf-8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.promises.rename(tmp, target);
    } catch (error) {
      await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to save MCP configuration: ${message}`);
    }
  }

  // ===== CRUD =====

  static async listServers(): Promise<McpServerConfig[]> {
    const config = await this.loadConfig();
    return config.servers;
  }

  static async listServerNames(): Promise<string[]> {
    const servers = await this.listServers();
    return servers.map((s) => s.name);
  }

  static async getServer(name: string): Promise<McpServerConfig | null> {
    if (!name || typeof name !== 'string') {
      throw new Error('Server name is required and must be a string');
    }
    const config = await this.loadConfig();
    return config.servers.find((s) => s.name === name) ?? null;
  }

  static async createServer(serverConfig: McpServerConfig): Promise<McpServerConfig> {
    const validation = this.validateServerConfig(serverConfig);
    if (!validation.isValid) {
      throw new Error(`Server validation failed: ${validation.errors.join(', ')}`);
    }

    const config = await this.loadConfig();
    if (config.servers.some((s) => s.name === serverConfig.name)) {
      throw new Error(`MCP server with name '${serverConfig.name}' already exists`);
    }

    config.servers.push(serverConfig);
    await this.saveConfig(config);
    return serverConfig;
  }

  static async updateServer(
    name: string,
    updates: Partial<McpServerConfig>,
  ): Promise<McpServerConfig | null> {
    if (!name || typeof name !== 'string') {
      throw new Error('Server name is required and must be a string');
    }

    const config = await this.loadConfig();
    const idx = config.servers.findIndex((s) => s.name === name);
    if (idx === -1) return null;

    const merged = { ...config.servers[idx], ...updates };

    const validation = this.validateServerConfig(merged);
    if (!validation.isValid) {
      throw new Error(`Server validation failed: ${validation.errors.join(', ')}`);
    }

    if (updates.name && updates.name !== name && config.servers.some((s) => s.name === updates.name)) {
      throw new Error(`Cannot rename server: MCP server with name '${updates.name}' already exists`);
    }

    config.servers[idx] = merged;
    await this.saveConfig(config);
    return merged;
  }

  static async deleteServer(name: string): Promise<boolean> {
    if (!name || typeof name !== 'string') {
      throw new Error('Server name is required and must be a string');
    }
    const config = await this.loadConfig();
    const idx = config.servers.findIndex((s) => s.name === name);
    if (idx === -1) return false;

    config.servers.splice(idx, 1);
    await this.saveConfig(config);
    return true;
  }

  static async duplicateServer(name: string, newName?: string): Promise<McpServerConfig | null> {
    if (!name || typeof name !== 'string') {
      throw new Error('Server name is required and must be a string');
    }

    const config = await this.loadConfig();
    const existing = config.servers.find((s) => s.name === name);
    if (!existing) return null;

    const targetName = newName ?? `${name}-copy`;
    if (config.servers.some((s) => s.name === targetName)) {
      throw new Error(`Cannot duplicate server: MCP server with name '${targetName}' already exists`);
    }

    const duplicated: McpServerConfig = {
      ...existing,
      name: targetName,
      metadata: {
        ...existing.metadata,
        duplicated: true,
        originalName: name,
        duplicatedAt: new Date().toISOString(),
      },
    };

    config.servers.push(duplicated);
    await this.saveConfig(config);
    return duplicated;
  }

  // ===== validation =====

  static validateServerConfig(config: unknown): McpServerValidation {
    const errors: string[] = [];

    if (!config || typeof config !== 'object') {
      errors.push('Configuration must be an object');
      return { isValid: false, errors };
    }

    const server = config as Record<string, unknown>;

    if (!server.name || typeof server.name !== 'string' || server.name.trim() === '') {
      errors.push('Server name is required and must be a non-empty string');
    }

    const kind = transportKindOf(server.type);
    if (kind === null) {
      errors.push(`Unknown transport '${String(server.type)}'; use one of ${TRANSPORT_NAMES.join(', ')}`);
    } else if (kind === 'stdio') {
      if (!server.command || typeof server.command !== 'string' || server.command.trim() === '') {
        errors.push('Command is required and must be a non-empty string');
      }
    } else {
      if (!server.url || typeof server.url !== 'string' || server.url.trim() === '') {
        errors.push(`A URL is required for an ${kind} server`);
      } else if (!server.url.includes('${')) {
        // A URL built from placeholders is checked when it is expanded, at connect time.
        let parsed: URL | undefined;
        try {
          parsed = new URL(server.url);
        } catch {
          errors.push(`URL is not valid: ${redactUrl(server.url)}`);
        }
        if (parsed && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          errors.push(`URL must be http or https, not ${parsed.protocol}`);
        }
      }
    }

    if (server.headers !== undefined) {
      if (typeof server.headers !== 'object' || server.headers === null || Array.isArray(server.headers)) {
        errors.push('Headers must be an object if provided');
      } else if (Object.values(server.headers as Record<string, unknown>).some((v) => typeof v !== 'string')) {
        errors.push('All header values must be strings');
      }
    }

    if (server.args !== undefined) {
      if (!Array.isArray(server.args)) {
        errors.push('Args must be an array if provided');
      } else if ((server.args as unknown[]).some((arg) => typeof arg !== 'string')) {
        errors.push('All arguments must be strings');
      }
    }

    if (server.env !== undefined && (typeof server.env !== 'object' || server.env === null)) {
      errors.push('Environment variables must be an object if provided');
    }

    if (
      server.capabilities !== undefined &&
      (typeof server.capabilities !== 'object' || server.capabilities === null)
    ) {
      errors.push('Capabilities must be an object if provided');
    }

    if (
      server.metadata !== undefined &&
      (typeof server.metadata !== 'object' || server.metadata === null)
    ) {
      errors.push('Metadata must be an object if provided');
    }

    return { isValid: errors.length === 0, errors };
  }
}
