import express from 'express';
import session from 'express-session';
import request from 'supertest';

import { configureHttpSession } from '../../../src/server/httpSession.js';

describe('HTTP session configuration', () => {
  test('sets a secure session cookie behind the production TLS proxy', async () => {
    const app = express();
    configureHttpSession(app, {
      env: { NODE_ENV: 'production' },
      secret: '0123456789abcdef0123456789abcdef',
      store: new session.MemoryStore(),
    });
    app.post('/login', (req, res) => {
      (req.session as session.Session & Partial<session.SessionData>).apiKey = 'test';
      res.sendStatus(204);
    });

    const response = await request(app)
      .post('/login')
      .set('X-Forwarded-Proto', 'https');

    expect(response.status).toBe(204);
    const cookie = response.headers['set-cookie']?.[0];
    expect(cookie).toContain('connect.sid=');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
  });
});
