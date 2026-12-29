/**
 * Which connections are out right now, for the whole process: a chat, its
 * subagents and a workflow on one connection learn of an outage once.
 *
 * A connection that failed is not tried again on a real request. A small test
 * request goes to it in the background, at growing intervals, and the first
 * one it answers puts it back in use.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { isConnectionUnavailable } from './provider-errors.js';

/** A small request to the connection; it rejects when the connection does not answer. */
export type OutageProbe = (signal: AbortSignal) => Promise<unknown>;

const FIRST_PROBE_MS = 30_000;
const LONGEST_GAP_MS = 600_000;
/** A local server may have to load the model first. */
const PROBE_TIMEOUT_MS = 120_000;
/** Nobody asked for the connection this long: testing stops until someone does. */
const IDLE_MS = 1_800_000;
/** Out again this soon after coming back, it goes on with the longer intervals. */
const RELAPSE_MS = 600_000;

interface Outage {
  /** Tests done, which sets the wait before the next one. */
  probes: number;
  usedAt: number;
  /** Holds an executor, so it goes when testing stops. */
  probe?: OutageProbe;
  timer?: ReturnType<typeof setTimeout>;
  probing: boolean;
}

/** A test must not run inside the turn that found the outage: that turn's context ends with it. */
const outsideTurn = AsyncLocalStorage.snapshot();

const outages = new Map<string, Outage>();
const recovered = new Map<string, { at: number; probes: number }>();

/** Per model: one model of a gateway can be out while the others answer. */
export function outageKey(connectionId: string, model: string | null | undefined): string {
  return `${connectionId}\n${model ?? ''}`;
}

export function isOut(key: string): boolean {
  return outages.has(key);
}

function schedule(key: string, outage: Outage): void {
  const wait = Math.min(LONGEST_GAP_MS, FIRST_PROBE_MS * 2 ** Math.min(outage.probes, 10));
  outage.timer = outsideTurn(() => setTimeout(() => {
    outage.timer = undefined;
    if (Date.now() - outage.usedAt < IDLE_MS) void runProbe(key, outage);
    else outage.probe = undefined;
  }, wait));
  outage.timer.unref?.();
}

async function runProbe(key: string, outage: Outage): Promise<void> {
  outage.probing = true;
  outage.probes++;
  let answers = true;
  try {
    await outage.probe?.(AbortSignal.timeout(PROBE_TIMEOUT_MS));
  } catch (error) {
    // Refusing the test's wording is an answer; a timeout is not.
    const timedOut = error instanceof Error && /abort/i.test(`${error.name} ${error.message}`);
    answers = !timedOut && !isConnectionUnavailable(error);
  }
  outage.probing = false;
  if (outages.get(key) !== outage) return;
  if (answers) endOutage(key);
  else schedule(key, outage);
}

/** A real request found the connection out. */
export function reportOutage(key: string, probe: OutageProbe): void {
  const known = outages.get(key);
  if (known) {
    noteOutageUse(key, probe);
    return;
  }
  const before = recovered.get(key);
  recovered.delete(key);
  const outage: Outage = {
    probes: before && Date.now() - before.at < RELAPSE_MS ? before.probes : 0,
    usedAt: Date.now(), probe, probing: false,
  };
  outages.set(key, outage);
  schedule(key, outage);
}

/** Somebody wanted the connection while it is out: keeps the tests going, or starts them again. */
export function noteOutageUse(key: string, probe: OutageProbe): void {
  const outage = outages.get(key);
  if (!outage) return;
  outage.usedAt = Date.now();
  outage.probe = probe;
  if (!outage.timer && !outage.probing) void outsideTurn(() => runProbe(key, outage));
}

/** The connection answered. */
export function endOutage(key: string): void {
  const outage = outages.get(key);
  if (!outage) return;
  clearTimeout(outage.timer);
  outages.delete(key);
  recovered.set(key, { at: Date.now(), probes: outage.probes });
}

/** The user edited or switched the connection: whatever was wrong may be fixed, so it is simply tried. */
export function forgetOutages(connectionId: string): void {
  for (const [key, outage] of outages) {
    if (!key.startsWith(`${connectionId}\n`)) continue;
    clearTimeout(outage.timer);
    outages.delete(key);
  }
  for (const key of recovered.keys()) if (key.startsWith(`${connectionId}\n`)) recovered.delete(key);
}
