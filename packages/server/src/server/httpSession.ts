import * as path from 'node:path';

import { FileService } from '@syndatis-agent/core/services';
import type express from 'express';
import session from 'express-session';

import { SQLiteSessionStore } from '../services/SQLiteSessionStore.js';

import { resolveSessionSecret, resolveTrustProxy } from './securityConfig.js';

export interface HttpSessionOptions {
  env?: NodeJS.ProcessEnv;
  secret?: string;
  store?: session.Store;
}

/** Install the proxy boundary and durable cookie-session middleware. */
export function configureHttpSession(
  app: express.Application,
  options: HttpSessionOptions = {},
): session.Store {
  const env = options.env ?? process.env;
  const trustProxy = resolveTrustProxy(env);
  if (trustProxy !== false) app.set('trust proxy', trustProxy);

  const store = options.store ?? (
    env.NODE_ENV === 'test'
      ? new session.MemoryStore()
      : new SQLiteSessionStore(path.join(FileService.getSynagentDir(), 'http_sessions.sqlite'))
  );

  app.use(session({
    secret: options.secret ?? resolveSessionSecret(env),
    store,
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: env.NODE_ENV === 'production',
      httpOnly: true,
      // Strict would not help: SameSite compares sites, and every port of one
      // host is the same site. requireAuth refuses a cookie-only write from
      // another site or port instead (`crossSiteRefusal`).
      sameSite: 'lax',
      maxAge: 1000 * 60 * 60 * 24 * 7,
    },
  }));
  return store;
}
