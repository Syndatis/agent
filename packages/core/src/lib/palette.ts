/**
 * Color profiles: a handful of seed colors, and the full set of design tokens
 * (packages/desktop/src/index.css) worked out from them. Pure and free of Node
 * imports, so the server checks a model's palettes with the code the client
 * paints them with.
 *
 * A profile stores seeds only. Every token value comes out of `derivePalette`,
 * which writes nothing but `#rrggbb` / `rgba(…)` it formatted itself.
 */

export type PaletteMode = 'light' | 'dark';

export const SEED_COLORS = [
  'accent', 'sidebar', 'background', 'surface', 'text', 'success', 'warning', 'error', 'info',
] as const;
export type SeedColor = (typeof SEED_COLORS)[number];

/** The seeds without which there is no palette; the rest default by mode. */
export const REQUIRED_SEED_COLORS: readonly SeedColor[] = ['accent', 'sidebar', 'background', 'surface', 'text'];

export type PaletteSeeds = { mode: PaletteMode } & Record<SeedColor, string>;

export interface ColorProfile {
  id: string;
  name: string;
  description?: string;
  seeds: PaletteSeeds;
  /** Ships with the app: it can be used and copied, not changed or deleted. */
  builtin?: boolean;
}

/** A seed the derivation could not use as given, and what it used instead. */
export interface PaletteAdjustment {
  color: SeedColor;
  from: string;
  to: string;
  reason: string;
}

export interface DerivedPalette {
  mode: PaletteMode;
  /** CSS custom property (with its `--`) → value. */
  tokens: Record<string, string>;
  adjustments: PaletteAdjustment[];
}

/** The profile that is index.css itself: it overrides nothing. */
export const DEFAULT_PROFILE_ID = 'syndatis';

const SEMANTIC: Record<PaletteMode, Record<'success' | 'warning' | 'error' | 'info', string>> = {
  light: { success: '#1f7a46', warning: '#8a5a10', error: '#c0392b', info: '#2a6aa8' },
  dark: { success: '#5cc48a', warning: '#e0a94a', error: '#f0857a', info: '#74b0e8' },
};

export const BUILTIN_PROFILES: readonly ColorProfile[] = [
  {
    id: DEFAULT_PROFILE_ID, name: 'Syndatis', description: 'White and blue-grey with the brand orange.', builtin: true,
    seeds: { mode: 'light', accent: '#fd7d24', sidebar: '#1d323e', background: '#f3f5f8', surface: '#ffffff', text: '#1f2a30', success: '#1f7a46', warning: '#b7791f', error: '#c0392b', info: '#34586f' },
  },
  {
    id: 'syndatis-dark', name: 'Syndatis Dark', description: 'The brand orange on dark slate.', builtin: true,
    seeds: { mode: 'dark', accent: '#fd8a3a', sidebar: '#0f1a21', background: '#131e25', surface: '#1a2830', text: '#e3eaee', ...SEMANTIC.dark },
  },
  {
    id: 'graphite', name: 'Graphite', description: 'Neutral dark grey with a cool blue accent.', builtin: true,
    seeds: { mode: 'dark', accent: '#6ea8fe', sidebar: '#141517', background: '#18191c', surface: '#212327', text: '#e6e7ea', ...SEMANTIC.dark },
  },
  {
    id: 'forest', name: 'Forest', description: 'Warm paper with deep green.', builtin: true,
    seeds: { mode: 'light', accent: '#3f8f5f', sidebar: '#1f3a2d', background: '#f4f5ef', surface: '#fdfdf9', text: '#232b25', ...SEMANTIC.light },
  },
  {
    id: 'harbor', name: 'Harbor', description: 'Crisp white and navy with a blue accent.', builtin: true,
    seeds: { mode: 'light', accent: '#2f7de1', sidebar: '#14284b', background: '#f1f5fb', surface: '#ffffff', text: '#1b2537', ...SEMANTIC.light },
  },
  {
    id: 'plum', name: 'Plum', description: 'Soft lilac greys and a violet accent.', builtin: true,
    seeds: { mode: 'light', accent: '#8a5cd6', sidebar: '#33234d', background: '#f6f4fa', surface: '#ffffff', text: '#2a2433', ...SEMANTIC.light },
  },
];

// ---- color arithmetic ----------------------------------------------------

type Rgb = readonly [number, number, number];

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** `#abc` / `#AABBCC` as `#aabbcc`; undefined for anything else. */
export function normalizeHex(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  if (!HEX.test(text)) return undefined;
  return text.length === 4 ? `#${[...text.slice(1)].map((c) => c + c).join('')}` : text;
}

const parse = (hex: string): Rgb => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as unknown as Rgb;
const format = (rgb: readonly number[]): string =>
  `#${rgb.map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0')).join('')}`;

/** `amount` of `b` over `a` (0 = a, 1 = b). */
function mix(a: string, b: string, amount: number): string {
  const [x, y] = [parse(a), parse(b)];
  return format(x.map((c, i) => c + (y[i] - c) * amount));
}

const alpha = (hex: string, opacity: number): string => `rgba(${parse(hex).join(', ')}, ${opacity})`;

/** WCAG relative luminance, 0–1. */
export function luminance(hex: string): number {
  const [r, g, b] = parse(hex).map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio, 1–21. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const lowest = (color: string, backgrounds: readonly string[]): number =>
  Math.min(...backgrounds.map((background) => contrast(color, background)));

/** The nearest color to `color`, toward `pole`, whose contrast on every background reaches `ratio`. */
function readable(color: string, backgrounds: readonly string[], ratio: number, pole: string): string {
  if (lowest(color, backgrounds) >= ratio) return color;
  for (let step = 1; step < 50; step++) {
    const candidate = mix(color, pole, step / 50);
    if (lowest(candidate, backgrounds) >= ratio) return candidate;
  }
  return pole;
}

const WHITE = '#ffffff';
const BLACK = '#000000';
/** Body text: WCAG AA. */
const TEXT = 4.5;
/** Placeholders and other hints that are never the only copy of something. */
const HINT = 3;

/**
 * Surfaces stay clear of the mid-tones: no text color reads on both a mid
 * grey and the hover and active shades around it.
 */
const LIGHT_SURFACE_FLOOR = 0.6;
const DARK_SURFACE_CEILING = 0.05;

function clampSurface(color: string, mode: PaletteMode): string {
  const ok = (c: string) => (mode === 'light' ? luminance(c) >= LIGHT_SURFACE_FLOOR : luminance(c) <= DARK_SURFACE_CEILING);
  const pole = mode === 'light' ? WHITE : BLACK;
  for (let step = 0; step < 50; step++) {
    const candidate = mix(color, pole, step / 50);
    if (ok(candidate)) return candidate;
  }
  return pole;
}

/** Ink for a filled control: a near-black or white tinted by the fill, whichever reads better. */
function inkOn(fill: string): string {
  const dark = mix(fill, BLACK, 0.84);
  return contrast(dark, fill) >= contrast(WHITE, fill) ? readable(dark, [fill], TEXT, BLACK) : WHITE;
}

// ---- derivation ----------------------------------------------------------

export function derivePalette(seeds: PaletteSeeds): DerivedPalette {
  const { mode } = seeds;
  const dark = mode === 'dark';
  /** Where a color goes to stand out more from the surfaces. */
  const pole = dark ? WHITE : BLACK;
  const adjustments: PaletteAdjustment[] = [];
  const settle = (color: SeedColor, to: string, reason: string): string => {
    if (to !== seeds[color]) adjustments.push({ color, from: seeds[color], to, reason });
    return to;
  };

  const surfaceReason = dark ? 'too light for a dark profile' : 'too dark for a light profile';
  const surface = settle('surface', clampSurface(seeds.surface, mode), surfaceReason);
  const app = settle('background', clampSurface(seeds.background, mode), surfaceReason);

  const shade = (amount: number) => mix(surface, seeds.text, amount);
  const secondary = shade(dark ? 0.035 : 0.035);
  const tertiary = shade(dark ? 0.09 : 0.08);
  const hover = shade(dark ? 0.07 : 0.07);
  const active = shade(dark ? 0.12 : 0.11);
  const userBubble = mix(surface, seeds.info, dark ? 0.2 : 0.13);
  const surfaces = [surface, app, secondary, tertiary, hover, active, userBubble];

  const text = settle('text', readable(seeds.text, surfaces, TEXT, pole), 'too faint on the surfaces');
  const quiet = (amount: number, ratio = TEXT) => readable(mix(text, surface, amount), surfaces, ratio, text);

  /** A semantic color as text: legible on the surfaces and on its own tint. */
  const tintOf = (color: string) => mix(surface, color, dark ? 0.15 : 0.1);
  const edgeOf = (color: string) => mix(surface, color, dark ? 0.4 : 0.32);
  const asText = (color: string) => readable(color, [...surfaces, tintOf(color)], TEXT, pole);
  /** A semantic color as a fill under white text. */
  const asFill = (color: string) => readable(color, [WHITE], TEXT, BLACK);

  const accentText = asText(seeds.accent);
  const successText = asText(seeds.success);
  const warningText = asText(seeds.warning);
  const errorText = asText(seeds.error);
  const infoText = asText(seeds.info);

  // The rail keeps whatever color it was given, light or dark, as long as its muted labels can be read.
  const railPole = luminance(seeds.sidebar) > 0.18 ? WHITE : BLACK;
  const rail = settle('sidebar', readable(seeds.sidebar, [railPole === WHITE ? BLACK : WHITE], 8, railPole), 'its labels could not be read');
  const railStrong = railPole === WHITE ? mix(rail, BLACK, 0.88) : WHITE;
  const railRaised = mix(rail, railStrong, 0.08);
  const railInk = (amount: number) => readable(mix(railStrong, rail, amount), [rail, railRaised], TEXT, railStrong);
  // Blocks filled with the rail's color elsewhere carry white text, so a light rail is darkened for them.
  const block = asFill(rail);
  const blockLight = asFill(mix(block, WHITE, 0.16));

  const onAccent = inkOn(seeds.accent);
  // Under the pointer the fill moves away from its ink, never toward it.
  const accentHover = mix(seeds.accent, onAccent === WHITE ? BLACK : WHITE, 0.1);
  const shadow = dark ? BLACK : mix(seeds.sidebar, BLACK, 0.4);
  const depth = dark ? 4 : 1;
  const cast = (opacity: number) => alpha(shadow, Math.min(0.6, opacity * depth));

  const tokens: Record<string, string> = {
    '--primary': seeds.accent,
    '--primary-hover': accentHover,
    '--on-primary': onAccent,
    '--primary-dark': accentText,
    '--primary-light': tintOf(seeds.accent),
    '--primary-soft': edgeOf(seeds.accent),
    '--secondary': block,
    '--secondary-light': blockLight,
    '--secondary-dark': mix(rail, BLACK, 0.35),
    '--secondary-hover': asFill(mix(block, WHITE, 0.08)),
    '--secondary-mid': asFill(mix(block, WHITE, 0.07)),
    '--secondary-end': asFill(mix(block, WHITE, 0.13)),

    '--bg-app': app,
    '--bg-primary': surface,
    '--bg-secondary': secondary,
    '--bg-tertiary': tertiary,
    '--bg-hover': hover,
    '--bg-active': active,
    '--bg-disabled': shade(0.08),
    '--bg-sidebar': rail,
    '--bg-sidebar-raised': railRaised,
    '--bg-overlay': alpha(dark ? BLACK : mix(rail, BLACK, 0.35), dark ? 0.62 : 0.48),

    '--text-primary': text,
    '--text-strong': text,
    '--text-secondary': quiet(0.24),
    '--text-quiet-link': quiet(0.2),
    '--text-muted': quiet(0.36),
    '--text-placeholder': quiet(0.5, HINT),
    '--text-disabled': mix(text, surface, 0.6),
    '--text-sidebar-strong': railStrong,
    '--text-sidebar': railInk(0.12),
    '--text-sidebar-soft': railInk(0.2),
    '--text-sidebar-dim': railInk(0.28),
    '--text-sidebar-muted': railInk(0.38),
    '--text-sidebar-faint': railInk(0.42),
    '--text-sidebar-error': readable(seeds.error, [rail, railRaised], TEXT, railStrong),

    '--border-color': shade(dark ? 0.16 : 0.13),
    '--border-light': shade(dark ? 0.1 : 0.08),
    '--border-hover': shade(dark ? 0.28 : 0.25),
    '--border-strong': shade(dark ? 0.36 : 0.33),

    '--error': errorText,
    '--error-text': errorText,
    '--error-bg': tintOf(seeds.error),
    '--error-border': edgeOf(seeds.error),
    '--danger': asFill(seeds.error),
    '--danger-hover': mix(asFill(seeds.error), BLACK, 0.12),
    '--alert-bg': asFill(seeds.error),
    '--success': successText,
    '--success-text': successText,
    '--success-bg': tintOf(seeds.success),
    '--success-border': edgeOf(seeds.success),
    '--warning': warningText,
    '--warning-text': warningText,
    '--warning-light': tintOf(seeds.warning),
    '--info': infoText,
    '--info-light': tintOf(seeds.info),

    '--status-run': infoText,
    '--status-run-text': infoText,
    '--status-run-bg': tintOf(seeds.info),
    '--status-run-border': edgeOf(seeds.info),
    '--status-need': warningText,
    '--status-need-bg': tintOf(seeds.warning),
    '--status-need-border': edgeOf(seeds.warning),
    '--status-pause': quiet(0.3),
    '--status-pause-bg': tertiary,
    '--status-ok-bg': tintOf(seeds.success),
    '--status-err': errorText,
    '--status-err-bg': tintOf(seeds.error),

    '--bg-code': tertiary,
    '--bg-user-bubble': userBubble,
    '--border-user-bubble': mix(surface, seeds.info, dark ? 0.36 : 0.26),

    '--shadow-xs': `0 1px 1px ${cast(0.04)}`,
    '--shadow-sm': `0 1px 2px ${cast(0.06)}, 0 1px 3px ${cast(0.04)}`,
    '--shadow-md': `0 2px 4px ${cast(0.05)}, 0 6px 16px ${cast(0.08)}`,
    '--shadow-lg': `0 12px 32px ${cast(0.16)}, 0 2px 6px ${cast(0.06)}`,

    '--focus-ring-color': alpha(seeds.accent, 0.55),
    '--focus-ring': `0 0 0 3px ${alpha(seeds.accent, 0.28)}`,
  };
  return { mode, tokens, adjustments };
}

/** The overrides that put a profile on: none for the default one, whose values index.css holds. */
export function profileTokens(profile: Pick<ColorProfile, 'id' | 'seeds'>): DerivedPalette {
  if (profile.id === DEFAULT_PROFILE_ID) return { mode: 'light', tokens: {}, adjustments: [] };
  return derivePalette(profile.seeds);
}

// ---- reading seeds from outside ------------------------------------------

/**
 * Seeds from a request, a file or a model's reply. Hex colors under known
 * names only; anything else is an error, and an unknown key is ignored. A
 * missing semantic color takes the mode's default, and a missing mode is read
 * off the surface.
 */
export function readSeeds(value: unknown): { seeds: PaletteSeeds; error?: undefined } | { seeds?: undefined; error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'The palette must be an object of colors.' };
  const raw = value as Record<string, unknown>;
  const own = (key: string): unknown => (Object.hasOwn(raw, key) ? raw[key] : undefined);
  const colors: Partial<Record<SeedColor, string>> = {};
  for (const color of SEED_COLORS) {
    const given = own(color);
    if (given === undefined || given === null) {
      if (REQUIRED_SEED_COLORS.includes(color)) return { error: `The color "${color}" is missing.` };
      continue;
    }
    const hex = normalizeHex(given);
    if (!hex) return { error: `The color "${color}" must be a hex color such as #2f7de1.` };
    colors[color] = hex;
  }
  const given = own('mode');
  if (given !== undefined && given !== 'light' && given !== 'dark') return { error: 'The mode must be "light" or "dark".' };
  const mode: PaletteMode = given ?? (luminance(colors.surface!) > 0.3 ? 'light' : 'dark');
  return { seeds: { mode, ...SEMANTIC[mode], ...colors } as PaletteSeeds };
}
