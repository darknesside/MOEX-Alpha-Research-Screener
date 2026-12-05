import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hasCompleteOosEvidence } from '../src/engine/oosEvidence.ts';

const validEvidence = {
  totalTrades: 40,
  trainMeanTradeReturnPct: 0.12,
  testNetReturnPct: 3.5,
  testMeanTradeReturnPct: 0.08,
  testSharpeRatio: 0.21,
  testTrades: 15,
};

describe('persisted OOS approval evidence', () => {
  it('accepts evidence meeting the existing TRAIN/TEST minimums', () => {
    assert.equal(hasCompleteOosEvidence(validEvidence), true);
  });

  it('rejects fewer than 40 total trades or 15 TEST trades', () => {
    assert.equal(hasCompleteOosEvidence({ ...validEvidence, totalTrades: 39 }), false);
    assert.equal(hasCompleteOosEvidence({ ...validEvidence, testTrades: 14 }), false);
  });

  it('rejects non-positive TRAIN or TEST expectancy', () => {
    assert.equal(hasCompleteOosEvidence({ ...validEvidence, trainMeanTradeReturnPct: 0 }), false);
    assert.equal(hasCompleteOosEvidence({ ...validEvidence, testMeanTradeReturnPct: 0 }), false);
    assert.equal(hasCompleteOosEvidence({ ...validEvidence, testNetReturnPct: 0 }), false);
  });

  it('rejects TEST Sharpe at or below the existing 0.2 threshold', () => {
    assert.equal(hasCompleteOosEvidence({ ...validEvidence, testSharpeRatio: 0.2 }), false);
  });

  it('rejects missing and non-finite persisted metrics', () => {
    assert.equal(hasCompleteOosEvidence({ ...validEvidence, testTrades: undefined }), false);
    assert.equal(hasCompleteOosEvidence({ ...validEvidence, testNetReturnPct: Number.NaN }), false);
  });
});
