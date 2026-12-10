import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateHourlyH1Diagnostics } from '../src/engine/hourlyH1Diagnostics.ts';
import { createTestMarketDataset, makeBar } from './helpers/datasetFixture.ts';

function withHourlyH1History(lowTurnover = false, zeroLatestTurnover = false) {
  const dataset = createTestMarketDataset({ sessionsCount: 60 });
  const spotMap = new Map<string, ReturnType<typeof makeBar>>();
  const futureMap = new Map<string, ReturnType<typeof makeBar>>();
  for (let i = 0; i < 21; i++) {
    const timestamp = new Date(Date.UTC(2026, 11, 9, 8 + i)).toISOString().slice(0, 19).replace('T', ' ');
    const spot = 280 + Math.sin(i * 0.1);
    const basisPct = i === 20 ? 2.8 : 2 + Math.sin(i * 0.7) * 0.015;
    spotMap.set(timestamp, makeBar(timestamp, spot, {
      turnoverRub: zeroLatestTurnover && i === 20 ? 0 : lowTurnover ? 1_000_000 : 100_000_000,
    }));
    const futureBar = makeBar(timestamp, spot * 100 * (1 + basisPct / 100), {
      turnoverRub: lowTurnover ? 1_000_000 : 100_000_000,
    });
    futureBar.contractSecid = 'SBRFM7';
    futureMap.set(timestamp, futureBar);
  }
  dataset.eventsBySecid.set('SBER', [{
    eventType: 'dividend', exDate: '2026-12-15', announcementDate: '2026-12-08',
    valueNumeric: 1, currency: 'RUB', description: 'PIT dividend fixture',
  }]);
  dataset.hourlyBarBySecidTime = new Map([
    ['SBER', spotMap],
    ['SBRF-FUT', futureMap],
  ]);
  return dataset;
}

describe('hourly H1 research diagnostics', () => {
  it('detects a synchronized basis dislocation but labels it research-only', () => {
    const result = evaluateHourlyH1Diagnostics(withHourlyH1History(), {
      lookbackBars: 20,
      zScoreThreshold: 2,
      minHourlyTurnoverRub: 20_000_000,
    }, new Date('2026-12-10T02:00:00Z'));

    // MOEX hourly timestamps are Moscow local time (UTC+3), regardless of host timezone.
    assert.equal(result.dataAgeMinutes, 60);

    assert.equal(result.mode, 'research_only');
    assert.equal(result.timeframe, '1h');
    assert.equal(result.synchronizedPairs, 1);
    assert.equal(result.zScoreThresholdPassed, 1);
    assert.equal(result.researchCandidates, 1);
    assert.equal(result.pairs[0].status, 'RESEARCH_CANDIDATE');
    assert.equal(result.pairs[0].knownDividendCount, 1);
    assert.equal(result.pairs[0].rateFallbackUsed, false);
    assert.ok(result.pairs[0].estimatedTwoLegRoundTripCostBps > 25);
    assert.ok(result.pairs[0].basisDeviationBps > result.pairs[0].estimatedTwoLegRoundTripCostBps);
    assert.ok(result.limitations.some((item) => item.includes('PIT-дивиденды')));
  });

  it('filters a statistical dislocation when hourly turnover is insufficient', () => {
    const result = evaluateHourlyH1Diagnostics(withHourlyH1History(true), {
      lookbackBars: 20,
      zScoreThreshold: 2,
      minHourlyTurnoverRub: 20_000_000,
    }, new Date('2026-12-09T10:00:00Z'));

    assert.equal(result.zScoreThresholdPassed, 1);
    assert.equal(result.liquidityFilteredPairs, 1);
    assert.equal(result.researchCandidates, 0);
    assert.equal(result.pairs[0].status, 'FILTERED_LIQUIDITY');
  });

  it('rejects a pair when the latest synchronized hourly bars have zero turnover', () => {
    const result = evaluateHourlyH1Diagnostics(withHourlyH1History(false, true), {
      lookbackBars: 20,
      zScoreThreshold: 2,
      minHourlyTurnoverRub: 20_000_000,
    });
    assert.equal(result.liquidityFilteredPairs, 1);
    assert.equal(result.researchCandidates, 0);
    assert.equal(result.pairs[0].status, 'FILTERED_LIQUIDITY');
  });

  it('does not fabricate candidates when hourly histories are absent', () => {
    const dataset = createTestMarketDataset({ sessionsCount: 60 });
    const result = evaluateHourlyH1Diagnostics(dataset);
    assert.equal(result.candidatePairs, 1);
    assert.equal(result.synchronizedPairs, 0);
    assert.equal(result.researchCandidates, 0);
    assert.equal(result.latestBarAt, null);
  });
});
