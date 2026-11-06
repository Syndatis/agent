import { createHmac, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { resolveDeliverablesDir, type DeliverableLink, type DeliverableLinkProvider } from '@syndatis-agent/core/services';

import { isWithin, sessionProjectRoot } from '../routes/projectFilesRoutes.js';
import type { SessionManager } from '../sessions/SessionManager.js';

/**
 * Links to deliverables (see core `services/deliverables.ts`).
 *
 * A link is `/api/deliverables/<session>/<token>/<path in the folder>`. The
 * token is an HMAC of the session id under the server's session secret, so a
 * link needs no cookie or header: it opens in a new tab, in an iframe of any
 * client (Tauri, Android), from the VS Code extension, and the relative links
 * of an HTML page (its images, its stylesheet) resolve to more of the same.
 * It reads only that session's deliverables folder, never the rest of its
 * project directory, and it lasts as long as the secret does.
 */

export const DELIVERABLES_ROUTE = '/api/deliverables';

/** How many session hops a run may be from the session holding its directory (workflow → chat). */
const MAX_PARENT_HOPS = 4;

export function deliverableToken(secret: string, sessionId: string): string {
  return createHmac('sha256', secret).update(`deliverables:${sessionId}`).digest('base64url').slice(0, 32);
}

export function verifyDeliverableToken(secret: string, sessionId: string, token: string): boolean {
  const expected = Buffer.from(deliverableToken(secret, sessionId));
  const presented = Buffer.from(token);
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}

/**
 * Where links point. `SYNDATIS_PUBLIC_URL` when the server is reached through
 * another address (a proxy, a LAN name); otherwise the loopback port it
 * listens on.
 */
export function resolvePublicBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SYNDATIS_PUBLIC_URL?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  return `http://127.0.0.1:${env.PORT || 4040}`;
}

/** The path (no origin) of a deliverable link; `relative` is inside the folder, `/`-separated. */
export function deliverableHref(secret: string, sessionId: string, relative: string, isDir = false): string {
  const segments = relative.split('/').filter(Boolean).map(encodeURIComponent);
  const tail = segments.join('/') + (isDir && segments.length ? '/' : '');
  return `${DELIVERABLES_ROUTE}/${encodeURIComponent(sessionId)}/${deliverableToken(secret, sessionId)}/${tail}`;
}

export interface DeliverablesFolder {
  /** The session whose project directory holds the folder. */
  sessionId: string;
  /** Real path of the folder (it may not exist yet). */
  folder: string;
}

type SessionLookup = Pick<SessionManager, 'getSession' | 'getOrResumeSession'>;

export class DeliverableLinker implements DeliverableLinkProvider {
  constructor(
    private readonly manager: SessionLookup,
    private readonly secret: string,
    private readonly baseUrl: () => string = () => resolvePublicBaseUrl(),
  ) {}

  /** The deliverables folder of a session's project directory, or why there is none. */
  async folderFor(sessionId: string): Promise<{ ok: true; folder: string } | { ok: false; status: number; error: string }> {
    const root = await sessionProjectRoot(this.manager as SessionManager, sessionId);
    if (!root.ok) return root;
    try {
      return { ok: true, folder: await resolveDeliverablesDir(root.root) };
    } catch {
      return { ok: false, status: 403, error: 'The deliverables folder must not contain symlinks in its root path.' };
    }
  }

  /**
   * The session (this one or an ancestor: a workflow run has no directory of
   * its own, the chat that started it does) whose deliverables folder holds
   * `absolutePath`, and the path inside that folder.
   */
  async locate(sessionId: string, absolutePath: string): Promise<(DeliverablesFolder & { relative: string; isDir: boolean }) | null> {
    const real = await fs.realpath(absolutePath).catch(() => null);
    if (!real) return null;
    const isDir = (await fs.stat(real)).isDirectory();
    let id: string | undefined = sessionId;
    for (let hop = 0; id && hop <= MAX_PARENT_HOPS; hop++) {
      const found = await this.folderFor(id);
      if (found.ok && isWithin(found.folder, real)) {
        return { sessionId: id, folder: found.folder, relative: path.relative(found.folder, real).split(path.sep).join('/'), isDir };
      }
      const session = this.manager.getSession(id) ?? await this.manager.getOrResumeSession(id);
      const parent = session?.getSnapshot().metadata?.parentSessionId;
      id = typeof parent === 'string' && parent !== id ? parent : undefined;
    }
    return null;
  }

  href(sessionId: string, relative: string, isDir = false): string {
    return deliverableHref(this.secret, sessionId, relative, isDir);
  }

  url(href: string): string {
    return `${this.baseUrl()}${href}`;
  }

  async link(sessionId: string, absolutePath: string): Promise<DeliverableLink | null> {
    const found = await this.locate(sessionId, absolutePath);
    if (!found) return null;
    return { sessionId: found.sessionId, url: this.url(this.href(found.sessionId, found.relative, found.isDir)) };
  }

  verify(sessionId: string, token: string): boolean {
    return verifyDeliverableToken(this.secret, sessionId, token);
  }
}
