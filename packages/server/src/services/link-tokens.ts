import { createHmac } from 'node:crypto';

import { secretsEqual } from '../server/securityConfig.js';

/**
 * The credential a deliverable or artifact link carries: an HMAC of
 * `<purpose>:<subject>` under the server's session secret, cut to 32
 * base64url characters. The purpose prefix keeps a token of one kind from
 * standing in for the other.
 */
export type LinkPurpose = 'deliverables' | 'artifacts';

const TOKEN_CHARS = 32;

export function signLinkToken(secret: string, purpose: LinkPurpose, subject: string): string {
  return createHmac('sha256', secret).update(`${purpose}:${subject}`).digest('base64url').slice(0, TOKEN_CHARS);
}

export function verifyLinkToken(secret: string, purpose: LinkPurpose, subject: string, token: string): boolean {
  return secretsEqual(signLinkToken(secret, purpose, subject), token);
}

/** A link's tail: each `/`-separated segment of `relative` encoded, with a trailing slash for a folder. */
export function encodeRelativeHref(relative: string, isDir = false): string {
  const segments = relative.split('/').filter(Boolean).map(encodeURIComponent);
  return segments.join('/') + (isDir && segments.length ? '/' : '');
}
