/**
 * One fetch a tree merges, with the failure kept rather than collapsed to an
 * empty list: "returned nothing" and "could not ask" look identical in a
 * tree but need different fixes.
 */
import { errorText, logError } from '../log';

export interface FetchResult<T> {
  label: string;
  items: T[];
  error?: string;
}

/** Run one fetch; a failure is logged under `logPrefix` and kept in the result. */
export async function attempt<T>(label: string, run: () => Promise<T[]>, logPrefix: string): Promise<FetchResult<T>> {
  try {
    return { label, items: await run() };
  } catch (err) {
    logError(`${logPrefix}: could not fetch ${label}`, err);
    return { label, items: [], error: errorText(err) };
  }
}
