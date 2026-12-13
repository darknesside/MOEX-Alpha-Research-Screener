import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isTransientDatabaseError, withDatabaseReadRetry } from '../src/db/readRetry.ts';

describe('PostgreSQL read retry', () => {
  it('recognizes transient connection failures nested in Drizzle errors', () => {
    const error = Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('Connection terminated due to connection timeout'), {
        cause: new Error('Connection terminated unexpectedly'),
      }),
    });
    assert.equal(isTransientDatabaseError(error), true);
  });

  it('does not classify ordinary SQL errors as transient', () => {
    assert.equal(isTransientDatabaseError(new Error('column does not exist')), false);
    assert.equal(isTransientDatabaseError({ code: '23505', message: 'unique violation' }), false);
  });

  it('retries a transient read and returns the successful result', async () => {
    let calls = 0;
    const result = await withDatabaseReadRetry(async () => {
      calls++;
      if (calls === 1) throw new Error('Connection terminated unexpectedly');
      return ['run'];
    }, 'test read', [0, 0]);
    assert.deepEqual(result, ['run']);
    assert.equal(calls, 2);
  });

  it('does not retry non-transient errors', async () => {
    let calls = 0;
    await assert.rejects(() => withDatabaseReadRetry(async () => {
      calls++;
      throw new Error('syntax error at or near SELECT');
    }, 'test read', [0, 0]), /syntax error/);
    assert.equal(calls, 1);
  });

  it('stops after the configured retry count', async () => {
    let calls = 0;
    await assert.rejects(() => withDatabaseReadRetry(async () => {
      calls++;
      throw new Error('Connection terminated unexpectedly');
    }, 'test read', [0, 0]), /Connection terminated/);
    assert.equal(calls, 3);
  });
});
