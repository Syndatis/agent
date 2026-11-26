/**
 * Reasoning that loops teaches the model to loop: a step whose reasoning
 * repeats one sentence over and over, sent back with the history, makes the
 * next steps loop as badly, and with the repeats removed they do not.
 *
 * So the reasoning sent back keeps every step's trace, minus sentences that
 * repeat earlier in the same step. Stored histories keep the original.
 */

/** A sentence this short ("OK.", "Hmm.") is kept even when repeated. */
const MIN_SENTENCE = 11;

const BOUNDARY = /((?<=[.!?])\s+|\n+)/;

/**
 * `text` without the sentences that repeat an earlier one (case-insensitive,
 * trimmed), the first occurrence and the original layout kept. Idempotent.
 */
export function collapseRepeatedSentences(text: string): string {
  const parts = text.split(BOUNDARY);
  const seen = new Set<string>();
  let out = '';
  for (let i = 0; i < parts.length; i += 2) {
    const sentence = parts[i];
    const separator = parts[i + 1] ?? '';
    const key = sentence.trim().toLowerCase();
    if (key.length >= MIN_SENTENCE) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out += sentence + separator;
  }
  return out;
}

const cache = new WeakMap<object, { from: string; to: string }>();

/** {@link collapseRepeatedSentences}, remembered per message: a history is converted on every request. */
export function reasoningToSend(message: object, thinking: string): string {
  const hit = cache.get(message);
  if (hit && hit.from === thinking) return hit.to;
  const to = collapseRepeatedSentences(thinking);
  cache.set(message, { from: thinking, to });
  return to;
}
