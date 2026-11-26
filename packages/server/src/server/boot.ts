import { randomUUID } from 'node:crypto';

/** This process's boot, and the boot it replaced when it took over from a restarting server. */
export const bootIdentity: { bootId: string; startedAt: string; previousBootId?: string } = {
  bootId: randomUUID(),
  startedAt: new Date().toISOString(),
};
