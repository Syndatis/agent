import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BUILTIN_PROFILES, derivePalette } from '@syndatis-agent/core/lib/palette';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '../../src');
const css = readFileSync(join(SRC, 'index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const root = /:root\s*\{([\s\S]*?)\n\}/.exec(css)![1];
const declared = new Map([...root.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
/** The tokens whose value is a color of its own (or holds one), rather than a reference. */
const colorTokens = [...declared].filter(([, value]) => /#[0-9a-f]{3,8}\b|rgba?\(/i.test(value)).map(([name]) => name);

describe('the color tokens', () => {
  it('a derived palette sets every literal color of index.css, and only tokens it declares', () => {
    const derived = Object.keys(derivePalette(BUILTIN_PROFILES[1].seeds).tokens);
    // Left alone on purpose: text on fills the derivation keeps dark enough for white.
    expect(colorTokens.filter((name) => !derived.includes(name))).toEqual(['--text-inverse']);
    expect(derived.filter((name) => !declared.has(name))).toEqual([]);
  });

  it('every custom property a stylesheet or component reads is declared somewhere', () => {
    const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((file) => /\.(css|tsx?)$/.test(file)).map((file) => readFileSync(join(SRC, file), 'utf8'));
    const all = files.join('\n');
    const known = new Set([...all.matchAll(/(--[\w-]+)['"]?\s*(?:as string\s*)?\]?\s*:/g)].map((m) => m[1]));
    const read = new Set([...all.matchAll(/var\((--[\w-]+)\s*\)/g)].map((m) => m[1]));
    expect([...read].filter((name) => !known.has(name))).toEqual([]);
  });
});
