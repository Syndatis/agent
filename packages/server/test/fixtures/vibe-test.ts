import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { supportsParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import { vi } from 'vitest';

export const FAKE_VIBE = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const SCRATCH = fileURLToPath(new URL('../../../../.synagent/scratch/mistral-vibe-acp/', import.meta.url));

export function fakeVibe() {
  supportsParentDeathSignal();
  mkdirSync(SCRATCH, { recursive: true });
  const dir = mkdtempSync(join(SCRATCH, 'fake-'));
  const log = join(dir, 'requests.jsonl');
  vi.stubEnv('SYNDATIS_VIBE_BIN', FAKE_VIBE);
  vi.stubEnv('FAKE_LOG', log);
  vi.stubEnv('FAKE_VIBE', '1');
  vi.stubEnv('FAKE_LOG_ENV', '1');
  const logged = (): Array<{
    method?: string; params?: Record<string, any>; argv?: string[]; pid?: number; cwd?: string;
    envNames?: string[]; vibeOidcFlow?: string; vibeHomeHash?: string; vibeHomeInTmp?: boolean; result?: any;
    response?: number; error?: { code?: number; message?: string };
  }> => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const requests = () => logged().flatMap((entry) => entry.method ? [{ method: entry.method, params: entry.params ?? {} }] : []);
  return {
    dir, logged, requests,
    pids: () => logged().flatMap((entry) => entry.pid === undefined ? [] : [entry.pid]),
    close() {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
