import { ConnectionService, conflictError, withErrorContext } from '@syndatis-agent/core/services';
import express from 'express';
import request from 'supertest';

import { errorHandler } from '../../../src/server/errorHandler.js';
import { HttpError, errorStatus } from '../../../src/server/http-error.js';

function appThrowing(err: unknown) {
  const app = express();
  app.get('/x', async () => { throw err; });
  app.use(errorHandler);
  return app;
}

describe('HttpError and the last error handler', () => {
  test('a thrown HttpError answers with its status, message and code, and is not logged', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(appThrowing(new HttpError(409, 'Already there.', 'DUPLICATE'))).get('/x');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'Already there.', code: 'DUPLICATE' });
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test('a server fault is logged and its message kept private', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(appThrowing(Object.assign(new Error('/home/someone/secret'), { code: 'EACCES' }))).get('/x');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'An internal server error occurred.' });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  test('errorStatus reads only an HTTP error status', () => {
    expect(errorStatus(new HttpError(404, 'x'))).toBe(404);
    expect(errorStatus({ status: 200 })).toBeUndefined();
    expect(errorStatus({ status: '400' })).toBeUndefined();
    expect(errorStatus(undefined)).toBeUndefined();
  });

  test('a deliberate 5xx marked expose goes out with its message, unlogged', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(appThrowing(new HttpError(503, 'The store is not ready yet.', undefined, { expose: true }))).get('/x');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'The store is not ready yet.' });
    expect(log).not.toHaveBeenCalled();
    const hidden = await request(appThrowing(new HttpError(503, 'internal detail'))).get('/x');
    expect(hidden.body).toEqual({ error: 'An internal server error occurred.' });
    log.mockRestore();
  });

  test('core\'s refusals carry their own status, through a "Failed to …" wrapper too', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const wrapped = withErrorContext("Failed to create connection 'a'", conflictError("Connection with ID 'a' already exists"));
    expect(errorStatus(wrapped)).toBe(409);
    const res = await request(appThrowing(wrapped)).get('/x');
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Failed to create connection 'a': Connection with ID 'a' already exists");
    await expect(ConnectionService.importConnection('{not json')).rejects.toMatchObject({ status: 400 });
    expect(errorStatus(withErrorContext('Failed to save', new Error('EACCES: permission denied')))).toBeUndefined();
    log.mockRestore();
  });
});
