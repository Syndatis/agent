import type { ToolCall } from '../classes/LLMExecutor.js';

/** Runs independent reads together; every other call is an ordered barrier. */
export async function mapToolCalls<T>(
  calls: ToolCall[],
  canReadInParallel: (call: ToolCall) => boolean,
  run: (call: ToolCall) => Promise<T>,
): Promise<T[]> {
  const results: T[] = [];
  for (let i = 0; i < calls.length;) {
    const group = [calls[i++]];
    if (canReadInParallel(group[0])) {
      const seen = new Set([JSON.stringify([group[0].name, group[0].arguments])]);
      while (i < calls.length && group.length < 4 && canReadInParallel(calls[i])) {
        const key = JSON.stringify([calls[i].name, calls[i].arguments]);
        if (seen.has(key)) break;
        seen.add(key);
        group.push(calls[i++]);
      }
    }
    const settled = await Promise.allSettled(group.map(run));
    for (const result of settled) {
      if (result.status === 'rejected') throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}
