import { PersonaService, type PersonaConfig } from '@syndatis-agent/core/services';

import { notFound } from '../server/http-error.js';

type ChatParams = Record<string, unknown>;

/** Where a persona and its prompt are read from. */
export interface PersonaSource {
  getPersona(id: string): Promise<PersonaConfig | null>;
  loadPromptFile(file: string): Promise<string | null>;
}

const personaService: PersonaSource = {
  getPersona: (id) => PersonaService.getPersona(id),
  loadPromptFile: (file) => PersonaService.loadPromptFromFile(file),
};

/**
 * A chat request naming a persona, completed with what the persona
 * configures: its connection (blank means the server's default), name as the
 * title, system prompt (inline or from its prompt file), MCP servers, native
 * plugins and workflow tools. A field the request carries wins, an empty list
 * included, so a client that picks its own tools keeps them. The persona's
 * `allowedSubagents` are read where the chat is built. An unknown persona is
 * the caller's mistake (404).
 */
export async function withPersonaDefaults(params: ChatParams, source: PersonaSource = personaService): Promise<ChatParams> {
  const personaId = params.personaId;
  if (typeof personaId !== 'string' || !personaId.trim()) return params;
  const persona = await source.getPersona(personaId);
  if (!persona) throw notFound(`Persona '${personaId}' not found.`);
  const prompt = persona.systemPrompt?.trim()
    ? persona.systemPrompt
    : persona.promptFile ? await source.loadPromptFile(persona.promptFile) : null;
  const workflows = (persona.workflows ?? []).filter((w) => w?.workflowId);
  const defaults: ChatParams = {
    ...(persona.connectionId?.trim() ? { connectionId: persona.connectionId.trim() } : {}),
    ...(persona.name ? { title: persona.name } : {}),
    ...(prompt?.trim() ? { systemPrompt: prompt } : {}),
    ...(persona.mcpServers?.length ? { mcpServers: persona.mcpServers } : {}),
    ...(persona.nativePlugins?.length ? { nativePlugins: persona.nativePlugins } : {}),
    ...(workflows.length ? { workflows } : {}),
  };
  const sent = Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
  return { ...defaults, ...sent };
}
