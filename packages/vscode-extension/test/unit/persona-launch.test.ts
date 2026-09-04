/**
 * Tests for the persona → chat-session mapping.
 *
 * This exists because of a real regression: the launcher used to copy a few
 * fields off the persona and forgot `nativePlugins` and `workflows`, so a
 * Coder++ chat started up with nothing but its browser tools and told the
 * user its file tools "are not available in this session". The failure is
 * invisible from the launcher's side — the chat opens, the model answers,
 * and only its behaviour is wrong — so it needs pinning here.
 */
import { describe, expect, test } from 'vitest';

import type { PersonaConfig } from '../../src/api/types';
import { chatParamsFromPersona } from '../../src/commands/launch';

/** A persona shaped like Coder++, the one the regression was found on. */
function coderPlusPlus(over: Partial<PersonaConfig> = {}): PersonaConfig {
  return {
    id: 'coder-plus-plus',
    name: 'Coder++',
    description: 'A coder that uses native tools + the councils',
    connectionId: 'stepfun-3-7-platform-j0etbc',
    mcpServers: ['Playwright'],
    nativePlugins: ['web-access', 'file-system', 'shell-exec', 'code-structure', 'project-notes'],
    workflows: [
      { workflowId: 'coding-council', pinnedParams: { maxTurns: 6 } },
      { workflowId: 'research-council' },
    ],
    ...over,
  };
}

describe('chatParamsFromPersona', () => {
  test('carries every tool source the persona declares', () => {
    const params = chatParamsFromPersona(coderPlusPlus());

    // The regression: these two were dropped while mcpServers came through,
    // leaving a chat with only its browser tools.
    expect(params.nativePlugins).toEqual([
      'web-access',
      'file-system',
      'shell-exec',
      'code-structure',
      'project-notes',
    ]);
    expect(params.workflows?.map((w) => w.workflowId)).toEqual([
      'coding-council',
      'research-council',
    ]);
    expect(params.mcpServers).toEqual(['Playwright']);
  });

  test('preserves pinned workflow params', () => {
    const params = chatParamsFromPersona(coderPlusPlus());
    expect(params.workflows?.[0].pinnedParams).toEqual({ maxTurns: 6 });
  });

  test('identifies the persona so it stays out of its own subagent list', () => {
    const params = chatParamsFromPersona(coderPlusPlus());
    expect(params.personaId).toBe('coder-plus-plus');
    expect(params.title).toBe('Coder++');
  });

  test('passes the persona connection through', () => {
    const params = chatParamsFromPersona(coderPlusPlus());
    expect(params.connectionId).toBe('stepfun-3-7-platform-j0etbc');
  });

  test('omits a blank connection so the server uses its default', () => {
    // The shipped persona definitions use `connectionId: ""` to mean unset.
    expect(chatParamsFromPersona(coderPlusPlus({ connectionId: '' })).connectionId).toBeUndefined();
    expect(chatParamsFromPersona(coderPlusPlus({ connectionId: '  ' })).connectionId).toBeUndefined();
    expect(
      chatParamsFromPersona(coderPlusPlus({ connectionId: undefined })).connectionId,
    ).toBeUndefined();
  });

  test('omits empty collections rather than sending []', () => {
    const params = chatParamsFromPersona({
      id: 'bare',
      name: 'Bare',
      mcpServers: [],
      nativePlugins: [],
      workflows: [],
    });
    expect(params.mcpServers).toBeUndefined();
    expect(params.nativePlugins).toBeUndefined();
    expect(params.workflows).toBeUndefined();
  });

  test('drops malformed workflow entries instead of sending them on', () => {
    const params = chatParamsFromPersona(
      coderPlusPlus({
        workflows: [{ workflowId: '' }, { workflowId: 'code-researcher' }],
      }),
    );
    expect(params.workflows?.map((w) => w.workflowId)).toEqual(['code-researcher']);
  });

  test('applies the resolved system prompt and project directory', () => {
    const params = chatParamsFromPersona(coderPlusPlus(), {
      systemPrompt: 'You are a coder.',
      projectDirectory: '/devel/project',
    });
    expect(params.systemPrompt).toBe('You are a coder.');
    expect(params.projectDirectory).toBe('/devel/project');
  });

  test('omits an absent prompt or project directory', () => {
    const params = chatParamsFromPersona(coderPlusPlus());
    expect('systemPrompt' in params).toBe(false);
    expect('projectDirectory' in params).toBe(false);
  });

  test('always produces a chat session', () => {
    expect(chatParamsFromPersona(coderPlusPlus()).type).toBe('chat');
  });
});
