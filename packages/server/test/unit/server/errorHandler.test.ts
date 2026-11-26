import express from 'express';
import request from 'supertest';

import { errorHandler, isStorageFull } from '../../../src/server/errorHandler.js';

function appThrowing(err: unknown) {
  const app = express();
  app.get('/x', () => { throw err; });
  app.use(errorHandler);
  return app;
}

describe('the last error handler', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  test('says the disk is full instead of "an internal server error occurred"', async () => {
    // A full disk is the user's to fix, so it is named rather than reported as an internal error.
    const sqlite = Object.assign(new Error('SQLITE_FULL: database or disk is full'), { code: 'SQLITE_FULL' });
    const response = await request(appThrowing(sqlite)).get('/x');
    expect(response.status).toBe(507);
    expect(response.body).toMatchObject({ code: 'STORAGE_FULL' });
    expect(response.body.error).toMatch(/disk is full/);

    const os = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    expect((await request(appThrowing(os)).get('/x')).status).toBe(507);
  });

  test('keeps other server errors private and passes client errors through', async () => {
    const internal = await request(appThrowing(new Error('secret detail'))).get('/x');
    expect(internal.status).toBe(500);
    expect(internal.body).toEqual({ error: 'An internal server error occurred.' });

    const client = await request(appThrowing(Object.assign(new Error('Bad input'), { status: 400 }))).get('/x');
    expect(client.status).toBe(400);
    expect(client.body).toEqual({ error: 'Bad input' });
  });

  test('recognises a full disk by code or by message only', () => {
    expect(isStorageFull({ code: 'ENOSPC' })).toBe(true);
    expect(isStorageFull(new Error('[Error: SQLITE_FULL: database or disk is full]'))).toBe(true);
    expect(isStorageFull(new Error('SQLITE_BUSY'))).toBe(false);
    expect(isStorageFull(undefined)).toBe(false);
  });
});
