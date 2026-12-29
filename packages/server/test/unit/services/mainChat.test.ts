import { describe, expect, test } from 'vitest';

import { isMainChat, MAIN_CHAT_PLUGINS, MAIN_CHAT_PROMPT, resumedMainChatPrompt, withMainChatDefaults } from '../../../src/services/main-chat.js';

describe('main chat defaults', () => {
  test('a project chat gets a shell, git, the web and a prompt, whatever the client listed', () => {
    const params = withMainChatDefaults({ allowAllSubagents: true, nativePlugins: ['knowledge-base', 'file-system'] });
    expect(params.nativePlugins).toEqual(expect.arrayContaining([...MAIN_CHAT_PLUGINS]));
    expect(params.nativePlugins).toContain('shell-exec');
    expect(params.systemPrompt).toBe(MAIN_CHAT_PROMPT);
  });

  test('a prompt and plugins the client chose are kept', () => {
    const params = withMainChatDefaults({ allowAllSubagents: true, nativePlugins: ['custom'], systemPrompt: 'Mine' });
    expect(params.systemPrompt).toBe('Mine');
    expect(params.nativePlugins).toContain('custom');
  });

  test('a resumed chat gets the current instructions unless the client wrote its own', () => {
    expect(resumedMainChatPrompt("You are the main chat of one of the user's projects: an older text")).toBe(MAIN_CHAT_PROMPT);
    expect(resumedMainChatPrompt(undefined)).toBe(MAIN_CHAT_PROMPT);
    expect(resumedMainChatPrompt('Mine')).toBe('Mine');
  });

  test('other chats are left as they are', () => {
    for (const params of [
      { nativePlugins: ['file-system'] },
      { allowAllSubagents: true, personaId: 'researcher' },
      { allowAllSubagents: true, selfImprovementWorker: true },
      { allowAllSubagents: true, reflectionOf: 'sess_1' },
    ]) {
      expect(isMainChat(params)).toBe(false);
      expect(withMainChatDefaults(params)).toBe(params);
    }
  });
});
