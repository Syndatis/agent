/// <reference types="vitest" />
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineConfig } from 'vitest/config'

export default defineConfig({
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
    // that starts the server must not sweep anything on a timer. The TODO
    // store is a file under the project's scratch directory, never the
    // user's ~/.synagent/todos.sqlite; so is the record of project and task
    // deletions that stopped part-way. Token calibration samples go to a
    // temp file, never the user's ~/.synagent copy.
    env: { SYNDATIS_PERMISSIONS_FILE: new URL('../../.synagent/scratch/native-permissions/vitest-' + process.pid + '/permissions.json', import.meta.url).pathname, SYNDATIS_TODO_DB: new URL('../../.synagent/scratch/todo-b/vitest-' + process.pid + '/todos.sqlite', import.meta.url).pathname, SYNDATIS_WORKSPACE_DELETIONS_FILE: new URL('../../.synagent/scratch/todo-b/vitest-' + process.pid + '/workspace-deletions.json', import.meta.url).pathname, SYNDATIS_MESH_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'mesh.json'), SYNDATIS_HARDWARE_USAGE_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'hardware-usage.json'), SYNDATIS_RULES_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'rules.json'), SYNDATIS_REPO_SKILLS_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'repo-skills.json'), SYNDATIS_HISTORY_DIR: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'history'), SYNDATIS_ARTIFACTS_DIR: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'artifacts'), SYNDATIS_KB_COMMAND: 'syndatis-no-knowledge-engine-in-tests', SYNDATIS_KB_DB_PATH: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'knowledge'), SYNDATIS_KB_CONSOLIDATION_DISABLED: '1', SYNDATIS_DISK_WATCH_DISABLED: '1', SYNDATIS_UPDATE_WATCH_DISABLED: '1', SYNDATIS_UPDATES_CONFIG_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'updates.json'), SYNDATIS_UPDATE_STATE_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'update-watch.json'), SYNDATIS_APPEARANCE_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'appearance.json'), SYNDATIS_JOBS_DISABLED: '1', SYNDATIS_RESEARCH_MAP_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'research-map.json'), SYNDATIS_WORKSPACE_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'workspace.json'), SYNDATIS_JOBS_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'jobs.json'), SYNDATIS_DISK_CONFIG_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'disk.json'), SYNDATIS_KB_CONSOLIDATION_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'knowledge-consolidation.json'), SYNDATIS_TOKEN_CALIBRATION_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'token-calibration.json'), VIBE_HOME: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'vibe'), VIBE_TOKEN_STORE: 'file', VIBE_TEST_DISABLE_KEYRING: '1' },
    // Discover unit + integration + workflow-integration tests.
    include: [
      'test/unit/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
      'test/integration/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
      'test/workflow-integration/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}',
    ],
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.d.ts'],
    pool: 'threads',
    fileParallelism: false,
    maxWorkers: 1
  }
})
