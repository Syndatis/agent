/**
 * Static middleware that serves the desktop React bundle as a webapp.
 *
 * The desktop package has a `build:web` script that emits its Vite bundle
 * into `packages/server/public/`. When that directory contains an
 * `index.html`, we serve it (and its assets) from the Express app and add
 * an SPA fallback so client-side routing works on hard refresh / deep
 * links.
 *
 * Rules:
 *   - Only installed when `public/index.html` exists. A server install
 *     without the web bundle (CLI, desktop-sidecar) runs unchanged.
 *   - Never intercepts `/api/*`, `/ws`, or the SSE stream prefix — those
 *     must continue to 404 (or return whatever the mounted router says)
 *     when not defined.
 *   - Only handles GET. POSTs to unknown paths stay as 404s from Express.
 *
 * The bundle directory is overridable via `WEB_BUNDLE_DIR`; otherwise it
 * resolves to `<server-package-root>/public`. Because this file is
 * compiled to `dist/src/server/staticBundle.js`, we walk up three levels
 * from `import.meta.url` to get back to the package root.
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import express, { type Application, type NextFunction, type Request, type Response } from "express";

/** Paths that must NEVER be served by the SPA fallback. */
const API_PREFIXES = ["/api", "/ws"];

function defaultBundleDir(): string {
  // We need to resolve `<server-package-root>/public` whether we're
  // running from compiled JS or tsx/ts-node. Walk up from this file
  // until we find the nearest directory that contains a package.json
  // whose "name" matches @syndatis-agent/server, then use its sibling
  // `public/` folder.
  //
  //   compiled:   packages/server/dist/src/server/staticBundle.js
  //   source:     packages/server/src/server/staticBundle.ts
  //
  // Both live under the same package root, just at different depths.
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    const candidate = path.join(dir, "package.json");
    if (fs.existsSync(candidate)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(candidate, "utf-8")) as { name?: string };
        if (pkg.name === "@syndatis-agent/server") {
          return path.join(dir, "public");
        }
      } catch {
        // Fall through and keep climbing.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Fallback: assume we're one level below src/ in source, or three
  // levels below dist/ in compiled — the caller can still override
  // via WEB_BUNDLE_DIR or the explicit option.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "public");
}

export interface StaticBundleOptions {
  /** Absolute path to the bundle directory. Defaults to resolved public/. */
  bundleDir?: string;
  /**
   * Logger used for the install / skip message. Defaults to console.log;
   * tests pass a no-op.
   */
  log?: (message: string) => void;
}

/**
 * Mount the static webapp middleware on `app` if a bundle is present.
 * Returns the resolved bundleDir (useful for tests) or `null` when skipped.
 *
 * Call this AFTER your API routers are mounted so the SPA fallback can
 * be the last resort for unmatched GETs.
 */
export function mountStaticBundle(app: Application, opts: StaticBundleOptions = {}): string | null {
  const bundleDir = opts.bundleDir ?? process.env.WEB_BUNDLE_DIR ?? defaultBundleDir();
  const log = opts.log ?? ((msg: string) => console.log(msg));

  const indexHtml = path.join(bundleDir, "index.html");
  if (!fs.existsSync(indexHtml)) {
    log(`[staticBundle] No web bundle at ${bundleDir} — skipping static serve.`);
    return null;
  }

  log(`[staticBundle] Serving web bundle from ${bundleDir}`);

  // Serve hashed assets (js/css/images) directly. `index: false` stops
  // express.static from auto-serving index.html on `/`, so the SPA
  // fallback below can take over and we keep one canonical path.
  app.use(express.static(bundleDir, { index: false, fallthrough: true }));

  // SPA fallback: any GET that isn't an API or WebSocket path gets
  // index.html, letting the React app handle client-side routing.
  app.get(/.*/, (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "GET") return next();
    for (const prefix of API_PREFIXES) {
      if (req.path === prefix || req.path.startsWith(`${prefix}/`)) {
        return next();
      }
    }
    // Relative to `root`: given an absolute path, `send` refuses it with a 404
    // when ANY segment starts with a dot, so a bundle under a dot directory
    // (~/.local/…, a checkout's .synagent/…) answered every route with 404.
    res.sendFile("index.html", { root: bundleDir }, (err) => {
      if (err) next(err);
    });
  });

  return bundleDir;
}
