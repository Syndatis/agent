import { describe, expect, test } from 'vitest';

import { appendBuiltinGuidance } from '../../src/services/builtin-guidance.js';
import { appendConnectionGuidance, CONNECTION_GUIDANCE, CONNECTION_GUIDANCE_TAG } from '../../src/services/connection-guidance.js';
import { STORAGE_GUIDANCE } from '../../src/services/storage-guidance.js';

describe('the shipped rules', () => {
  test('are all added, once each, after the prompt they are given', () => {
    const once = appendBuiltinGuidance('BASE');
    expect(once).toBe(`BASE\n\n${STORAGE_GUIDANCE}\n\n${CONNECTION_GUIDANCE}`);
    expect(appendBuiltinGuidance(once)).toBe(once);
    expect(appendBuiltinGuidance('')).toBe(`${STORAGE_GUIDANCE}\n\n${CONNECTION_GUIDANCE}`);
  });

  test('a prompt that carries one of them gets only the other', () => {
    expect(appendBuiltinGuidance(`BASE\n\n${STORAGE_GUIDANCE}`)).toBe(appendBuiltinGuidance('BASE'));
    expect(appendBuiltinGuidance(CONNECTION_GUIDANCE).split(CONNECTION_GUIDANCE_TAG)).toHaveLength(2);
  });

  test('the connection block forbids going around a limit and says to queue', () => {
    expect(appendConnectionGuidance('')).toBe(CONNECTION_GUIDANCE);
    expect(CONNECTION_GUIDANCE).toMatch(/NEVER create, copy or repoint a model connection/);
    expect(CONNECTION_GUIDANCE).toMatch(/QUEUE the work/);
  });
});
