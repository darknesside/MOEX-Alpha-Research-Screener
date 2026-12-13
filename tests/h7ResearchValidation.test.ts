import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runEngleGrangerTest, summarizeH7WalkForwardFolds, validateH7PairResearch } from '../src/engine/h7ResearchValidation.ts';
import { createTestMarketDataset } from './helpers/datasetFixture.ts';
import { buildH7SpreadHistory, estimateOuHalfLife, updateH7HalfLifeExitState } from '../src/engine/h7Statistics.ts';

function seededNoise(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return (state / 0x100000000 - 0.5) * 2;
  };
}

describe('H7 OU half-life estimator', () => {
  it('estimates half-life in trading sessions for a stationary AR(1) spread', () => {
    const random = seededNoise(731);
    const spread = [0];
    for (let i = 1; i < 1200; i++) {
      spread.push(0.8 * spread[i - 1] + random() * 0.01);
    }
    const result = estimateOuHalfLife(spread);
    assert.equal(result.status, 'estimated');
    assert.ok(result.arCoefficient !== null && Math.abs(result.arCoefficient - 0.8) < 0.025);
    assert.ok(result.halfLifeSessions !== null && Math.abs(result.halfLifeSessions - 2.85) < 0.3);
  });

  it('estimates half-life for oscillatory stationary AR(1) spreads', () => {
    const random = seededNoise(732);
    const spread = [0];
    for (let i = 1; i < 1200; i++) {
      spread.push(-0.5 * spread[i - 1] + random() * 0.01);
    }
    const result = estimateOuHalfLife(spread);
    assert.equal(result.status, 'estimated');
    assert.ok(result.arCoefficient !== null && Math.abs(result.arCoefficient + 0.5) < 0.025);
    assert.ok(result.halfLifeSessions !== null && Math.abs(result.halfLifeSessions - 1) < 0.2);
  });

  it('does not report a finite half-life for a unit-root or explosive spread', () => {
    const random = seededNoise(991);
    const randomWalk = [0];
    for (let i = 1; i < 300; i++) randomWalk.push(randomWalk[i - 1] + random() * 0.01);
    const unitRoot = estimateOuHalfLife(randomWalk);
    assert.equal(unitRoot.status, 'not_mean_reverting');
    assert.equal(unitRoot.halfLifeSessions, null);

    const explosive = Array.from({ length: 80 }, (_, i) => 1.01 ** i);
    const explosiveResult = estimateOuHalfLife(explosive);
    assert.equal(explosiveResult.status, 'not_mean_reverting');
    assert.equal(explosiveResult.halfLifeSessions, null);
  });

  it('rejects short and non-finite spread samples', () => {
    assert.equal(estimateOuHalfLife([1, 2, 3]).status, 'insufficient_history');
    assert.equal(estimateOuHalfLife([...Array(19).fill(0), Number.NaN]).status, 'insufficient_history');
  });

  it('requires three consecutive deteriorated observations before requesting an exit', () => {
    const random = seededNoise(731);
    const slowSpread = [0];
    for (let i = 1; i < 1200; i++) {
      slowSpread.push(0.8 * slowSpread[i - 1] + random() * 0.01);
    }

    const first = updateH7HalfLifeExitState(slowSpread, 1, 0);
    assert.equal(first.consecutiveDeteriorationSessions, 1);
    assert.equal(first.shouldExit, false);

    const second = updateH7HalfLifeExitState(
      slowSpread, 1, first.consecutiveDeteriorationSessions
    );
    assert.equal(second.consecutiveDeteriorationSessions, 2);
    assert.equal(second.shouldExit, false);

    const third = updateH7HalfLifeExitState(
      slowSpread, 1, second.consecutiveDeteriorationSessions
    );
    assert.equal(third.consecutiveDeteriorationSessions, 3);
    assert.equal(third.shouldExit, true);
  });

  it('does not request a half-life exit without a valid entry baseline', () => {
    const random = seededNoise(991);
    const spread = [0];
    for (let i = 1; i < 300; i++) spread.push(spread[i - 1] + random() * 0.01);
    const result = updateH7HalfLifeExitState(spread, null, 2);
    assert.equal(result.shouldExit, false);
    assert.equal(result.consecutiveDeteriorationSessions, 0);
  });

  it('builds only synchronized spread observations through the requested date', () => {
    const dates = Array.from({ length: 25 }, (_, index) => `2026-01-${String(index + 1).padStart(2, '0')}`);
    const primary = new Map(dates.map((date, index) => [date, { isValid: true, adjClose: 100 + index }]));
    const paired = new Map(dates.map((date, index) => [date, { isValid: true, adjClose: 50 + index }]));
    paired.get(dates[10])!.isValid = false;
    const history = buildH7SpreadHistory(
      new Map([['AAA', primary], ['BBB', paired]]),
      dates,
      'AAA',
      'BBB',
      dates[24],
      1.2
    );

    assert.equal(history.length, 14);
    assert.ok(history.every(Number.isFinite));
    assert.equal(buildH7SpreadHistory(
      new Map([['AAA', primary], ['BBB', paired]]),
      dates,
      'AAA',
      'BBB',
      '2026-02-01',
      1.2
    ).length, 0);
  });
});

describe('H7 independent research validation', () => {
  it('uses finite-sample MacKinnon EG critical values and detects a cointegrated level spread', () => {
    const random = seededNoise(20261204);
    const logA: number[] = [];
    const logB: number[] = [];
    let walk = 4.2;
    let spread = 0;
    for (let i = 0; i < 700; i++) {
      walk += random() * 0.025;
      spread = 0.62 * spread + random() * 0.012;
      logB.push(walk);
      logA.push(0.35 + 1.4 * walk + spread);
    }

    const result = runEngleGrangerTest(logA, logB);
    assert.ok(result);
    assert.ok(Math.abs(result.beta - 1.4) < 0.08);
    assert.equal(result.sampleSize, 700);
    assert.equal(result.criticalValueMethod.includes('MacKinnon 2010 finite-sample'), true);
    assert.ok(result.criticalValues.onePct < result.criticalValues.fivePct);
    assert.ok(result.criticalValues.fivePct < result.criticalValues.tenPct);
    assert.equal(result.rejectsNoCointegrationAt5Pct, true);
  });



  it('keeps Engle-Granger false positives bounded on independent random walks', () => {
    const random = seededNoise(20261204);
    const rejectionRate = (sampleSize: number, replications: number) => {
      let rejected = 0;
      for (let replication = 0; replication < replications; replication++) {
        const logA: number[] = [];
        const logB: number[] = [];
        let walkA = 0;
        let walkB = 0;
        for (let i = 0; i < sampleSize; i++) {
          walkA += random();
          logA.push(walkA);
        }
        for (let i = 0; i < sampleSize; i++) {
          walkB += random();
          logB.push(walkB);
        }
        const result = runEngleGrangerTest(logA, logB);
        if (result?.rejectsNoCointegrationAt5Pct) rejected++;
      }
      return rejected / replications;
    };

    // Independent I(1) series are a known non-cointegrated null case.
    // The loose ceiling is a regression guard, not a claim of exact 5% calibration.
    const smallSampleRate = rejectionRate(40, 500);
    const largerSampleRate = rejectionRate(120, 500);
    assert.ok(smallSampleRate <= 0.12, `40-observation false-positive rate: ${smallSampleRate}`);
    assert.ok(largerSampleRate <= 0.10, `120-observation false-positive rate: ${largerSampleRate}`);
  });

  it('summarizes walk-forward robustness using only folds that actually traded', () => {
    const summary = summarizeH7WalkForwardFolds([
      { trades: 0, meanNetPct: 0 },
      { trades: 5, meanNetPct: 0.2 },
      { trades: 3, meanNetPct: -0.1 },
      { trades: 2, meanNetPct: 0.4 },
    ]);

    assert.equal(summary.foldsWithTrades, 3);
    assert.equal(summary.positiveFoldSharePct, 66.7);
    assert.equal(summary.medianFoldNetPct, 0.2);
    assert.equal(summary.worstFoldNetPct, -0.1);
  });

  it('returns null fold returns when no fold has trades', () => {
    const summary = summarizeH7WalkForwardFolds([{ trades: 0, meanNetPct: 0 }]);
    assert.equal(summary.foldsWithTrades, 0);
    assert.equal(summary.positiveFoldSharePct, null);
    assert.equal(summary.medianFoldNetPct, null);
    assert.equal(summary.worstFoldNetPct, null);
  });

  it('truncates pair research to the latest uninterrupted run after a missing session', () => {
    const ds = createTestMarketDataset({ sessionsCount: 90 });
    const barsA = ds.barsBySecid.get('SBER')!;
    const removed = barsA.splice(70, 1)[0];
    ds.barBySecidDate.get('SBER')!.delete(removed.tradeDate);
    const indexMap = ds.barIdxMapBySecid.get('SBER')!;
    indexMap.clear();
    barsA.forEach((bar, index) => indexMap.set(bar.tradeDate, index));

    const result = validateH7PairResearch(
      ds,
      { legA: 'SBER', legB: 'SBERP', kind: 'ord_pref', label: 'SBER/SBERP' },
      ds.allDates[89]
    );
    assert.equal(result.sampleSize, 19);
    assert.equal(result.status, 'insufficient_history');
  });

  it('breaks H7 history at non-finite persisted OHLC values', () => {
    const ds = createTestMarketDataset({ sessionsCount: 90 });
    const barsA = ds.barsBySecid.get('SBER')!;
    barsA[70].high = Number.NaN;

    const result = validateH7PairResearch(
      ds,
      { legA: 'SBER', legB: 'SBERP', kind: 'ord_pref', label: 'SBER/SBERP' },
      ds.allDates[89]
    );
    assert.equal(result.sampleSize, 19);
    assert.equal(result.status, 'insufficient_history');
    assert.equal(result.temporalGapBreakCount, 1);
  });

  it('returns null when the pair is too short or misaligned', () => {
    assert.equal(runEngleGrangerTest([1, 2, 3], [1, 2, 3]), null);
    assert.equal(runEngleGrangerTest(Array(40).fill(1), Array(39).fill(1)), null);
  });
});
