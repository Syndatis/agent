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
    // file; a test must neither see the real one nor write to it. Nor may a
    // test start the knowledge engine on the real database: every delegation
    // looks up guidelines, so the engine command points nowhere and its
    // database at a temp path (tests install an in-memory store instead).
    // Consolidation's schedule is off and its state file temporary: a test
    // that starts the server must not sweep anything on a timer. Token
    // calibration samples go to a temp file, not the user's.
    env: { SYNDATIS_TODO_DB: new URL('./.synagent/scratch/todo-a/vitest-' + process.pid + '/todos.sqlite', import.meta.url).pathname, SYNDATIS_MESH_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'mesh.json'), SYNDATIS_HARDWARE_USAGE_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'hardware-usage.json'), SYNDATIS_RULES_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'rules.json'), SYNDATIS_REPO_SKILLS_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'repo-skills.json'), SYNDATIS_HISTORY_DIR: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'history'), SYNDATIS_ARTIFACTS_DIR: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'artifacts'), SYNDATIS_KB_COMMAND: 'syndatis-no-knowledge-engine-in-tests', SYNDATIS_KB_DB_PATH: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'knowledge'), SYNDATIS_KB_CONSOLIDATION_DISABLED: '1', SYNDATIS_DISK_WATCH_DISABLED: '1', SYNDATIS_APPEARANCE_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'appearance.json'), SYNDATIS_WORKSPACE_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'workspace.json'), SYNDATIS_JOBS_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'jobs.json'), SYNDATIS_DISK_CONFIG_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'disk.json'), SYNDATIS_KB_CONSOLIDATION_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'knowledge-consolidation.json'), SYNDATIS_TOKEN_CALIBRATION_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'token-calibration.json') },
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
