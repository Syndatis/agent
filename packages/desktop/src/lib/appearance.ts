/**
 * How this client looks: the instance's color profile and title, which the
 * server keeps, and the density, which this device keeps. One store for the
 * page; `<html>` carries the result (the profile's tokens as inline custom
 * properties, `data-palette-mode`, `data-density`).
 */
import type { Appearance, ColorProfile } from '@syndatis-agent/api-client';
import { BUILTIN_PROFILES, DEFAULT_PROFILE_ID, profileTokens } from '@syndatis-agent/core/lib/palette';
import { useSyncExternalStore } from 'react';

import { ApiError, getAppearance } from './api';
import { readSetting, writeSetting } from './local-setting';
import { isTauriDesktop, isTauriMobile } from './surface';

export type Density = 'comfortable' | 'compact';
export type PreviewProfile = Pick<ColorProfile, 'id' | 'seeds'>;

/** Read by public/appearance-boot.js as well. */
const CACHE_KEY = 'syndatis.appearance';
const DENSITY_KEY = 'syndatis.density';
export const DEFAULT_TITLE = 'Syndatis Agent';

const DEFAULTS: Appearance = {
  title: DEFAULT_TITLE,
  defaultTitle: DEFAULT_TITLE,
  activeProfile: DEFAULT_PROFILE_ID,
  profiles: [...BUILTIN_PROFILES],
};

export interface AppearanceState {
  appearance: Appearance;
  density: Density;
  /** A profile being tried, shown instead of the active one until it is saved or dropped. */
  preview: PreviewProfile | null;
  /** Whether a pointer that can hover is attached. */
  hover: boolean;
  /** False on a server that has no /api/appearance yet: there is nothing to save to. */
  supported: boolean;
}

function cachedTitle(): string {
  try {
    const title = (JSON.parse(readSetting(CACHE_KEY) ?? 'null') as { title?: unknown } | null)?.title;
    return typeof title === 'string' && title ? title : DEFAULT_TITLE;
  } catch {
    return DEFAULT_TITLE;
  }
}

let state: AppearanceState = {
  appearance: { ...DEFAULTS, title: cachedTitle() },
  density: readSetting(DENSITY_KEY) === 'compact' ? 'compact' : 'comfortable',
  preview: null,
  hover: false,
  supported: true,
};
const listeners = new Set<() => void>();

function set(changes: Partial<AppearanceState>): void {
  state = { ...state, ...changes };
  for (const listener of [...listeners]) listener();
}

export const getAppearanceState = (): AppearanceState => state;

export function useAppearance(): AppearanceState {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, getAppearanceState, getAppearanceState);
}

export function activeProfile(appearance: Appearance): ColorProfile {
  return appearance.profiles.find((profile) => profile.id === appearance.activeProfile) ?? BUILTIN_PROFILES[0];
}

function paint(profile: PreviewProfile): { mode: string; tokens: Record<string, string> } {
  const { mode, tokens } = profileTokens(profile);
  const root = document.documentElement;
  for (const name of [...root.style]) if (name.startsWith('--') && !(name in tokens)) root.style.removeProperty(name);
  for (const [name, value] of Object.entries(tokens)) root.style.setProperty(name, value);
  root.dataset.paletteMode = mode;
  root.style.colorScheme = mode;
  tintBars();
  return { mode, tokens };
}

/** The phone shell runs: its controls keep their labels, and the bars around the page take the header's color. */
let phone = false;
let barColor = '';

/**
 * The strips around the phone's page (Android's status and navigation bars, a
 * browser's address bar) in the color of the page's own header. White reads on
 * that color in every profile, so the system's light icons stay.
 */
function tintBars(): void {
  if (!phone) return;
  const color = document.documentElement.style.getPropertyValue('--secondary').trim() || BUILTIN_PROFILES[0].seeds.sidebar;
  if (color === barColor) return;
  barColor = color;
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.append(meta);
  }
  meta.content = color;
  if (!isTauriMobile()) return;
  void import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke('plugin:android-shell|set_bar_color', { color }))
    .catch(() => { /* an app built before the command keeps its slate bars */ });
}

let shownTitle: string | undefined;

function showTitle(title: string): void {
  document.title = title;
  if (title === shownTitle) return;
  shownTitle = title;
  if (!isTauriDesktop()) return;
  void import('@tauri-apps/api/window')
    .then(({ getCurrentWindow }) => getCurrentWindow().setTitle(title))
    .catch((error) => console.warn('[appearance] could not set the window title:', error));
}

/** Take what the server holds: shown now, and remembered for the next start. */
export function acceptAppearance(appearance: Appearance): void {
  set({ appearance, supported: true });
  showTitle(appearance.title);
  const profile = activeProfile(appearance);
  if (!state.preview) paint(profile);
  const { mode, tokens } = profileTokens(profile);
  writeSetting(CACHE_KEY, JSON.stringify({ title: appearance.title, mode, tokens }));
}

/** Read the instance's appearance. A server without the route has the defaults; any other failure changes nothing. */
export async function loadAppearance(): Promise<void> {
  try {
    acceptAppearance(await getAppearance());
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      acceptAppearance(DEFAULTS);
      set({ supported: false });
    } else {
      console.warn('[appearance] could not load:', error);
    }
  }
}

/** Show a profile without saving it; `null` goes back to the active one. */
export function previewProfile(profile: PreviewProfile | null): void {
  if (!profile && !state.preview) return;
  set({ preview: profile });
  paint(profile ?? activeProfile(state.appearance));
}

export function setDensity(density: Density): void {
  writeSetting(DENSITY_KEY, density);
  set({ density });
  applyDensity();
}

/** Never on the phone: some report a pointer that hovers, and a tap shows no tip. */
const iconOnly = (): boolean => !phone && state.density === 'compact' && state.hover;

function applyDensity(): void {
  const { dataset } = document.documentElement;
  if (state.density === 'compact') dataset.density = 'compact';
  else delete dataset.density;
  if (iconOnly()) dataset.iconOnly = '';
  else delete dataset.iconOnly;
}

/** Called once, before the first render. */
export function startAppearance(surface: 'desktop' | 'mobile'): void {
  phone = surface === 'mobile';
  barColor = '';
  tintBars();
  // Any pointer, not the main one: a laptop with a touch screen may name touch as its main one.
  const pointer = typeof window.matchMedia === 'function' ? window.matchMedia('(any-hover: hover)') : undefined;
  const update = () => {
    set({ hover: pointer?.matches === true });
    applyDensity();
  };
  pointer?.addEventListener?.('change', update);
  update();
}

/** Whether labelled toolbar buttons show their icon alone: compact density, and a pointer that can hover for the tip. */
export function useIconOnly(): boolean {
  useAppearance();
  return iconOnly();
}
