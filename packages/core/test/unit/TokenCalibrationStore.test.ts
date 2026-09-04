import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

import { describe, test, expect, beforeEach, afterEach } from 'vitest';

import { TokenCalibrationStore } from '../../src/lib/token-counting/TokenCalibrationStore';

/**
 * Unit tests for the token-calibration store. These pin down the
 * exact EMA behaviour and persistence contract that the executor's
 * `checkContextLimit` relies on — a regression here would silently
 * reintroduce the "preemptive compaction never fires on local
 * models" bug.
 */

describe('TokenCalibrationStore', () => {
  let workDir: string;
  let storagePath: string;
  let store: TokenCalibrationStore;

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), 'syn-calib-'));
    storagePath = path.join(workDir, 'token-calibration.json');
    // Higher alpha for tighter convergence in the small samples we
    // exercise here; 0.5 lets two samples nearly land on the steady
    // state, which keeps the assertions readable.
    store = new TokenCalibrationStore({ storagePath, alpha: 0.5 });
  });

  afterEach(async () => {
    await store.flush();
    rmSync(workDir, { recursive: true, force: true });
  });

  test('defaults to ratio=1.0 before any samples', () => {
    expect(store.getRatio('any-model')).toBe(1.0);
    expect(store.getRecord('any-model')).toBeUndefined();
  });

  test('first sample is adopted directly (no EMA bootstrap drift)', () => {
    // Bug we explicitly guard against: averaging the first real
    // sample with the implicit 1.0 baseline would leave a freshly-
    // loaded executor reporting ratio≈1.25 when the real value is
    // 1.5, and compaction would still fire too late for the first
    // half-dozen turns.
    const ratio = store.recordSample('llama-3', 1000, 1500);
    expect(ratio).toBeCloseTo(1.5, 5);
    expect(store.getRatio('llama-3')).toBeCloseTo(1.5, 5);
    expect(store.getRecord('llama-3')?.sampleCount).toBe(1);
  });

  test('subsequent samples blend via EMA', () => {
    store.recordSample('llama-3', 1000, 1500); // start at 1.5
    const r2 = store.recordSample('llama-3', 1000, 2000); // sample = 2.0
    // alpha=0.5: 0.5*1.5 + 0.5*2.0 = 1.75
    expect(r2).toBeCloseTo(1.75, 5);
    expect(store.getRecord('llama-3')?.sampleCount).toBe(2);
  });

  test('keeps independent ratios per model', () => {
    store.recordSample('llama-3', 1000, 1500);
    store.recordSample('gpt-4o', 1000, 950);
    expect(store.getRatio('llama-3')).toBeCloseTo(1.5, 5);
    expect(store.getRatio('gpt-4o')).toBeCloseTo(0.95, 5);
  });

  test('rejects degenerate samples without polluting the ratio', () => {
    store.recordSample('llama-3', 1000, 1500); // 1.5 baseline
    expect(store.recordSample('llama-3', 0, 1500)).toBeNull();      // estimate <= 0
    expect(store.recordSample('llama-3', 1000, 0)).toBeNull();      // real <= 0
    expect(store.recordSample('llama-3', NaN, 1500)).toBeNull();
    expect(store.recordSample('llama-3', 1000, NaN)).toBeNull();
    expect(store.recordSample('llama-3', 1000, 10)).toBeNull();     // ratio 0.01 < min
    expect(store.recordSample('llama-3', 1000, 100_000)).toBeNull(); // ratio 100 > max
    expect(store.getRatio('llama-3')).toBeCloseTo(1.5, 5);
    expect(store.getRecord('llama-3')?.sampleCount).toBe(1);
  });

  test('rejects empty model id', () => {
    expect(store.recordSample('', 1000, 1500)).toBeNull();
    expect(store.list()).toHaveLength(0);
  });

  test('clear() drops single-model and global state', () => {
    store.recordSample('a', 1000, 1500);
    store.recordSample('b', 1000, 1200);

    store.clear('a');
    expect(store.getRatio('a')).toBe(1.0);
    expect(store.getRatio('b')).toBeCloseTo(1.2, 5);

    store.clear();
    expect(store.getRatio('b')).toBe(1.0);
    expect(store.list()).toHaveLength(0);
  });

  test('persists across instances', async () => {
    store.recordSample('llama-3', 1000, 1500);
    await store.flush();
    expect(existsSync(storagePath)).toBe(true);

    const round2 = new TokenCalibrationStore({ storagePath, alpha: 0.5 });
    await round2.load();
    expect(round2.getRatio('llama-3')).toBeCloseTo(1.5, 5);
    expect(round2.getRecord('llama-3')?.sampleCount).toBe(1);
  });

  test('load() silently recovers from missing file', async () => {
    const fresh = new TokenCalibrationStore({
      storagePath: path.join(workDir, 'does-not-exist.json'),
    });
    await expect(fresh.load()).resolves.toBeUndefined();
    expect(fresh.getRatio('any')).toBe(1.0);
  });

  test('load() silently recovers from malformed file', async () => {
    const malformedPath = path.join(workDir, 'malformed.json');
    writeFileSync(malformedPath, '{not json');
    const fresh = new TokenCalibrationStore({ storagePath: malformedPath });
    await expect(fresh.load()).resolves.toBeUndefined();
    expect(fresh.getRatio('any')).toBe(1.0);
  });

  test('persisted file is the documented schema (version + models)', async () => {
    store.recordSample('llama-3', 1000, 1500);
    await store.flush();
    const persisted = JSON.parse(readFileSync(storagePath, 'utf-8'));
    expect(persisted.version).toBe(1);
    expect(persisted.models).toHaveProperty('llama-3');
    expect(persisted.models['llama-3'].ratio).toBeCloseTo(1.5, 5);
    expect(persisted.models['llama-3'].sampleCount).toBe(1);
  });

  test('converges on a steady state within ~10 samples', () => {
    // Simulates 12 turns of a Llama model where the real tokeniser
    // consistently produces 1.5× the TikToken estimate. After
    // settling the EMA should land within 1% of 1.5.
    for (let i = 0; i < 12; i++) {
      store.recordSample('llama-3', 1000, 1500);
    }
    expect(store.getRatio('llama-3')).toBeGreaterThan(1.49);
    expect(store.getRatio('llama-3')).toBeLessThan(1.51);
  });
});
