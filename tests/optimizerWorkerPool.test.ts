import test from 'node:test';
import assert from 'node:assert/strict';
import { OptimizerWorkerPool } from '../src/engine/optimizerWorkerPool.ts';
import type { MarketDataset } from '../src/engine/marketCache.ts';

const emptyDataset: MarketDataset = {
  version: 1,
  loadedAt: new Date().toISOString(),
  cacheHit: false,
  allDates: [],
  dateToIndex: new Map(),
  instrumentsBySecid: new Map(),
  barsBySecid: new Map(),
  barBySecidDate: new Map(),
  barIdxMapBySecid: new Map(),
  hourlyBarsBySecid: new Map(),
  hourlyBarBySecidTime: new Map(),
  hourlyBarIdxMapBySecid: new Map(),
  keyRateSeries: [],
  pitBySecid: new Map(),
  eventsBySecid: new Map(),
  strategiesList: [],
};

test('optimizer worker pool starts workers with structured-cloneable market datasets', async () => {
  const pool = new OptimizerWorkerPool(emptyDataset, 1);
  try {
    await pool.ready();
    assert.equal(pool.size, 1);
  } finally {
    await pool.close();
  }
});

test('optimizer worker pool enforces a bounded worker count', () => {
  assert.throws(() => new OptimizerWorkerPool(emptyDataset, 0), /between 1 and 8/);
  assert.throws(() => new OptimizerWorkerPool(emptyDataset, 9), /between 1 and 8/);
});
