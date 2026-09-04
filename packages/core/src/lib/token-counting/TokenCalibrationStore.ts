/**
 * TokenCalibrationStore — keeps a per-model multiplier that maps our
 * TikToken-based prompt estimate to the *real* token count the
 * provider charges us for.
 *
 * Why this exists
 * ---------------
 * TikToken only ships encodings for OpenAI's tokenisers. Local /
 * non-OpenAI providers (llama.cpp, lmstudio, ollama, Syndatis, ...)
 * almost always use a different tokeniser (Llama, Qwen, Mistral, …),
 * and the resulting token count is typically 1.2× – 1.8× higher than
 * what TikToken estimates. Without correction:
 *
 *   - `checkContextLimit` says "we're at 75% of the budget";
 *   - the real request lands at 130% and the provider hard-rejects.
 *
 * That's exactly the failure the user kept hitting against the
 * Syndatis endpoint despite the proactive 75% compaction trigger —
 * our 75% was the real model's 115%.
 *
 * How it works
 * ------------
 * After every successful API call we have two numbers for the same
 * prompt: our pre-send estimate (TikToken) and the provider's reported
 * `usage.prompt_tokens` (real). The ratio `real / estimate` goes into
 * an exponential moving average per model. The next time
 * `checkContextLimit` runs we multiply the raw estimate by that
 * ratio so the trigger fires against the *real* token count.
 *
 *   ratio = (1 - α) · oldRatio + α · newSample, α ≈ 0.3
 *
 * The store ignores degenerate samples (estimate ≤ 0, real ≤ 0,
 * ratio outside [0.25, 8.0]) so a one-off bogus measurement can't
 * skew the trigger badly.
 *
 * Persistence
 * -----------
 * Calibration survives restarts via `~/.synagent/token-calibration.json`.
 * That matters because the first request of a fresh session is the
 * one most likely to overshoot — without persistence, every session
 * would start at ratio=1.0 and need a few turns to converge, leaving
 * a window where overflows can land.
 *
 * Concurrency
 * -----------
 * Single-writer model: the persist call uses a write-then-rename
 * pattern so a crash mid-write can never leave a half-written file
 * the next session refuses to parse. No locking — the agent is
 * single-process per workspace.
 */

import { promises as fs } from 'fs';
import path from 'path';

import { FileService } from '../../services/FileService.js';

/** EMA smoothing factor for new samples (0..1). Higher → faster
 * convergence on the latest sample, lower → smoother but slower
 * adaptation. 0.3 reaches ~95% of a new steady state in ~10 samples,
 * which matches the typical conversation length where compaction
 * starts mattering. */
const DEFAULT_ALPHA = 0.3;

/** Reject samples whose ratio falls outside this band — usually the
 * sign of a measurement bug (e.g. estimate counted but real count
 * missing, or vice versa). The real-world spread of tokeniser ratios
 * is roughly 0.6× (English text on GPT-4o vs. Llama) to 2.5× (Chinese
 * text on Llama vs. TikToken-cl100k), so [0.25, 8.0] is generously
 * outside that range. */
const MIN_VALID_RATIO = 0.25;
const MAX_VALID_RATIO = 8.0;

export interface CalibrationRecord {
  /** Provider-reported model id; matches keys in the persisted file. */
  model: string;
  /** Current best-estimate ratio (real / estimate). 1.0 means parity. */
  ratio: number;
  /** Number of samples accumulated. Useful for confidence weighting. */
  sampleCount: number;
  /** ISO timestamp of the most recent update. */
  updatedAt: string;
}

interface PersistedShape {
  /** Schema version — bumped if the file format changes. */
  version: 1;
  models: Record<string, CalibrationRecord>;
}

/**
 * Where the persisted calibration lives. Resolved lazily so test
 * code can override via a constructor argument.
 */
function defaultCalibrationPath(): string {
  return path.join(FileService.getSynagentDir(), 'token-calibration.json');
}

export class TokenCalibrationStore {
  private records: Map<string, CalibrationRecord> = new Map();
  private readonly storagePath: string;
  private readonly alpha: number;
  private loaded = false;
  /**
   * Promise of the most recent persist. Awaited by the next persist
   * so concurrent writes serialise without needing a mutex.
   */
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options: { storagePath?: string; alpha?: number } = {}) {
    this.storagePath = options.storagePath ?? defaultCalibrationPath();
    this.alpha = options.alpha ?? DEFAULT_ALPHA;
  }

  /**
   * Load persisted records. Idempotent — subsequent calls are no-ops.
   * Failures (missing file, malformed JSON, IO error) degrade to
   * "start fresh"; this is calibration, not load-bearing config.
   */
  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await fs.readFile(this.storagePath, 'utf-8');
      const parsed = JSON.parse(raw) as PersistedShape;
      if (parsed?.version === 1 && parsed.models && typeof parsed.models === 'object') {
        for (const [model, record] of Object.entries(parsed.models)) {
          if (this.isValidRecord(record)) {
            this.records.set(model, record);
          }
        }
      }
    } catch {
      // Missing file is the common case; malformed file is rare and
      // best handled by starting fresh rather than crashing.
    }
  }

  /**
   * Current calibration ratio for `model`. Returns 1.0 (i.e. trust
   * the raw estimate) when no samples have been recorded yet, so
   * callers don't need to special-case "first request of fresh
   * session".
   */
  getRatio(model: string): number {
    const rec = this.records.get(model);
    return rec?.ratio ?? 1.0;
  }

  /**
   * Get the full record (for inspection / instrumentation). Returns
   * undefined when nothing has been recorded for the model yet.
   */
  getRecord(model: string): CalibrationRecord | undefined {
    return this.records.get(model);
  }

  /**
   * All known records. Mainly for the CLI / debug surface.
   */
  list(): CalibrationRecord[] {
    return Array.from(this.records.values());
  }

  /**
   * Feed a fresh (estimate, real) pair. Updates the EMA, writes the
   * record back, and schedules a persist on the chained queue.
   * Returns the new ratio (or `null` when the sample was rejected).
   */
  recordSample(
    model: string,
    estimatedTokens: number,
    realTokens: number,
  ): number | null {
    if (!model) return null;
    if (!Number.isFinite(estimatedTokens) || estimatedTokens <= 0) return null;
    if (!Number.isFinite(realTokens) || realTokens <= 0) return null;

    const sample = realTokens / estimatedTokens;
    if (sample < MIN_VALID_RATIO || sample > MAX_VALID_RATIO) {
      return null;
    }

    const existing = this.records.get(model);
    let nextRatio: number;
    let nextCount: number;
    if (!existing) {
      // First sample: trust it fully instead of mixing with the 1.0
      // bootstrap value. Otherwise a model that's actually at 1.5×
      // would start at 1.0, drift via EMA, and undershoot for the
      // first half-dozen turns — exactly when compaction matters most.
      nextRatio = sample;
      nextCount = 1;
    } else {
      nextRatio = (1 - this.alpha) * existing.ratio + this.alpha * sample;
      nextCount = existing.sampleCount + 1;
    }

    const record: CalibrationRecord = {
      model,
      ratio: nextRatio,
      sampleCount: nextCount,
      updatedAt: new Date().toISOString(),
    };
    this.records.set(model, record);
    this.schedulePersist();
    return nextRatio;
  }

  /**
   * Drop calibration for a single model (or all, if `model` is
   * undefined). Exposed for debugging and for the "user just
   * switched the model behind the same connection id" case.
   */
  clear(model?: string): void {
    if (model === undefined) {
      this.records.clear();
    } else {
      this.records.delete(model);
    }
    this.schedulePersist();
  }

  /**
   * Force-flush any pending persist (used by tests + shutdown
   * hooks). Resolves once the latest write has hit disk.
   */
  async flush(): Promise<void> {
    await this.persistChain;
  }

  // ------------------------------------------------------------

  private isValidRecord(record: unknown): record is CalibrationRecord {
    if (!record || typeof record !== 'object') return false;
    const r = record as CalibrationRecord;
    return (
      typeof r.model === 'string' &&
      typeof r.ratio === 'number' &&
      Number.isFinite(r.ratio) &&
      r.ratio >= MIN_VALID_RATIO &&
      r.ratio <= MAX_VALID_RATIO &&
      typeof r.sampleCount === 'number' &&
      typeof r.updatedAt === 'string'
    );
  }

  private schedulePersist(): void {
    // Chain off the previous persist so writes serialise without us
    // having to spin up a mutex. The catch keeps a single failed
    // write from poisoning the chain for all future writes.
    this.persistChain = this.persistChain.then(
      () => this.persistNow(),
      () => this.persistNow(),
    );
  }

  private async persistNow(): Promise<void> {
    try {
      const dir = path.dirname(this.storagePath);
      await fs.mkdir(dir, { recursive: true });
      const shape: PersistedShape = {
        version: 1,
        models: Object.fromEntries(this.records.entries()),
      };
      const tmp = `${this.storagePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(shape, null, 2), 'utf-8');
      await fs.rename(tmp, this.storagePath);
    } catch (err) {
      // Persistence is best-effort — losing one update is annoying
      // but never fatal. Log at warn so we notice in dev without
      // failing the main flow.
      console.warn(
        '[TokenCalibrationStore] Failed to persist calibration:',
        err instanceof Error ? err.message : err,
      );
    }
  }
}

/**
 * Process-wide singleton. Most callers don't care about multiple
 * stores; this avoids each executor re-reading the JSON file.
 */
let sharedStore: TokenCalibrationStore | null = null;

export function getSharedTokenCalibrationStore(): TokenCalibrationStore {
  if (!sharedStore) {
    sharedStore = new TokenCalibrationStore();
  }
  return sharedStore;
}

/** Test-only: replace the shared singleton. Don't call from production. */
export function __setSharedTokenCalibrationStore(store: TokenCalibrationStore | null): void {
  sharedStore = store;
}
