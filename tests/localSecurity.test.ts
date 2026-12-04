import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Server } from 'node:http';
import { attachWorkspace, type WorkspaceRequest } from '../src/middleware/workspace.ts';

describe('local-only API request protection', () => {
  const app = express();
  app.set('trust proxy', 1);
  let server: Server;
  let baseUrl = '';

  app.post('/api/mutate', attachWorkspace, (req: WorkspaceRequest, res) => {
    res.json({ ok: true, uid: req.user?.uid });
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

  it('rejects cross-origin browser mutations', async () => {
    const response = await fetch(`${baseUrl}/api/mutate`, {
      method: 'POST',
      headers: { Origin: 'https://attacker.example' },
    });
    assert.equal(response.status, 403);
  });

  it('rejects requests explicitly marked as cross-site', async () => {
    const response = await fetch(`${baseUrl}/api/mutate`, {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(response.status, 403);
  });

  it('allows same-origin browser mutations', async () => {
    const response = await fetch(`${baseUrl}/api/mutate`, {
      method: 'POST',
      headers: { Origin: baseUrl },
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { uid: string };
    assert.equal(body.uid, 'default-workspace');
  });


  it('allows same-origin mutations through a trusted preview proxy', async () => {
    const response = await fetch(baseUrl + '/api/mutate', {
      method: 'POST',
      headers: {
        Origin: 'https://preview.example',
        'X-Forwarded-Host': 'preview.example',
      },
    });
    assert.equal(response.status, 200);
  });

  it('allows local command-line requests without browser Origin headers', async () => {
    const response = await fetch(`${baseUrl}/api/mutate`, { method: 'POST' });
    assert.equal(response.status, 200);
  });
});
