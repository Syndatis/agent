/**
 * Files attached to a chat message, read from disk and checked against the
 * limits the server enforces on `POST /api/agent-sessions/:id/messages`
 * (session-view's `ATTACHMENT_LIMITS` and `ACCEPTED_ATTACHMENT_TYPES`):
 * images and audio only, 10 files, 8 MB each, 20 MB in all. Checking here
 * first names the file at fault before anything is sent.
 */
import { readFile, stat } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';

import { ACCEPTED_ATTACHMENT_TYPES, ATTACHMENT_LIMITS, type SessionAttachment } from '@syndatis-agent/session-view';

export const MAX_ATTACHMENTS = ATTACHMENT_LIMITS.files;
export const MAX_ATTACHMENT_BYTES = ATTACHMENT_LIMITS.fileBytes;
export const MAX_ATTACHMENT_TOTAL_BYTES = ATTACHMENT_LIMITS.totalBytes;

/** File extension → the MIME type the server accepts for it. */
const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.webm': 'audio/webm',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
};

/** The MIME type a file is sent as, when the server accepts that type. */
export function attachmentMimeType(path: string): string | undefined {
  const mimeType = MIME_BY_EXTENSION[extname(path).toLowerCase()];
  return mimeType && ACCEPTED_ATTACHMENT_TYPES.includes(mimeType) ? mimeType : undefined;
}

/** A file read for sending, with its size, so a list of them can be shown. */
export interface LoadedAttachment extends SessionAttachment {
  path: string;
  bytes: number;
}

/**
 * Read files to attach, on top of those already queued. Throws, naming the
 * file, when one is not an image or audio file, is too large, or would take
 * the message over the count or total limit.
 */
export async function loadAttachments(
  paths: string[],
  queued: LoadedAttachment[] = [],
  cwd: string = process.cwd(),
): Promise<LoadedAttachment[]> {
  const loaded: LoadedAttachment[] = [];
  let total = queued.reduce((sum, item) => sum + item.bytes, 0);
  for (const raw of paths) {
    const path = resolve(cwd, raw);
    const mimeType = attachmentMimeType(path);
    if (!mimeType) {
      throw new Error(
        `${raw}: only images (png, jpg, gif, webp) and audio (wav, mp3, webm, ogg) can be attached.`,
      );
    }
    if (queued.length + loaded.length >= MAX_ATTACHMENTS) {
      throw new Error(`At most ${MAX_ATTACHMENTS} files per message.`);
    }
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) throw new Error(`${raw}: no such file.`);
    if (info.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`${raw}: ${formatBytes(info.size)} is over the ${formatBytes(MAX_ATTACHMENT_BYTES)} limit for one file.`);
    }
    if (total + info.size > MAX_ATTACHMENT_TOTAL_BYTES) {
      throw new Error(`${raw}: the files would come to more than ${formatBytes(MAX_ATTACHMENT_TOTAL_BYTES)} in all.`);
    }
    const data = (await readFile(path)).toString('base64');
    total += info.size;
    loaded.push({ data, mimeType, name: basename(path), path, bytes: info.size });
  }
  return loaded;
}

/** What goes on the wire: the payload, the MIME type and the name, nothing local. */
export function toWireAttachments(items: LoadedAttachment[]): SessionAttachment[] {
  return items.map(({ data, mimeType, name }) => ({ data, mimeType, ...(name ? { name } : {}) }));
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}
