import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetAbilityRegistry, getAbilityRegistry } from '../../src/abilities/AbilityRegistry.js';
import type { Tool } from '../../src/classes/LLMExecutor.js';
import { NativePluginLoader, resetNativePluginLoader } from '../../src/plugins/NativePluginLoader.js';
import type { NativePlugin, NativePluginContext } from '../../src/plugins/types.js';

function makeTool(name: string, executor: Tool['executor'] = async () => '{}'): Tool {
  return { name, description: name, parameters: [], executor };
}

describe('NativePluginLoader', () => {
  beforeEach(() => {
    resetAbilityRegistry();
    resetNativePluginLoader();
  });

  afterEach(() => {
    resetAbilityRegistry();
    resetNativePluginLoader();
  });

  it('registers each plugin tool against its declared abilities', async () => {
    const loader = new NativePluginLoader();
    const factory = (): NativePlugin => ({
      name: 'demo',
      abilities: {
        'internet:search': ['search_a'],
        'internet:fetch': ['fetch_a'],
      },
      tools: [makeTool('search_a'), makeTool('fetch_a')],
    });

    await loader.loadPlugins([factory]);

    const reg = getAbilityRegistry();
    const searchTools = reg.getToolsForAbility('internet:search');
    const fetchTools = reg.getToolsForAbility('internet:fetch');
    expect(searchTools.map(t => t.tool.name)).toEqual(['search_a']);
    expect(fetchTools.map(t => t.tool.name)).toEqual(['fetch_a']);
    expect(reg.getToolsForServer('demo')).toHaveLength(2);
  });

  it('treats an empty ability tool-list as "all of this plugin\'s tools"', async () => {
    const loader = new NativePluginLoader();
    const factory = (): NativePlugin => ({
      name: 'broad',
      abilities: { 'internet:search': [] },
      tools: [makeTool('one'), makeTool('two')],
    });

    await loader.loadPlugins([factory]);

    const tools = getAbilityRegistry().getToolsForAbility('internet:search');
    expect(tools.map(t => t.tool.name).sort()).toEqual(['one', 'two']);
  });

  it('passes config and env to initialize and skips tools when initialize throws', async () => {
    const loader = new NativePluginLoader();
    let seen: NativePluginContext | undefined;
    const ok = (): NativePlugin => ({
      name: 'ok',
      abilities: { 'x:y': ['t'] },
      tools: [makeTool('t')],
      initialize(ctx) {
        seen = ctx;
      },
    });
    const bad = (): NativePlugin => ({
      name: 'bad',
      abilities: { 'x:y': ['nope'] },
      tools: [makeTool('nope')],
      initialize() {
        throw new Error('boom');
      },
    });

    await loader.loadPlugins([ok, bad], { CUSTOM_VAR: 'value' });

    expect(seen?.env.CUSTOM_VAR).toBe('value');
    expect(seen?.config).toEqual({});
    const tools = getAbilityRegistry().getToolsForAbility('x:y');
    expect(tools.map(t => t.tool.name)).toEqual(['t']);
  });

  it('skips duplicate factories', async () => {
    const loader = new NativePluginLoader();
    const keep = (): NativePlugin => ({
      name: 'keep',
      abilities: { 'a:b': ['k'] },
      tools: [makeTool('k')],
    });
    await loader.loadPlugins([keep, keep]);

    expect(loader.getToolsForPlugin('keep')).toHaveLength(1);
  });
});
