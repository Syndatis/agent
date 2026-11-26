import { createHash, randomBytes } from 'node:crypto';

export interface SlugOptions {
  /** Longest slug kept; the cut never leaves a dash at the end. */
  maxLength?: number;
  /** Returned when the value has no ASCII letter or digit. */
  fallback?: string;
}

/** Lowercase ASCII words joined by dashes: "My Model 2" -> "my-model-2". */
export function slugOf(value: string, options: SlugOptions = {}): string {
  let slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (options.maxLength !== undefined) slug = slug.slice(0, options.maxLength).replace(/-+$/g, '');
  return slug || options.fallback || '';
}

/**
 * The id of a new connection, persona, workflow or prompt file, from its
 * name: the slug and a short hash, `my-model-3fa2b1`. A name with no ASCII
 * letter or digit ("Модель", "日本語") is filed under `kind`, so the id
 * still starts with a letter, as registry file names must.
 */
export function configId(name: string, kind: string, now: number = Date.now()): string {
  if (!name || name.trim() === '') throw new Error(`A ${kind} name is required to make an id.`);
  // Random bytes as well: two ids made from one name in the same millisecond must differ.
  const hash = createHash('md5').update(name + now.toString()).update(randomBytes(8)).digest('hex').substring(0, 6);
  return `${slugOf(name, { fallback: kind })}-${hash}`;
}
