/**
 * @vitest-environment jsdom
 *
 * What the phone does with a picked file before it rides a message: what it
 * sends as it is, what it redraws as a JPEG, and what it refuses with a
 * sentence the user can act on, against the server's own limits.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  ATTACHMENT_LIMITS,
  attachmentsProblem,
  base64Bytes,
  fitWithin,
  planFile,
  readAttachment,
  REENCODE_BYTES,
  splitAttachments,
} from '../../src/mobile/attachments';

const MB = 1024 * 1024;
const sized = (name: string, type: string, size: number) => ({ name, type, size });

describe('planFile', () => {
  it('keeps a small image the server takes, and audio the server takes', () => {
    expect(planFile(sized('a.png', 'image/png', 200_000))).toEqual({ kind: 'keep' });
    expect(planFile(sized('a.webp', 'image/webp', REENCODE_BYTES))).toEqual({ kind: 'keep' });
    expect(planFile(sized('a.ogg', 'audio/ogg', 5 * MB))).toEqual({ kind: 'keep' });
    expect(planFile(sized('a.mp3', 'audio/mpeg', 1 * MB))).toEqual({ kind: 'keep' });
  });

  it('redraws a large photo and one in a format the server refuses', () => {
    expect(planFile(sized('IMG_1.jpg', 'image/jpeg', 4 * MB))).toEqual({ kind: 'reencode' });
    expect(planFile(sized('IMG_2.heic', 'image/heic', 900_000))).toEqual({ kind: 'reencode' });
  });

  it('keeps a GIF whole (its frames would be lost) up to the size limit', () => {
    expect(planFile(sized('a.gif', 'image/gif', 6 * MB))).toEqual({ kind: 'keep' });
    expect(planFile(sized('a.gif', 'image/gif', 9 * MB))).toMatchObject({ kind: 'refuse', reason: 'a.gif is larger than 8 MB.' });
  });

  it('refuses audio the server refuses, too large audio, and anything else', () => {
    expect(planFile(sized('call.m4a', 'audio/mp4', MB))).toEqual({
      kind: 'refuse',
      reason: 'call.m4a: audio as audio/mp4 is not accepted. Send WAV, MP3, WebM or Ogg.',
    });
    expect(planFile(sized('long.wav', 'audio/wav', 9 * MB))).toMatchObject({ kind: 'refuse', reason: 'long.wav is larger than 8 MB.' });
    expect(planFile(sized('notes.pdf', 'application/pdf', 1000))).toMatchObject({ kind: 'refuse', reason: 'notes.pdf is neither an image nor audio.' });
    expect(planFile(sized('', '', 10))).toMatchObject({ kind: 'refuse', reason: 'This file is neither an image nor audio.' });
  });
});

describe('fitWithin', () => {
  it('leaves an image that fits and scales the longer side down to the limit', () => {
    expect(fitWithin(1200, 800, 2048)).toEqual({ width: 1200, height: 800 });
    expect(fitWithin(4032, 3024, 2048)).toEqual({ width: 2048, height: 1536 });
    expect(fitWithin(3024, 4032, 2048)).toEqual({ width: 1536, height: 2048 });
    expect(fitWithin(10000, 1, 2048)).toEqual({ width: 2048, height: 1 });
  });
});

describe('base64Bytes and attachmentsProblem', () => {
  it('counts decoded bytes', () => {
    expect(base64Bytes(btoa('a'))).toBe(1);
    expect(base64Bytes(btoa('ab'))).toBe(2);
    expect(base64Bytes(btoa('abc'))).toBe(3);
  });

  it('names a message with too many files or too many bytes', () => {
    const one = { data: btoa('x'), mimeType: 'image/png', name: 'x.png' };
    expect(attachmentsProblem([one])).toBeNull();
    expect(attachmentsProblem(Array.from({ length: ATTACHMENT_LIMITS.files + 1 }, () => one))).toBe('Up to 10 files per message.');
    const big = { data: 'A'.repeat(Math.ceil((7 * MB * 4) / 3)), mimeType: 'image/jpeg', name: 'big.jpg' };
    expect(attachmentsProblem([big, big])).toBeNull();
    expect(attachmentsProblem([big, big, big])).toBe('These files add up to more than 20 MB: remove one.');
  });

  it('splits images from audio for the echo', () => {
    const png = { data: '', mimeType: 'image/png' };
    const ogg = { data: '', mimeType: 'audio/ogg' };
    expect(splitAttachments([png, ogg, png])).toEqual({ images: [png, png], audio: [ogg] });
    expect(splitAttachments([ogg])).toEqual({ audio: [ogg] });
    expect(splitAttachments([])).toEqual({});
  });
});

describe('readAttachment', () => {
  it('sends a small image as it is, in base64 without the data-URL prefix', async () => {
    const encode = vi.fn();
    const out = await readAttachment(new File(['hello'], 'a.png', { type: 'image/png' }), encode);
    expect(out).toEqual({ data: btoa('hello'), mimeType: 'image/png', name: 'a.png' });
    expect(encode).not.toHaveBeenCalled();
  });

  it('sends a redrawn photo as a JPEG under a .jpg name', async () => {
    const encode = vi.fn(async () => new Blob(['small'], { type: 'image/jpeg' }));
    const out = await readAttachment(new File(['x'], 'IMG_2.heic', { type: 'image/heic' }), encode);
    expect(out).toEqual({ data: btoa('small'), mimeType: 'image/jpeg', name: 'IMG_2.jpg' });
  });

  it('falls back to the original when it cannot redraw an image the server takes, and refuses one it does not', async () => {
    const encode = vi.fn(async () => {
      throw new Error('no decoder');
    });
    const big = new File(['x'.repeat(REENCODE_BYTES + 1)], 'big.jpg', { type: 'image/jpeg' });
    expect((await readAttachment(big, encode)).mimeType).toBe('image/jpeg');
    await expect(readAttachment(new File(['x'], 'IMG.heic', { type: 'image/heic' }), encode)).rejects.toThrow(
      'IMG.heic is in a format this device cannot convert (image/heic). Send PNG, JPEG, GIF or WebP.',
    );
  });

  it('refuses a file still over the limit once redrawn', async () => {
    const encode = vi.fn(async () => ({ size: 9 * MB }) as Blob);
    const pano = new File(['x'.repeat(REENCODE_BYTES + 1)], 'pano.png', { type: 'image/png' });
    await expect(readAttachment(pano, encode)).rejects.toThrow('pano.png is larger than 8 MB.');
    expect(encode).toHaveBeenCalledOnce();
  });
});
