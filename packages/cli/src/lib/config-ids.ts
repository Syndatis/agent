import { createHash } from 'node:crypto';

/**
 * The id of a new connection or persona, from its name: the name as a slug
 * and a short hash, `my-model-3fa2b1`. The same format core's
 * `ConnectionService.generateConnectionId` / `PersonaService.generatePersonaId`
 * produce; the server takes the id the client names.
 */
export function configId(name: string, now: number = Date.now()): string {
  if (!name || name.trim() === '') throw new Error('A name is required to make an id.');
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const hash = createHash('md5').update(name + now.toString()).digest('hex').substring(0, 6);
  return `${base}-${hash}`;
}
