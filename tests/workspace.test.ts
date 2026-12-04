import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Server } from 'node:http';
import { WorkspaceRequest, attachWorkspace, requireAdmin } from '../src/middleware/workspace.ts';

describe('anonymous workspace security middleware', () => {
  const app = express();
  let server: Server;
  let baseUrl = '';

  app.get('/api/me', attachWorkspace, (req: WorkspaceRequest, res) => {
    res.json({ uid: req.user?.uid });
  });
  app.post('/api/admin', attachWorkspace, requireAdmin, (_req, res) => {
    res.json({ ok: true });
  });
  app.post('/api/mutate', attachWorkspace, (_req, res) => {
    res.json({ ok: true });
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

  it('issues distinct opaque sessions and preserves a valid signed cookie', async () => {
    const first = await fetch(`${baseUrl}/api/me`);
    const firstCookie = first.headers.get('set-cookie')?.split(';', 1)[0];
    const firstBody = await first.json() as { uid: string };
    assert.ok(firstCookie);
    assert.match(firstBody.uid, /^[0-9a-f-]{36}$/i);

    const repeat = await fetch(`${baseUrl}/api/me`, { headers: { Cookie: firstCookie! } });
    const repeatBody = await repeat.json() as { uid: string };
    assert.equal(repeatBody.uid, firstBody.uid);

    const second = await fetch(`${baseUrl}/api/me`);
    const secondBody = await second.json() as { uid: string };
    assert.notEqual(secondBody.uid, firstBody.uid);
  });

  it('replaces malformed cookies instead of trusting client-provided workspace IDs', async () => {
    const response = await fetch(`${baseUrl}/api/me`, {
      headers: { Cookie: 'moex_alpha_session=attacker-controlled' },
    });
    const body = await response.json() as { uid: string };
    assert.match(body.uid, /^[0-9a-f-]{36}$/i);
    assert.ok(response.headers.get('set-cookie'));
  });

  it('fails closed on administrative routes without a valid bearer token', async () => {
    const response = await fetch(`${baseUrl}/api/admin`, { method: 'POST' });
    assert.ok([403, 503].includes(response.status));
  });

  it('rejects cross-origin browser mutations', async () => {
    const response = await fetch(`${baseUrl}/api/mutate`, {
      method: 'POST',
      headers: { Origin: 'https://attacker.example' },
    });
    assert.equal(response.status, 403);
  });
});
