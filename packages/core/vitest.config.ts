/// <reference types="vitest" />
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [],
  test: {
    environment: 'node',
    globals: true,
    setupFiles: [],
    // Include tests from both unit/ and integration/ subdirectories
    include: [
      'test/unit/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
      'test/integration/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
      'test/helpers/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'
    ],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/*.d.ts'
    ],
    // Run tests sequentially to avoid overwhelming LLM servers
    // GUARANTEE: Tests execute one at a time, not in parallel
    pool: 'threads',
    fileParallelism: false,
    maxWorkers: 1
  }
})
