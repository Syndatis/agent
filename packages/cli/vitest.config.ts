import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Every chat, subagent and workflow prompt now reads the user's rules
    // file; a test must neither see the real one nor write to it.
    env: { SYNDATIS_RULES_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'rules.json'), SYNDATIS_REPO_SKILLS_FILE: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'repo-skills.json'), SYNDATIS_HISTORY_DIR: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'history'), SYNDATIS_ARTIFACTS_DIR: join(tmpdir(), `syndatis-vitest-${process.pid}`, 'artifacts') },
    coverage: {
      provider: 'v8',
    },
  },
});
