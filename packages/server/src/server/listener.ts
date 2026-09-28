import { readFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';

import type { Application } from 'express';

export function createServerListener(app: Application, env: NodeJS.ProcessEnv = process.env) {
  const cert = env.SYNDATIS_TLS_CERT_FILE;
  const key = env.SYNDATIS_TLS_KEY_FILE;
  if (!cert && !key) return httpServer(app);
  if (!cert || !key) throw new Error('Set both SYNDATIS_TLS_CERT_FILE and SYNDATIS_TLS_KEY_FILE for HTTPS.');
  return httpsServer({ cert: readFileSync(cert), key: readFileSync(key), minVersion: 'TLSv1.2' }, app);
}
