import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Tauri expects a fixed dev server port; see tauri.conf.json devUrl.
// https://v2.tauri.app/start/frontend/vite/
//
// Android/iOS note: `pnpm tauri android dev` sets `TAURI_DEV_HOST` to the
// host LAN IP so the emulator/device can reach Vite. When present, bind
// to that host instead of 127.0.0.1; the Tauri CLI reads the same var
// when building the webview URL. Desktop builds leave it unset and keep
// binding to 127.0.0.1.
const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  resolve: {
    alias: {
      "@syndatis-agent/core": path.resolve(__dirname, "../core/src"),
    },
  },
  build: {
    target: "es2021",
    minify: false,
    sourcemap: true,
  },
});
