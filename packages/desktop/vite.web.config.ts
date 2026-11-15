/**
 * Vite config for the WEB deployment target.
 *
 * Web is a first-class target alongside Tauri: the same React bundle is
 * shipped as a standalone SPA served by @syndatis-agent/server out of
 * `packages/server/public/`. See also `build:web` in package.json and the
 * static-serve wiring in `packages/server/src/server/main.ts`.
 *
 * Key differences from `vite.config.ts` (the Tauri build):
 *   - No fixed dev port (Tauri's devUrl constraint doesn't apply).
 *   - outDir points directly at the server's public folder so a single
 *     `pnpm --filter @syndatis-agent/desktop build:web` + `pnpm --filter
 *     @syndatis-agent/server dev` is enough to smoke-test the webapp.
 *   - emptyOutDir is true so stale assets don't accumulate.
 *
 * At runtime the bundle reaches the server via `resolveServerUrl()` in
 * `src/lib/api.ts`; outside Tauri that walks localStorage →
 * VITE_SERVER_URL → same-origin. Same-origin is the common case when the
 * Express server serves this bundle.
 *
 * Dev server (`vite --config vite.web.config.ts`, i.e. `pnpm dev:web`):
 * serves the SPA with HMR on WEB_HOST:WEB_PORT (default 0.0.0.0:3333) and
 * proxies `/api` to the Express backend (default http://localhost:4040,
 * override with WEB_API_TARGET). The proxy means the browser stays
 * same-origin, so `resolveServerUrl()` falls through to same-origin and
 * session cookies work without any CORS/cross-origin setup. The `server`
 * block is ignored by `vite build`, so it does not affect `build:web`.
 */
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const webHost = process.env.WEB_HOST || "0.0.0.0";
const webPort = Number(process.env.WEB_PORT) || 3333;
const apiTarget = process.env.WEB_API_TARGET || "http://localhost:4040";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  envPrefix: ["VITE_"],
  server: {
    host: webHost,
    port: webPort,
    strictPort: true,
    proxy: {
      // Forward REST + SSE (/api/agent-sessions/:id/stream) to the Express
      // backend. changeOrigin keeps the Host header consistent; SSE streams
      // pass through unbuffered.
      "/api": {
        target: apiTarget,
        changeOrigin: true,
        xfwd: true,
      },
    },
  },
  resolve: {
    alias: {
      "@syndatis-agent/core": path.resolve(__dirname, "../core/src"),
    },
  },
  build: {
    target: "es2021",
    minify: "esbuild",
    sourcemap: true,
    // Emit the built SPA into the server's public folder so the Express
    // app can pick it up with express.static. The path is resolved
    // relative to this config file (packages/desktop/), climbing into
    // packages/server/public/.
    outDir: path.resolve(__dirname, "../server/public"),
    emptyOutDir: true,
  },
});
