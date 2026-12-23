/**
 * @vitest-environment jsdom
 *
 * The appearance: what the client store does with the server's answer, the
 * panel's try / save / cancel, and the button that drops its words in compact.
 */
import type { Appearance, ColorProfile } from '@syndatis-agent/api-client';
import { BUILTIN_PROFILES } from '@syndatis-agent/core/lib/palette';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getAppearance: vi.fn(),
  updateAppearance: vi.fn(),
  addColorProfile: vi.fn(),
  updateColorProfile: vi.fn(),
  deleteColorProfile: vi.fn(),
  proposePalettes: vi.fn(),
}));
const surface = vi.hoisted(() => ({ isTauriMobile: vi.fn(() => false), isTauriDesktop: vi.fn(() => false) }));
const core = vi.hoisted(() => ({ invoke: vi.fn(async (..._args: unknown[]) => undefined) }));
vi.mock('../../src/lib/surface', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/lib/surface')>()), ...surface }));
vi.mock('@tauri-apps/api/core', () => core);
vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  ...api,
}));

import ActionButton from '../../src/components/ActionButton';
import AppearancePanel from '../../src/components/AppearancePanel';
import { ApiError } from '../../src/lib/api';
import { acceptAppearance, getAppearanceState, loadAppearance, previewProfile, setDensity, startAppearance } from '../../src/lib/appearance';

const profile = (id: string) => BUILTIN_PROFILES.find((p) => p.id === id)!;
const appearance = (over: Partial<Appearance> = {}): Appearance => ({
  title: 'Syndatis Agent', defaultTitle: 'Syndatis Agent', activeProfile: 'syndatis', profiles: [...BUILTIN_PROFILES], ...over,
});
const root = document.documentElement;
const painted = (token = '--bg-primary') => root.style.getPropertyValue(token);
const hover = (matches: boolean, on: 'desktop' | 'mobile' = 'desktop') => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: matches && query === '(any-hover: hover)', media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
  startAppearance(on);
};

beforeEach(() => {
  api.getAppearance.mockImplementation(async () => getAppearanceState().appearance);
  startAppearance('desktop');
});
afterEach(() => {
  cleanup();
  act(() => { previewProfile(null); acceptAppearance(appearance()); setDensity('comfortable'); });
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('the appearance store', () => {
  it('puts a profile and the title on the page, remembers them for the next start, and clears them for the default', async () => {
    api.getAppearance.mockResolvedValue(appearance({ title: 'Lab', activeProfile: 'syndatis-dark' }));
    await loadAppearance();
    expect(document.title).toBe('Lab');
    expect(root.dataset.paletteMode).toBe('dark');
    expect(root.style.colorScheme).toBe('dark');
    expect(painted()).toBe(profile('syndatis-dark').seeds.surface);
    expect(JSON.parse(localStorage.getItem('syndatis.appearance')!)).toMatchObject({ title: 'Lab', mode: 'dark', tokens: { '--bg-primary': painted() } });

    acceptAppearance(appearance());
    expect(document.title).toBe('Syndatis Agent');
    expect(root.dataset.paletteMode).toBe('light');
    expect([...root.style].filter((name) => name.startsWith('--'))).toEqual([]);
  });

  it('a server without the route has the defaults; a failed read changes nothing', async () => {
    acceptAppearance(appearance({ title: 'Lab', activeProfile: 'forest' }));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    api.getAppearance.mockRejectedValue(new Error('offline'));
    await loadAppearance();
    expect(document.title).toBe('Lab');
    api.getAppearance.mockRejectedValue(new ApiError('Not found', 404));
    await loadAppearance();
    expect(document.title).toBe('Syndatis Agent');
    expect(getAppearanceState().supported).toBe(false);
    expect(painted()).toBe('');
  });

  it('density stays on this device; the phone packs tighter too, but its buttons keep their words', () => {
    hover(true);
    setDensity('compact');
    expect(root.dataset.density).toBe('compact');
    expect(root.dataset.iconOnly).toBe('');
    expect(localStorage.getItem('syndatis.density')).toBe('compact');
    hover(true, 'mobile');
    expect(root.dataset.density).toBe('compact');
    expect(root.dataset.iconOnly).toBeUndefined();
  });

  it("the bars around the phone's page follow the profile, being tried or in use, and the desktop has none", async () => {
    const bar = () => document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content;
    document.querySelector('meta[name="theme-color"]')?.remove();
    // One at a time: vitest hands overlapping imports of a mocked module the real one.
    const told = (times: number) => waitFor(() => expect(core.invoke).toHaveBeenCalledTimes(times));
    surface.isTauriMobile.mockReturnValue(true);
    previewProfile(profile('forest'));
    expect(bar()).toBeUndefined();
    previewProfile(null);

    startAppearance('mobile');
    expect(bar()).toBe(profile('syndatis').seeds.sidebar);
    await told(1);
    previewProfile(profile('forest'));
    const forest = painted('--secondary');
    expect(bar()).toBe(forest);
    await told(2);
    // An app built before the command refuses it, which changes nothing on the page.
    core.invoke.mockRejectedValueOnce(new Error('unknown command'));
    acceptAppearance(appearance({ activeProfile: 'plum' }));
    previewProfile(null);
    expect(bar()).toBe(painted('--secondary'));
    expect(bar()).not.toBe(forest);
    await told(3);
    expect(core.invoke).toHaveBeenNthCalledWith(2, 'plugin:android-shell|set_bar_color', { color: forest });
  });
});

describe('AppearancePanel', () => {
  const open = async () => {
    const onClose = vi.fn();
    const view = render(<AppearancePanel onClose={onClose} />);
    await waitFor(() => expect(api.getAppearance).toHaveBeenCalled());
    return { onClose, ...view };
  };

  it('tries a profile on the page, puts the old one back on Cancel, and on closing', async () => {
    const { unmount } = await open();
    fireEvent.click(screen.getByRole('button', { name: /^Forest/ }));
    expect(painted()).toBe(profile('forest').seeds.surface);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(painted()).toBe('');
    fireEvent.click(screen.getByRole('button', { name: /^Graphite/ }));
    expect(root.dataset.paletteMode).toBe('dark');
    unmount();
    expect(painted()).toBe('');
    expect(root.dataset.paletteMode).toBe('light');
    expect(api.updateAppearance).not.toHaveBeenCalled();
  });

  it('saves the title and the profile together', async () => {
    await open();
    api.updateAppearance.mockResolvedValue(appearance({ title: 'Lab', activeProfile: 'forest' }));
    fireEvent.change(screen.getByLabelText('Title of this instance'), { target: { value: ' Lab ' } });
    fireEvent.click(screen.getByRole('button', { name: /^Forest/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(document.title).toBe('Lab'));
    expect(api.updateAppearance).toHaveBeenCalledWith({ title: 'Lab', activeProfile: 'forest' });
    expect(painted()).toBe(profile('forest').seeds.surface);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('a refused save keeps what was being tried and says why', async () => {
    await open();
    api.updateAppearance.mockRejectedValue(new Error('disk full'));
    fireEvent.click(screen.getByRole('button', { name: /^Plum/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toBe('disk full');
    expect(painted()).toBe(profile('plum').seeds.surface);
  });

  it('colors picked by hand become a new profile; half-typed hex changes nothing', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Pick colors by hand' }));
    const hex = screen.getByLabelText('Accent hex value');
    fireEvent.change(hex, { target: { value: '#12' } });
    expect(hex.getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(hex, { target: { value: '#0aa' } });
    expect(painted('--primary')).toBe('#00aaaa');
    fireEvent.change(screen.getByLabelText('Profile name'), { target: { value: 'Teal' } });
    const saved: ColorProfile = { id: 'teal-1', name: 'Teal', seeds: { ...profile('syndatis').seeds, accent: '#00aaaa' } };
    api.addColorProfile.mockResolvedValue({ profile: saved, appearance: appearance({ activeProfile: 'teal-1', profiles: [...BUILTIN_PROFILES, saved] }) });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('button', { name: 'Delete Teal' });
    expect(api.addColorProfile).toHaveBeenCalledWith({ name: 'Teal', seeds: saved.seeds }, true);
    expect(painted('--primary')).toBe('#00aaaa');
  });

  it('a model\'s palettes come as cards: trying one changes the page, saving keeps it', async () => {
    await open();
    const seeds = profile('graphite').seeds;
    api.proposePalettes.mockResolvedValue({ proposals: [{ name: 'Night shift', description: 'Dim.', seeds, adjustments: [] }], rejected: 1, connection: { id: 'c', name: 'Local' } });
    fireEvent.change(screen.getByLabelText('Describe the palette'), { target: { value: 'dim' } });
    fireEvent.click(screen.getByRole('button', { name: 'Design palettes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Try Night shift' }));
    expect(api.proposePalettes).toHaveBeenCalledWith({ description: 'dim' }, expect.any(AbortSignal));
    expect(screen.getByText(/1 unusable palette was left out/)).toBeTruthy();
    expect(painted()).toBe(seeds.surface);
    api.addColorProfile.mockResolvedValue({ profile: {}, appearance: appearance() });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.addColorProfile).toHaveBeenCalledWith({ name: 'Night shift', description: 'Dim.', seeds }, true));
  });

  it('a failed request shows the reason; a stopped one says nothing', async () => {
    await open();
    fireEvent.change(screen.getByLabelText('Describe the palette'), { target: { value: 'dim' } });
    api.proposePalettes.mockRejectedValueOnce(new Error('out of credit'));
    fireEvent.click(screen.getByRole('button', { name: 'Design palettes' }));
    expect((await screen.findByRole('alert')).textContent).toBe('out of credit');
    api.proposePalettes.mockImplementationOnce((_request: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); }));
    fireEvent.click(screen.getByRole('button', { name: 'Design palettes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    await screen.findByRole('button', { name: 'Design palettes' });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Escape closes it; on a server without the route there is nothing to save to', async () => {
    api.getAppearance.mockRejectedValue(new ApiError('Not found', 404));
    const { onClose } = await open();
    expect((await screen.findByRole('status')).textContent).toMatch(/older/);
    fireEvent.click(screen.getByRole('button', { name: /^Forest/ }));
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
});

describe('ActionButton', () => {
  const button = (props: Partial<React.ComponentProps<typeof ActionButton>> = {}) =>
    render(<ActionButton icon={<svg data-testid="icon" />} label="Show TODO (3)" detail={3} tip="The plan" plain {...props} />).getByRole('button', { name: 'Show TODO (3)' });

  it('comfortable: the words, with the icon only where the button always had one', () => {
    hover(true);
    expect(button().innerHTML).toBe('Show TODO (3)');
    cleanup();
    expect(button({ plain: false }).querySelector('svg')).toBeTruthy();
  });

  it('compact: the icon and the count, the words as its name and in a tip on hover and on keyboard focus', () => {
    hover(true);
    setDensity('compact');
    vi.useFakeTimers();
    try {
      const el = button();
      expect(el.textContent).toBe('3');
      expect(el.getAttribute('aria-label')).toBe('Show TODO (3)');
      fireEvent.mouseEnter(el);
      expect(screen.queryByRole('tooltip')).toBeNull();
      act(() => { vi.advanceTimersByTime(400); });
      expect(screen.getByRole('tooltip').textContent).toBe('Show TODO (3)The plan');
      expect(el.getAttribute('aria-describedby')).toBe(screen.getByRole('tooltip').id);
      fireEvent.mouseLeave(el);
      expect(screen.queryByRole('tooltip')).toBeNull();

      vi.spyOn(el, 'matches').mockImplementation((selector) => selector === ':focus-visible');
      fireEvent.focus(el);
      expect(screen.getByRole('tooltip')).toBeTruthy();
      fireEvent.keyDown(el, { key: 'Escape' });
      expect(screen.queryByRole('tooltip')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps its words in compact on a screen that cannot hover', () => {
    hover(false);
    setDensity('compact');
    expect(button().textContent).toBe('Show TODO (3)');
  });
});
