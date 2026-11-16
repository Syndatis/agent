import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  MAX_ATTACHMENT_BYTES,
  attachmentMimeType,
  loadAttachments,
  toWireAttachments,
} from '../../src/lib/attachments';

let dir: string;

/** A file of `bytes` bytes without writing them (sparse). */
async function sized(name: string, bytes: number): Promise<string> {
  const path = join(dir, name);
  const handle = await open(path, 'w');
  await handle.truncate(bytes);
  await handle.close();
  return path;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cli-attach-'));
  await writeFile(join(dir, 'shot.PNG'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(dir, 'clip.mp3'), Buffer.from('ID3'));
  await writeFile(join(dir, 'notes.txt'), 'text');
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('attachments', () => {
  it('knows the image and audio types the server accepts', () => {
    expect(attachmentMimeType('a.jpg')).toBe('image/jpeg');
    expect(attachmentMimeType('a.WEBP')).toBe('image/webp');
    expect(attachmentMimeType('a.wav')).toBe('audio/wav');
    expect(attachmentMimeType('a.pdf')).toBeUndefined();
  });

  it('reads files as base64 with their type and name, relative to a directory', async () => {
    const [image, audio] = await loadAttachments(['shot.PNG', 'clip.mp3'], [], dir);
    expect(image).toMatchObject({ mimeType: 'image/png', name: 'shot.PNG', bytes: 4, data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') });
    expect(audio.mimeType).toBe('audio/mpeg');
    expect(toWireAttachments([image])).toEqual([{ data: image.data, mimeType: 'image/png', name: 'shot.PNG' }]);
  });

  it('refuses what the server would refuse, naming the file', async () => {
    await expect(loadAttachments(['notes.txt'], [], dir)).rejects.toThrow('notes.txt: only images');
    await expect(loadAttachments(['missing.png'], [], dir)).rejects.toThrow('missing.png: no such file');
    await sized('big.png', MAX_ATTACHMENT_BYTES + 1);
    await expect(loadAttachments(['big.png'], [], dir)).rejects.toThrow('big.png: 8.0 MB is over the 8.0 MB limit');
  });

  it('counts what is already queued against the count and total limits', async () => {
    const one = await loadAttachments(['shot.PNG'], [], dir);
    const ten = Array.from({ length: 10 }, () => one[0]);
    await expect(loadAttachments(['clip.mp3'], ten, dir)).rejects.toThrow('At most 10 files');

    await sized('a.wav', 7 * 1024 * 1024);
    await sized('b.wav', 7 * 1024 * 1024);
    await sized('c.wav', 7 * 1024 * 1024);
    const queued = await loadAttachments(['a.wav', 'b.wav'], [], dir);
    await expect(loadAttachments(['c.wav'], queued, dir)).rejects.toThrow('more than 20.0 MB in all');
  });
});
