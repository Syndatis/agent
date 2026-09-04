import type { Tool } from '../classes/LLMExecutor.js';
import type { AbilityIdentifier } from '../types/ability.js';

export interface NativePluginContext {
  config: Record<string, unknown>;
  env: Readonly<Record<string, string | undefined>>;
}

export interface NativePlugin {
  name: string;
  version?: string;
  description?: string;
  abilities: Record<AbilityIdentifier, string[]>;
  tools: Tool[];
  initialize?(ctx: NativePluginContext): Promise<void> | void;
}

export type NativePluginFactory = () => NativePlugin;
