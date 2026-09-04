import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  // Needed for the React .tsx tests (AgentSessionView); plain .ts tests
  // still run because the plugin is a no-op on non-JSX files.
  plugins: [react()],
  resolve: {
    alias: {
      // Match vite.config.ts so test imports of core types resolve.
      "@syndatis-agent/core": path.resolve(__dirname, "../core/src"),
    },
  },
  test: {
    // Default environment is node so the sidecar test keeps working;
    // DOM tests opt in via a `@vitest-environment jsdom` docblock.
    environment: "node",
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    // Sidecar and LLM-facing tests must not run concurrently.
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 60_000,
  },
});
