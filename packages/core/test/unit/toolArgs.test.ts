import { describe, expect, test } from 'vitest';

import { flag } from '../../src/plugins/builtin/tool-args.js';

describe('flag', () => {
  test('reads booleans, numbers and the words models send for them', () => {
    for (const yes of [true, 1, 2, 'true', 'TRUE', ' yes ', 'on', '1']) expect(flag(yes), String(yes)).toBe(true);
    for (const no of [false, 0, 'false', 'No', 'off', '0']) expect(flag(no), String(no)).toBe(false);
  });

  test('leaves anything else to the caller\'s default', () => {
    for (const other of [undefined, null, '', 'maybe', NaN, {}, []]) expect(flag(other), String(other)).toBeUndefined();
  });
});
