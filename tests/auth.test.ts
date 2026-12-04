import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Response, NextFunction } from 'express';
import { requireAuth, type AuthRequest } from '../src/middleware/auth.ts';

describe('Firebase API authentication', () => {
  it('rejects requests without a bearer token', async () => {
    let statusCode = 0;
    let responseBody: unknown;
    let nextCalled = false;
    const req = { header: () => undefined } as unknown as AuthRequest;
    const res = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(body: unknown) {
        responseBody = body;
        return this;
      },
    } as unknown as Response;
    const next = (() => {
      nextCalled = true;
    }) as NextFunction;

    await requireAuth(req, res, next);

    assert.equal(statusCode, 401);
    assert.deepEqual(responseBody, { error: 'Требуется авторизация.' });
    assert.equal(nextCalled, false);
  });
});
