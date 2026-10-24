import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as path from 'path';

import { getAbilityRegistry } from '../abilities/AbilityRegistry.js';
import type { Tool } from '../classes/LLMExecutor.js';
import { FileService } from '../services/FileService.js';
import type { AbilityIdentifier, AbilityMapping } from '../types/ability.js';

import type { NativePlugin, NativePluginContext, NativePluginFactory } from './types.js';

export interface NativePluginManifest {
  name: string;
  version?: string;
  description?: string;
  abilities: string[];
  tools: Array<{ name: string; description?: string }>;
}

/**
 * Loads in-process plugins and registers their tools with the
 * global AbilityRegistry the same way MCPClientWrapper does, so
 * workflow states pick up plugin tools by ability with no extra
 * plumbing. Per-plugin JSON config (optional) is read from
 * `~/.synagent/plugins/<name>.json`.
 */
export class NativePluginLoader {
  private plugins = new Map<string, NativePlugin>();
  private toolMap = new Map<string, Tool[]>();
  async loadPlugins(
    factories: NativePluginFactory[],
    env: Readonly<Record<string, string | undefined>> = process.env,
  ): Promise<void> {
    for (const factory of factories) {
      let plugin: NativePlugin;
      try {
        plugin = factory();
      } catch (err) {
        console.error('[NativePluginLoader] factory threw:', err);
        continue;
      }

      if (this.plugins.has(plugin.name)) {
        console.warn(`[NativePluginLoader] Plugin '${plugin.name}' already loaded; skipping duplicate.`);
        continue;
      }

      await this.registerPlugin(plugin, env);
    }
  }

  private async registerPlugin(
    plugin: NativePlugin,
    env: Readonly<Record<string, string | undefined>>,
  ): Promise<void> {
    const config = await loadPluginConfig(plugin.name);
    const ctx: NativePluginContext = { config, env };

    if (plugin.initialize) {
      try {
        await plugin.initialize(ctx);
      } catch (err) {
        console.error(`[NativePluginLoader] initialize failed for '${plugin.name}':`, err);
        return;
      }
    }

    const registry = getAbilityRegistry();

    const abilityMappings: AbilityMapping[] = Object.entries(plugin.abilities).map(
      ([ability, toolNames]) => ({ ability, tools: toolNames }),
    );
    registry.registerServerAbilities(plugin.name, abilityMappings);

    for (const tool of plugin.tools) {
      const toolAbilities: AbilityIdentifier[] = [];
      for (const [ability, toolNames] of Object.entries(plugin.abilities)) {
        if (toolNames.length === 0 || toolNames.includes(tool.name)) {
          toolAbilities.push(ability);
        }
      }
      registry.registerTool(tool, plugin.name, toolAbilities);
    }

    this.plugins.set(plugin.name, plugin);
    this.toolMap.set(plugin.name, [...plugin.tools]);
    console.log(
      `[NativePluginLoader] Loaded '${plugin.name}' — ${plugin.tools.length} tool(s), abilities: ${Object.keys(plugin.abilities).join(', ') || '(none)'}`,
    );
  }

  getToolsForPlugin(name: string): Tool[] | undefined {
    return this.toolMap.get(name);
  }

  /**
   * Lightweight, serialisable view of every loaded plugin —
   * suitable for shipping to the UI so a user can pick which
   * plugins to attach to a chat session.
   */
  listPlugins(): NativePluginManifest[] {
    return Array.from(this.plugins.values()).map(p => ({
      name: p.name,
      version: p.version,
      description: p.description,
      abilities: Object.keys(p.abilities),
      tools: p.tools.map(t => ({ name: t.name, description: t.description })),
    }));
  }

}

export async function loadPluginConfig(pluginName: string): Promise<Record<string, unknown>> {
  const pluginsDir = path.join(FileService.getSynagentDir(), 'plugins');
  const configPath = path.join(pluginsDir, `${pluginName}.json`);
  if (!fs.existsSync(configPath)) return {};
  try {
    const raw = await fsPromises.readFile(configPath, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch (err) {
    console.warn(`[NativePluginLoader] Failed to read config for '${pluginName}' at ${configPath}:`, err);
    return {};
  }
}

let globalLoader: NativePluginLoader | null = null;
let globalInit: Promise<NativePluginLoader> | null = null;

/**
 * Process-singleton loader populated with the built-in plugins.
 * Safe to call from multiple bootstrap sites — the second call
 * returns the same instance instead of re-registering tools.
 */
export async function getNativePluginLoader(): Promise<NativePluginLoader> {
  if (globalLoader) return globalLoader;
  if (!globalInit) {
    globalInit = (async () => {
      const { BUILTIN_PLUGIN_FACTORIES } = await import('./builtin/index.js');
      const loader = new NativePluginLoader();
      await loader.loadPlugins(BUILTIN_PLUGIN_FACTORIES);
      globalLoader = loader;
      return loader;
    })();
  }
  return globalInit;
}

export function resetNativePluginLoader(): void {
  globalLoader = null;
  globalInit = null;
}
