import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createForcedSyncFollowUpQueue, resolveLatestSuccessfulSync, shouldSkipAutoDataSync } from '../src/engine/dataSyncService.ts';

describe('automatic data sync freshness', () => {
  it('does not treat an older successful run as fresh after a newer partial run', () => {
    const olderSuccess = new Date('2026-12-10T10:00:00.000Z');
    const latestPartial = new Date('2026-12-10T10:30:00.000Z');

    assert.equal(
      resolveLatestSuccessfulSync([
        { status: 'PARTIAL', finishedAt: latestPartial },
        { status: 'SUCCESS', finishedAt: olderSuccess },
      ]),
      null
    );
  });

  it('does not treat an older successful run as fresh after a newer failed run', () => {
    assert.equal(
      resolveLatestSuccessfulSync([
        { status: 'ERROR', finishedAt: new Date('2026-12-10T10:30:00.000Z') },
        { status: 'SUCCESS', finishedAt: new Date('2026-12-10T10:00:00.000Z') },
      ]),
      null
    );
  });

  it('returns the timestamp only when the latest run succeeded', () => {
    const latestSuccess = new Date('2026-12-10T10:30:00.000Z');

    assert.equal(
      resolveLatestSuccessfulSync([
        { status: 'SUCCESS', finishedAt: latestSuccess },
        { status: 'PARTIAL', finishedAt: new Date('2026-12-10T10:00:00.000Z') },
      ]),
      latestSuccess
    );
  });

  it('returns null when there is no completed run', () => {
    assert.equal(resolveLatestSuccessfulSync([]), null);
    assert.equal(resolveLatestSuccessfulSync([{ status: 'SUCCESS', finishedAt: null }]), null);
  });
});


describe('manual automatic data sync', () => {
  const now = new Date('2026-12-10T12:00:00.000Z');

  it('forces a new sync even when the previous successful run is fresh', () => {
    assert.equal(shouldSkipAutoDataSync(true, new Date(now.getTime() - 5 * 60_000), now.getTime()), false);
  });

  it('skips a scheduled check when the previous successful run is fresh', () => {
    assert.equal(shouldSkipAutoDataSync(false, new Date(now.getTime() - 5 * 60_000), now.getTime()), true);
  });

  it('does not skip when the previous run is missing or stale', () => {
    assert.equal(shouldSkipAutoDataSync(false, null, now.getTime()), false);
    assert.equal(shouldSkipAutoDataSync(false, new Date(now.getTime() - 61 * 60_000), now.getTime()), false);
  });
});


describe('forced sync request during an active run', () => {
  it('queues one forced follow-up after the active run and coalesces concurrent manual requests', async () => {
    let finishCurrentRun!: () => void;
    const currentRun = new Promise<void>((resolve) => {
      finishCurrentRun = resolve;
    });
    const queueFollowUp = createForcedSyncFollowUpQueue();
    let forcedRuns = 0;
    const runForced = async () => {
      forcedRuns += 1;
    };

    const firstRequest = queueFollowUp(currentRun, runForced);
    const secondRequest = queueFollowUp(currentRun, runForced);

    assert.equal(firstRequest, secondRequest);
    assert.equal(forcedRuns, 0);

    finishCurrentRun();
    await Promise.all([firstRequest, secondRequest]);

    assert.equal(forcedRuns, 1);
  });
});
