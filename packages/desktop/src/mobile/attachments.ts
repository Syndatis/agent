/**
 * Files the phone attaches to a message: photos from the camera or the
 * gallery, and audio clips. The server takes PNG, JPEG, GIF and WebP images,
 * WAV, MP3, WebM and Ogg audio, 10 files, 8 MB each and 20 MB in all
 * (`sessionsRoutes.ts`). A phone's photo is often larger than a model needs
 * or in a format the server refuses (HEIC), so a large or foreign image is
 * redrawn as a JPEG no wider or taller than `MAX_IMAGE_SIDE`; a GIF keeps its
 * frames and is sent as it is. Audio is never converted: one the server would
 * refuse is refused here, saying what it takes.
 */
import type { SessionAttachment } from '@syndatis-agent/session-view';

export const ATTACHMENT_LIMITS = { files: 10, fileBytes: 8 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 } as const;
export const ACCEPTED_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const ACCEPTED_AUDIO_TYPES: readonly string[] = ['audio/wav', 'audio/mpeg', 'audio/mp3', 'audio/webm', 'audio/ogg'];
/** An image above this size is redrawn even when the server would take it. */
export const REENCODE_BYTES = 1.5 * 1024 * 1024;
export const MAX_IMAGE_SIDE = 2048;
const JPEG_QUALITY = 0.85;

const MB = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

/** Bytes a base64 string decodes to. */
export function base64Bytes(b64: string): number {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

/** The size an image is drawn at: unchanged when it fits, scaled down to `max` on its longer side otherwise. */
export function fitWithin(width: number, height: number, max: number): { width: number; height: number } {
  if (width <= max && height <= max) return { width, height };
  const scale = max / Math.max(width, height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export type FilePlan = { kind: 'keep' } | { kind: 'reencode' } | { kind: 'refuse'; reason: string };

/** What to do with a picked file before it is sent. */
export function planFile(file: { type: string; size: number; name: string }): FilePlan {
  const type = file.type.toLowerCase();
  const name = file.name || 'This file';
  if (type.startsWith('image/')) {
    if (type === 'image/gif') {
      return file.size <= ATTACHMENT_LIMITS.fileBytes
        ? { kind: 'keep' }
        : { kind: 'refuse', reason: `${name} is larger than ${MB(ATTACHMENT_LIMITS.fileBytes)}.` };
    }
    return ACCEPTED_IMAGE_TYPES.includes(type) && file.size <= REENCODE_BYTES ? { kind: 'keep' } : { kind: 'reencode' };
  }
  if (type.startsWith('audio/')) {
    if (!ACCEPTED_AUDIO_TYPES.includes(type)) {
      return { kind: 'refuse', reason: `${name}: audio as ${type} is not accepted. Send WAV, MP3, WebM or Ogg.` };
    }
    return file.size <= ATTACHMENT_LIMITS.fileBytes
      ? { kind: 'keep' }
      : { kind: 'refuse', reason: `${name} is larger than ${MB(ATTACHMENT_LIMITS.fileBytes)}.` };
  }
  return { kind: 'refuse', reason: `${name} is neither an image nor audio.` };
}

/** Redraw an image as a JPEG that fits `MAX_IMAGE_SIDE`. Throws where the webview cannot decode it. */
export async function reencodeImage(file: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  try {
    const { width, height } = fitWithin(bitmap.width, bitmap.height, MAX_IMAGE_SIDE);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No canvas to redraw the image on.');
    context.drawImage(bitmap, 0, 0, width, height);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The image could not be encoded.'))), 'image/jpeg', JPEG_QUALITY),
    );
  } finally {
    bitmap.close?.();
  }
}

function readBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = typeof reader.result === 'string' ? reader.result : '';
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read.'));
    reader.readAsDataURL(blob);
  });
}

function jpegName(name: string): string {
  const base = name.replace(/\.[^./]+$/, '') || 'photo';
  return `${base}.jpg`;
}

/** Read one picked file into what the server takes, redrawing an image where that helps. Throws a sentence the user can act on. */
export async function readAttachment(file: File, encode: (file: Blob) => Promise<Blob> = reencodeImage): Promise<SessionAttachment> {
  const plan = planFile(file);
  if (plan.kind === 'refuse') throw new Error(plan.reason);
  let blob: Blob = file;
  let mimeType = file.type.toLowerCase();
  if (plan.kind === 'reencode') {
    try {
      blob = await encode(file);
      mimeType = 'image/jpeg';
    } catch {
      // Sent as it is when the server takes it; otherwise there is nothing to send.
      if (!ACCEPTED_IMAGE_TYPES.includes(mimeType)) {
        throw new Error(`${file.name || 'This image'} is in a format this device cannot convert (${mimeType}). Send PNG, JPEG, GIF or WebP.`);
      }
    }
  }
  if (blob.size > ATTACHMENT_LIMITS.fileBytes) {
    throw new Error(`${file.name || 'This file'} is larger than ${MB(ATTACHMENT_LIMITS.fileBytes)}.`);
  }
  const data = await readBase64(blob);
  return { data, mimeType, name: mimeType === file.type.toLowerCase() ? file.name : jpegName(file.name) };
}

/** Why a message's attachments would be refused as a whole, or null. */
export function attachmentsProblem(list: readonly SessionAttachment[]): string | null {
  if (list.length > ATTACHMENT_LIMITS.files) return `Up to ${ATTACHMENT_LIMITS.files} files per message.`;
  const total = list.reduce((sum, a) => sum + base64Bytes(a.data), 0);
  if (total > ATTACHMENT_LIMITS.totalBytes) {
    return `These files add up to more than ${MB(ATTACHMENT_LIMITS.totalBytes)}: remove one.`;
  }
  return null;
}

/** Split for the optimistic echo, which keeps images and audio apart. */
export function splitAttachments(list: readonly SessionAttachment[]): { images?: SessionAttachment[]; audio?: SessionAttachment[] } {
  const images = list.filter((a) => a.mimeType.startsWith('image/'));
  const audio = list.filter((a) => a.mimeType.startsWith('audio/'));
  return { ...(images.length ? { images } : {}), ...(audio.length ? { audio } : {}) };
}
