import { createHmac, timingSafeEqual } from 'node:crypto';

import type { ArtifactLinkOptions, ArtifactLinkProvider, ArtifactMeta } from '@syndatis-agent/core/services';

import { resolvePublicBaseUrl } from './DeliverableLinks.js';

/**
 * Links to artifacts (see core `services/artifacts.ts`).
 *
 * A link is `/api/artifacts/<artifact id>/<token>/<path in it>`. As with a
 * deliverable, the token is the credential: an HMAC under the server's
 * session secret, so a link opens in a new tab or any client's iframe with no
 * cookie, and a page's relative links and fetches resolve to more of the same
 * artifact. It is signed over the artifact's id AND its creation time, so an
 * artifact deleted (or purged with its project) and created again under the
 * same name does not answer the old links. An artifact belongs to no session,
 * so unlike a deliverable link no session is named.
 */

export const ARTIFACTS_ROUTE = '/api/artifacts';

export function artifactToken(secret: string, meta: Pick<ArtifactMeta, 'id' | 'createdAt'>): string {
  return createHmac('sha256', secret).update(`artifacts:${meta.id}:${meta.createdAt}`).digest('base64url').slice(0, 32);
}

export function verifyArtifactToken(secret: string, meta: Pick<ArtifactMeta, 'id' | 'createdAt'>, token: string): boolean {
  const expected = Buffer.from(artifactToken(secret, meta));
  const presented = Buffer.from(token);
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}

/** The path every link of an artifact starts with; it ends in a slash. */
export function artifactBaseHref(secret: string, meta: Pick<ArtifactMeta, 'id' | 'createdAt'>): string {
  return `${ARTIFACTS_ROUTE}/${encodeURIComponent(meta.id)}/${artifactToken(secret, meta)}/`;
}

/** The path (no origin) of a link; `relative` is inside the artifact, `/`-separated, `''` for the artifact itself. */
export function artifactHref(secret: string, meta: Pick<ArtifactMeta, 'id' | 'createdAt'>, relative = '', options: ArtifactLinkOptions = {}): string {
  const segments = relative.split('/').filter(Boolean).map(encodeURIComponent);
  const tail = segments.join('/') + (options.isDir && segments.length ? '/' : '');
  const query = options.query && Object.keys(options.query).length ? `?${new URLSearchParams(options.query).toString()}` : '';
  return `${artifactBaseHref(secret, meta)}${tail}${query}`;
}

export class ArtifactLinker implements ArtifactLinkProvider {
  constructor(
    private readonly secret: string,
    private readonly baseUrl: () => string = () => resolvePublicBaseUrl(),
  ) {}

  baseHref(meta: ArtifactMeta): string {
    return artifactBaseHref(this.secret, meta);
  }

  href(meta: ArtifactMeta, relative = '', options?: ArtifactLinkOptions): string {
    return artifactHref(this.secret, meta, relative, options);
  }

  url(href: string): string {
    return `${this.baseUrl()}${href}`;
  }

  link(meta: ArtifactMeta, relative = '', options?: ArtifactLinkOptions): string {
    return this.url(this.href(meta, relative, options));
  }

  verify(meta: ArtifactMeta, token: string): boolean {
    return verifyArtifactToken(this.secret, meta, token);
  }
}
