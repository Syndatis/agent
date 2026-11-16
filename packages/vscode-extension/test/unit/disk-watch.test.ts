import { describe, expect, it } from 'vitest';

import type { DiskStatus } from '../../src/api/workspace-types';
import { diskAlert, settingRows } from '../../src/disk/disk-watch';

const config = {
  enabled: true,
  thresholdPercent: 5,
  checkMinutes: 5,
  paths: ['/data'],
  workingDirectories: true,
  kinds: ['build-trees' as const],
  minAgeMinutes: 60,
  cooldownMinutes: 60,
};

function status(overrides: Partial<DiskStatus> = {}): DiskStatus {
  return {
    enabled: true,
    config,
    disks: [{ device: 'd1', mount: '/', paths: ['/home'], totalBytes: 100 * 1024 ** 3, freeBytes: 50 * 1024 ** 3, freePercent: 50, low: false }],
    cleanups: [],
    ...overrides,
  };
}

describe('diskAlert', () => {
  it('stays hidden while every disk has room and no cleanup runs', () => {
    expect(diskAlert(status()).visible).toBe(false);
    expect(diskAlert(undefined).visible).toBe(false);
    expect(diskAlert(status({ enabled: false, disks: [{ ...status().disks[0], low: true, freePercent: 2 }] })).visible).toBe(false);
  });

  it('warns with the fullest low disk', () => {
    const alert = diskAlert(
      status({
        disks: [
          { ...status().disks[0], mount: '/a', low: true, freePercent: 4.2 },
          { ...status().disks[0], mount: '/b', low: true, freePercent: 1.4 },
        ],
      }),
    );
    expect(alert).toMatchObject({ visible: true, text: '$(warning) Disk 1% free' });
    expect(alert.tooltip).toContain('Low: /a');
    expect(alert.tooltip).toContain('Low: /b');
  });

  it('shows a cleanup that is running', () => {
    const alert = diskAlert(status({ cleanups: [{ device: 'd1', mount: '/', trigger: 'auto', startedAt: '2026-11-16T10:00:00Z', status: 'running' }] }));
    expect(alert.text).toContain('Disk cleanup');
  });
});

describe('settingRows', () => {
  it('shows each setting with its current value', () => {
    const rows = settingRows(config);
    expect(rows.find((r) => r.key === 'thresholdPercent')?.description).toBe('5');
    expect(rows.find((r) => r.key === 'kinds')?.description).toBe('Build trees git ignores');
    expect(rows.find((r) => r.key === 'paths')?.description).toBe('/data');
    expect(rows.find((r) => r.key === 'enabled')?.description).toBe('on');
  });
});
