import { randomUUID } from 'node:crypto';

export const bootIdentity = { bootId: randomUUID(), startedAt: new Date().toISOString() };
