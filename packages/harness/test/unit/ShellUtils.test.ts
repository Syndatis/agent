/**
 * Tests for Shell Utilities
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, it, expect } from 'vitest';

import { runCommand } from '../../src/lib/shell-utils.js';

describe('Shell Utilities', () => {
  describe('runCommand', () => {
    it('should execute simple echo command successfully', async () => {
      const result = await runCommand({
        command: 'echo',
        args: ['hello world'],
        timeout: 5000,
      });

      expect(result.success).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('hello world');
      expect(result.stderr).toBe('');
      expect(result.command).toBe('echo');
    });

    it.runIf(process.platform !== 'win32')('passes separate args literally, without shell expansion', async () => {
      const marker = path.join(os.tmpdir(), `shell-arg-injection-${process.pid}-${Date.now()}`);
      const payload = `hello; touch ${marker}; $(printf expanded)`;
      const result = await runCommand({
        command: "printf '%s'",
        args: [payload],
        timeout: 5000,
      });

      expect(result.success).toBe(true);
      expect(result.stdout).toBe(payload);
      await expect(fs.access(marker)).rejects.toThrow();
      await fs.rm(marker, { force: true });
    });

    it('should fail when command does not exist', async () => {
      const result = await runCommand({
        command: 'nonexistent-command-xyz123',
        timeout: 5000,
      });

      expect(result.success).toBe(false);
      // Spawn can either emit ENOENT (→ exitCode null, error set) or
      // close with a non-zero code depending on the platform; we just
      // require some failure signal.
      const signalled = result.exitCode === null || result.exitCode !== 0;
      expect(signalled).toBe(true);
    }, 10000);

    it('should respect timeout', async () => {
      const marker = path.join(os.tmpdir(), `shell-timeout-${process.pid}-${Date.now()}`);
      const result = await runCommand({
        command: `sleep 0.3; printf orphan > ${marker}`,
        timeout: 100, // Timeout after 100ms
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('timed out');
      await new Promise((resolve) => setTimeout(resolve, 400));
      await expect(fs.access(marker)).rejects.toThrow();
      await fs.rm(marker, { force: true });
    }, 20000);
  });
});
