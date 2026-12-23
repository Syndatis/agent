import { describe, expect, test } from 'vitest';

import { BUILTIN_PROFILES, contrast, DEFAULT_PROFILE_ID, derivePalette, normalizeHex, profileTokens, readSeeds, type PaletteSeeds } from '../../src/lib/palette.js';

const seeds = (changes: Partial<PaletteSeeds> = {}): PaletteSeeds => ({ ...BUILTIN_PROFILES[1].seeds, ...changes });

/** Seeds nobody would pick, where a naive derivation loses its text. */
const AWKWARD: Array<[string, PaletteSeeds]> = [
  ['all mid grey, light', { mode: 'light', accent: '#808080', sidebar: '#808080', background: '#808080', surface: '#808080', text: '#808080', success: '#808080', warning: '#808080', error: '#808080', info: '#808080' }],
  ['all mid grey, dark', { mode: 'dark', accent: '#808080', sidebar: '#808080', background: '#808080', surface: '#808080', text: '#808080', success: '#808080', warning: '#808080', error: '#808080', info: '#808080' }],
  ['white on white', { mode: 'light', accent: '#ffffff', sidebar: '#ffffff', background: '#ffffff', surface: '#ffffff', text: '#ffffff', success: '#ffffff', warning: '#ffff00', error: '#ffffff', info: '#ffffff' }],
  ['black on black', { mode: 'dark', accent: '#000000', sidebar: '#000000', background: '#000000', surface: '#000000', text: '#000000', success: '#000000', warning: '#000000', error: '#000000', info: '#000000' }],
  ['a light surface called dark', { mode: 'dark', accent: '#ffcc00', sidebar: '#ffe9a8', background: '#ffffff', surface: '#fafafa', text: '#111111', success: '#00ff00', warning: '#ffff00', error: '#ff0000', info: '#0000ff' }],
];

const TEXT_TOKENS = ['--text-primary', '--text-strong', '--text-secondary', '--text-quiet-link', '--text-muted', '--primary-dark', '--error-text', '--success-text', '--warning-text', '--info'];
const SURFACES = ['--bg-app', '--bg-primary', '--bg-secondary', '--bg-tertiary', '--bg-hover', '--bg-active', '--bg-user-bubble'];
const RAIL_TEXT = ['--text-sidebar-strong', '--text-sidebar', '--text-sidebar-soft', '--text-sidebar-dim', '--text-sidebar-muted', '--text-sidebar-faint', '--text-sidebar-error'];

describe('derivePalette', () => {
  const cases: Array<[string, PaletteSeeds]> = [...BUILTIN_PROFILES.map((p): [string, PaletteSeeds] => [p.name, p.seeds]), ...AWKWARD];

  test.each(cases)('%s: every text token reads at 4.5:1 where it is used', (_name, given) => {
    const { tokens } = derivePalette(given);
    const failures: string[] = [];
    const check = (text: string, background: string, ratio = 4.5) => {
      const got = contrast(tokens[text], tokens[background]);
      if (got < ratio) failures.push(`${text} ${tokens[text]} on ${background} ${tokens[background]}: ${got.toFixed(2)}`);
    };
    for (const text of TEXT_TOKENS) for (const surface of SURFACES) check(text, surface);
    for (const text of RAIL_TEXT) for (const surface of ['--bg-sidebar', '--bg-sidebar-raised']) check(text, surface);
    check('--on-primary', '--primary');
    check('--primary-dark', '--primary-light');
    check('--error-text', '--error-bg');
    check('--success-text', '--success-bg');
    check('--warning-text', '--warning-light');
    check('--info', '--info-light');
    check('--text-placeholder', '--bg-primary', 3);
    for (const fill of ['--secondary', '--secondary-light', '--secondary-end', '--danger', '--alert-bg']) {
      if (contrast('#ffffff', tokens[fill]) < 4.5) failures.push(`white on ${fill} ${tokens[fill]}`);
    }
    expect(failures).toEqual([]);
  });

  test('writes only colors and shadows it formatted itself', () => {
    for (const [, given] of cases) {
      for (const value of Object.values(derivePalette(given).tokens)) {
        expect(value).toMatch(/^(#[0-9a-f]{6}|rgba\([\d., ]+\)|[\d px]+(#[0-9a-f]{6}|rgba\([\d., ]+\))(, [\d px]+rgba\([\d., ]+\))*)$/);
      }
    }
  });

  test('the shipped profiles need no correction, and one that does says what was changed', () => {
    for (const profile of BUILTIN_PROFILES) expect(derivePalette(profile.seeds).adjustments, profile.name).toEqual([]);
    const { adjustments, tokens } = derivePalette(seeds({ mode: 'dark', text: '#333333' }));
    expect(adjustments).toEqual([{ color: 'text', from: '#333333', to: tokens['--text-primary'], reason: 'too faint on the surfaces' }]);
  });

  test('the default profile overrides nothing; the same colors under another id do', () => {
    const syndatis = BUILTIN_PROFILES.find((p) => p.id === DEFAULT_PROFILE_ID)!;
    expect(profileTokens(syndatis)).toEqual({ mode: 'light', tokens: {}, adjustments: [] });
    expect(Object.keys(profileTokens({ id: 'copy', seeds: syndatis.seeds }).tokens).length).toBeGreaterThan(60);
  });
});

describe('readSeeds', () => {
  test('takes hex colors under known names and drops the rest', () => {
    const read = readSeeds({ ...seeds(), accent: '#ABC', extra: 'url(x)', mode: 'dark' });
    expect(read.seeds).toEqual({ ...seeds(), mode: 'dark', accent: '#aabbcc' });
  });

  test.each(['red', 'var(--x)', '#12345', '#ffffff; background: url(//evil)', 'rgb(1,2,3)', 42, {}])('refuses %j as a color', (accent) => {
    expect(readSeeds({ ...seeds(), accent }).error).toMatch(/accent/);
  });

  test('says which color is missing, and is not fooled by inherited names', () => {
    const { text: _text, ...rest } = seeds();
    expect(readSeeds(rest).error).toBe('The color "text" is missing.');
    expect(readSeeds(Object.create(seeds())).error).toMatch(/missing/);
    expect(readSeeds('#fff').error).toBeTruthy();
    expect(readSeeds([seeds()]).error).toBeTruthy();
  });

  test('a missing mode is read off the surface, and missing status colors take defaults', () => {
    const read = readSeeds({ accent: '#7aa2f7', sidebar: '#16161e', background: '#1a1b26', surface: '#1f2335', text: '#c0caf5' });
    expect(read.seeds?.mode).toBe('dark');
    expect(normalizeHex(read.seeds!.success)).toBe(read.seeds!.success);
  });
});
