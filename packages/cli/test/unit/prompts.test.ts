import { describe, expect, it } from 'vitest';

import { collectParams } from '../../src/commands/session';
import { coerce, parseParamValue } from '../../src/lib/prompts';

describe('parseParamValue', () => {
  it('parses a value by its declared type', () => {
    expect(parseParamValue('number', ' 42 ')).toBe(42);
    expect(parseParamValue('boolean', 'yes')).toBe(true);
    expect(parseParamValue('boolean', 'false')).toBe(false);
    expect(parseParamValue('object', '{"a":1}')).toEqual({ a: 1 });
    expect(parseParamValue('array', '[1, "b"]')).toEqual([1, 'b']);
    // A string stays a string, even when it looks like a number.
    expect(parseParamValue('string', '007')).toBe('007');
    expect(parseParamValue('projectDirectory', '/work/checkout')).toBe('/work/checkout');
  });

  it('names the type when the value is not one', () => {
    expect(() => parseParamValue('number', 'ten')).toThrow('expected a number');
    expect(() => parseParamValue('boolean', 'maybe')).toThrow('expected true or false');
    expect(() => parseParamValue('object', '[1]')).toThrow('expected a JSON object');
    expect(() => parseParamValue('array', '{"a":1}')).toThrow('expected a JSON array');
    expect(() => parseParamValue('object', '{a:1}')).toThrow('expected a JSON object');
  });

  it('coerces a value with no declared type', () => {
    expect(parseParamValue(undefined, 'true')).toBe(true);
    expect(parseParamValue(undefined, '3.5')).toBe(3.5);
    expect(coerce('free text')).toBe('free text');
  });
});

describe('session --workflow parameters', () => {
  const config: Parameters<typeof collectParams>[0] = {
    inputParameters: [
      { name: 'cfg', type: 'object' },
      { name: 'files', type: 'array' },
      { name: 'dry', type: 'boolean' },
      { name: 'label', type: 'string' },
      { name: 'depth', type: 'number', required: true },
    ],
  };

  it('sends --param values as the type the workflow declares, as `run` does', async () => {
    const values = await collectParams(config, {
      headless: true,
      param: ['cfg={"a":1}', 'files=["x.ts"]', 'dry=true', 'label=123', 'depth=2', 'extra=7'],
    });
    expect(values).toEqual({ cfg: { a: 1 }, files: ['x.ts'], dry: true, label: '123', depth: 2, extra: 7 });
  });

  it('refuses a --param that is not of its type, and a missing required one when headless', async () => {
    await expect(collectParams(config, { headless: true, param: ['depth=deep'] })).rejects.toThrow('--param depth: expected a number');
    await expect(collectParams(config, { headless: true, param: [] })).rejects.toThrow('missing required parameter(s): depth');
  });
});
