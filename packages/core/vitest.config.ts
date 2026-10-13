/// <reference types="vitest" />
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [],
  test: {
    environment: 'node',
    globals: true,
    setupFiles: [],
    // Every chat, subagent and workflow prompt now reads the user's rules
    // file; a test must neither see the real one nor write to it.
    env: { SYNDATIS_RULES_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'rules.json'), SYNDATIS_HISTORY_DIR: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'history') },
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
