import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateHistoricalExtremenessPercentile } from '../src/engine/signalStrength.ts';

describe('Point-in-time empirical signal strength', () => {
  it('calculates two-sided midrank percentile from prior observations', () => {
    const result = calculateHistoricalExtremenessPercentile(
      -4,
      [
        { date: '2024-01-01', value: -1 },
        { date: '2024-01-02', value: 2 },
        { date: '2024-01-03', value: -3 },
        { date: '2024-01-04', value: 4 },
      ],
      '2024-01-05',
      4
    );
    assert.equal(result.sampleSize, 4);
    assert.equal(result.percentile, 87.5);
    assert.equal(result.method, 'midrank');
  });

  it('excludes current-date and future observations (no look-ahead)', () => {
    const baseline = [
      { date: '2024-01-01', value: 1 },
      { date: '2024-01-02', value: 2 },
      { date: '2024-01-03', value: 3 },
    ];
    const withFutureExtremes = [
      ...baseline,
      { date: '2024-01-04', value: 1_000_000 },
      { date: '2024-01-05', value: 2_000_000 },
    ];
    const a = calculateHistoricalExtremenessPercentile(2.5, baseline, '2024-01-04', 3);
    const b = calculateHistoricalExtremenessPercentile(2.5, withFutureExtremes, '2024-01-04', 3);
    assert.deepEqual(b, a);
    assert.equal(b.sampleSize, 3);
  });

  it('returns unavailable when the prior sample is too small', () => {
    const result = calculateHistoricalExtremenessPercentile(
      2,
      [{ date: '2024-01-01', value: 1 }, { date: '2024-01-02', value: 2 }],
      '2024-01-03',
      3
    );
    assert.equal(result.percentile, null);
    assert.equal(result.sampleSize, 2);
  });

  it('uses midrank for ties and ignores non-finite observations', () => {
    const result = calculateHistoricalExtremenessPercentile(
      2,
      [
        { date: '2024-01-01', value: -2 },
        { date: '2024-01-02', value: 2 },
        { date: '2024-01-03', value: 1 },
        { date: '2024-01-04', value: Number.NaN },
      ],
      '2024-01-05',
      3
    );
    assert.equal(result.sampleSize, 3);
    assert.equal(result.percentile, 66.67);
  });

  it('rejects invalid current values and malformed dates', () => {
    assert.equal(
      calculateHistoricalExtremenessPercentile(Number.NaN, [], '2024-01-01').percentile,
      null
    );
    assert.equal(
      calculateHistoricalExtremenessPercentile(1, [], 'not-a-date').percentile,
      null
    );
  });

  it('supports one-sided turnover diagnostics as distance from the neutral ratio', () => {
    const observations = [
      { date: '2025-01-01', value: 1.0 },
      { date: '2025-01-02', value: 1.1 },
      { date: '2025-01-03', value: 1.2 },
      { date: '2025-01-04', value: 1.4 },
    ];
    const result = calculateHistoricalExtremenessPercentile(
      1.3,
      observations,
      '2025-01-05',
      4,
      'distance_from_one'
    );
    // Distances are [0, 0.1, 0.2, 0.4]; current distance 0.3 ranks above three.
    assert.equal(result.percentile, 75);
    assert.equal(result.sampleSize, 4);
  });

  it('calibrates H4-style lower-tail signals in the direction of greater undervaluation', () => {
    const result = calculateHistoricalExtremenessPercentile(
      -3,
      [
        { date: '2025-01-01', value: -1 },
        { date: '2025-01-02', value: -2 },
        { date: '2025-01-03', value: 1 },
        { date: '2025-01-04', value: 2 },
      ],
      '2025-01-05',
      4,
      'lower_tail'
    );
    assert.equal(result.percentile, 87.5);
    assert.equal(result.sampleSize, 4);
  });

  it('rejects impossible calendar dates instead of comparing malformed ISO strings', () => {
    const result = calculateHistoricalExtremenessPercentile(
      2,
      [{ date: '2025-01-01', value: 1 }],
      '2025-02-30',
      1
    );
    assert.equal(result.percentile, null);
    assert.equal(result.sampleSize, 0);
  });
});
