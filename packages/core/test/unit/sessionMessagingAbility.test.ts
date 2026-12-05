/**
 * A workflow state asks for the messaging tool by declaring the ability: it
 * gets session_send_message with `session:message`, and nothing widens for a
 * state that does not.
 */
import { describe, expect, it } from 'vitest';

import { getAbilityRegistry } from '../../src/abilities/AbilityRegistry.js';
import { NativePluginLoader } from '../../src/plugins/NativePluginLoader.js';
import { BUILTIN_PLUGIN_FACTORIES } from '../../src/plugins/builtin/index.js';

const loader = new NativePluginLoader();

describe('the session:message ability', () => {
  it('gives a state that declares session:message the session_send_message tool', async () => {
    await loader.loadPlugins(BUILTIN_PLUGIN_FACTORIES, {});
    const tools = getAbilityRegistry().getToolsForAbility('session:message').map((entry) => entry.tool.name);
    expect(tools).toContain('session_send_message');
  });

  it('withholds session_send_message from a state without the ability', async () => {
    await loader.loadPlugins(BUILTIN_PLUGIN_FACTORIES, {});
    const fileTools = getAbilityRegistry().getToolsForAbility('file:read').map((entry) => entry.tool.name);
    expect(fileTools).not.toContain('session_send_message');
  });
});
