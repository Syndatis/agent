/**
 * HarnessProviderExecutor: where harness tools run, and who may run them.
 */

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { ToolCall } from '@syndatis-agent/core/classes/LLMExecutor';
import { runWithToolPermissionGate } from '@syndatis-agent/core/lib/tool-permissions';
import { runWithWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';
import type { ProviderContext } from '@syndatis-agent/core/types/provider';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HarnessProviderExecutor } from '../../src/lib/HarnessProviderExecutor.js';
import { createReportArchitectureTool } from '../../src/tools/ReportArchitectureTool.js';
import { createRunAndReportTool } from '../../src/tools/RunAndReportTool.js';

const exec = new HarnessProviderExecutor();

function ctx(extra: Partial<ProviderContext> = {}): ProviderContext {
  return { params: new Map(), allowTrusted: false, ...extra };
}

describe('HarnessProviderExecutor', () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-provider-')));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs a tool in the provider context\'s working directory', async () => {
    writeFileSync(join(dir, 'pyproject.toml'), '[project]\nname = "p"');

    const report = await exec.execute({ type: 'harness', tool: 'report_architecture' } as never, ctx({ workingDirectory: dir }));
    expect(report.data).toMatchObject({ language: 'python', buildSystem: 'uv' });

    const record = await exec.execute(
      { type: 'harness', tool: 'record_entry', args: { file: 'out/store.json', key: 'k', value: 'v' } } as never,
      ctx({ workingDirectory: dir }),
    );
    expect(record.success).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'out', 'store.json'), 'utf8'))).toEqual({ k: 'v' });
  });

  it.runIf(process.platform !== 'win32')('defaults tool directories to the run\'s working directory, not the process cwd', async () => {
    writeFileSync(join(dir, 'CMakeLists.txt'), 'project(p)');

    const report = JSON.parse(await runWithWorkingDirectory(dir, () => createReportArchitectureTool().executor({})) as string);
    expect(report).toMatchObject({ language: 'cpp', buildSystem: 'cmake' });

    const pwd = JSON.parse(await runWithWorkingDirectory(dir, () => createRunAndReportTool().executor({ command: 'pwd' })) as string);
    expect(pwd.stdout.trim()).toBe(dir);
  });

  it('asks the session\'s permission gate first and does not run a denied call', async () => {
    const seen: ToolCall[] = [];
    const gate = async (call: ToolCall) => {
      seen.push(call);
      return { allowed: false, reason: 'This pack blocks shell execution and delegation.' };
    };
    const marker = join(dir, 'ran');

    const result = await runWithToolPermissionGate(gate, () => exec.execute(
      { type: 'harness', tool: 'run_and_report', args: { command: 'touch ${target}' } } as never,
      ctx({ params: new Map([['target', marker]]) }),
    ));

    expect(result.success).toBe(false);
    expect(result.error).toBe('[permissions] This pack blocks shell execution and delegation.');
    expect(seen).toEqual([{ name: 'run_and_report', arguments: { command: `touch ${marker}` } }]);
    expect(existsSync(marker)).toBe(false);
  });

  it('runs an allowed call', async () => {
    const result = await runWithToolPermissionGate(async () => ({ allowed: true }), () => exec.execute(
      { type: 'harness', tool: 'record_entry', args: { file: join(dir, 's.json'), key: 'a', value: '1' } } as never,
      ctx(),
    ));

    expect(result.success).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 's.json'), 'utf8'))).toEqual({ a: '1' });
  });
});
