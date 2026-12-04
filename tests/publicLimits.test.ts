import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Server } from 'node:http';
import { attachWorkspace } from '../src/middleware/workspace.ts';
import { createConcurrencyLimiter, createRateLimiter } from '../src/middleware/publicLimits.ts';

describe('public compute limits', () => {
  const app = express();
  let server: Server;
  let baseUrl = '';

  const rateLimit = createRateLimiter({ windowMs: 60_000, maxRequests: 2 });
  const concurrencyLimit = createConcurrencyLimiter({ maxConcurrent: 1, maxConcurrentPerSession: 1 });

  app.get('/session', attachWorkspace, (req, res) => {
    res.json({ uid: (req as typeof req & { user?: { uid: string } }).user?.uid });
  });
  app.post('/limited', attachWorkspace, rateLimit, (_req, res) => res.json({ ok: true }));
  app.post('/slow', attachWorkspace, concurrencyLimit, (_req, res) => {
    setTimeout(() => res.json({ ok: true }), 100);
  });

  before(async () => {
    await new Promise<void>((resolve, reject) => {
      server = app.listen(0, '127.0.0.1');
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server did not bind to a TCP port');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  it('returns HTTP 429 after the configured per-session request budget', async () => {
    const session = await fetch(`${baseUrl}/session`);
    const cookie = session.headers.get('set-cookie')?.split(';', 1)[0];
    assert.ok(cookie);

    const headers = { Cookie: cookie! };
    const first = await fetch(`${baseUrl}/limited`, { method: 'POST', headers });
    const second = await fetch(`${baseUrl}/limited`, { method: 'POST', headers });
    const third = await fetch(`${baseUrl}/limited`, { method: 'POST', headers });

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get('retry-after')) > 0);
  });

  it('allows only one concurrent compute request per session', async () => {
    const session = await fetch(`${baseUrl}/session`);
    const cookie = session.headers.get('set-cookie')?.split(';', 1)[0];
    assert.ok(cookie);

    const headers = { Cookie: cookie! };
    const responses = await Promise.all([
      fetch(`${baseUrl}/slow`, { method: 'POST', headers }),
      fetch(`${baseUrl}/slow`, { method: 'POST', headers }),
    ]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 429]);
  });
});
