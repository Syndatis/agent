/**
 * @vitest-environment jsdom
 *
 * Saving a deliverable: the link is told to send an attachment, and an
 * anchor starts the download (the Android app hands the link to the system
 * browser instead).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const surface = vi.hoisted(() => ({ isTauriMobile: vi.fn(() => false) }));
vi.mock('../../src/lib/surface', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/lib/surface')>()), ...surface }));
const external = vi.hoisted(() => ({ openExternal: vi.fn(async () => true) }));
vi.mock('../../src/lib/open-external', () => external);

import { downloadUrl, saveFromLink } from '../../src/lib/download';

afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  surface.isTauriMobile.mockReturnValue(false);
  external.openExternal.mockClear();
});

describe('downloadUrl', () => {
  test('asks the server for an attachment', () => {
    expect(downloadUrl('http://srv/api/deliverables/s/tok/a.pdf')).toBe('http://srv/api/deliverables/s/tok/a.pdf?download=1');
  });

  test('keeps a query the link already has, and asks only once', () => {
    expect(downloadUrl('http://srv/x/a.html?scripts=0')).toBe('http://srv/x/a.html?scripts=0&download=1');
    expect(downloadUrl('http://srv/x/a.html?download=1')).toBe('http://srv/x/a.html?download=1');
    expect(downloadUrl('http://srv/x/a.html?download=1&scripts=0')).toBe('http://srv/x/a.html?download=1&scripts=0');
  });
});

describe('saveFromLink', () => {
  test('clicks a hidden anchor that carries the file name, then removes it', async () => {
    const seen: { href: string; download: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      seen.push({ href: this.getAttribute('href') ?? '', download: this.download });
    });
    await saveFromLink('http://srv/api/deliverables/s/tok/a.pdf', 'a.pdf');
    expect(seen).toEqual([{ href: 'http://srv/api/deliverables/s/tok/a.pdf?download=1', download: 'a.pdf' }]);
    expect(document.querySelector('a')).toBeNull();
    expect(external.openExternal).not.toHaveBeenCalled();
  });

  test('on the phone, the system browser gets the download link', async () => {
    surface.isTauriMobile.mockReturnValue(true);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await saveFromLink('http://srv/api/deliverables/s/tok/a.pdf', 'a.pdf');
    expect(external.openExternal).toHaveBeenCalledWith('http://srv/api/deliverables/s/tok/a.pdf?download=1');
    expect(click).not.toHaveBeenCalled();
  });
});
